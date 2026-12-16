import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch, queryClient } from './queryClient';
import { getApiUrl } from './apiConfig';
import { resolveActiveOrganizationRole } from '@/hooks/useActiveOrganizationRole';
import type { MyOrgsResult } from './api/me';

const base='/api/integrations/quickbooks';
const poll=(id:string,byReview=false,signal?:AbortSignal)=>apiFetch(`${base}/jobs/${encodeURIComponent(id)}/submission?view=browser${byReview?'&by=review':''}`,{signal,cache:'no-store'});
export const receiptScope=(org?:string|null,user?:string|null)=>org&&user?JSON.stringify([org,user]):null;

// The review ID identifies at most one confirmed job for this actor. Store no financial data,
// credentials, or replayable body. A missing response (even a lookup 404) never authorizes a POST.
export function useConfirmedImport(scope:string|null){
  const key=scope && `qb-confirmed:${scope}`;
  const invoiceQueryClient = useQueryClient();
  const [version,refresh]=useState(0);
  const [notice,setNotice]=useState<{key:string;text:string;check:boolean;stale?:boolean;reconcile?:string}|null>(null);
  useEffect(()=>{
    if(!key)return;
    let review:string|null;
    try {review=sessionStorage.getItem(key);} catch {setNotice({key,text:'Session storage is unavailable. Enable it before confirming an import so its receipt can be recovered.',check:false});return;}
    if(!review)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    let jobId:string|undefined;
    async function check(attempt:number){
      if(!key||!review)return;
      const current=()=>!controller.signal.aborted && sessionStorage.getItem(key)===review;
      try {
        const res=await poll(review,true,controller.signal),body=await res.json();
        if(!current())return;
        if(res.status===202 || (res.status===404 && attempt<5)){
          jobId=body.data?.jobId??jobId;
          setNotice({key,text:`Checking confirmed import ${jobId||`for review ${review}`}...`,check:false});
          if(attempt<30){timer=setTimeout(()=>void check(attempt+1),1000);return;}
          setNotice({key,text:`Import job ${jobId} is still pending. Check the receipt again; do not resend.`,check:true});return;
        }
        if(body.jobId && ['completed','stale','failed','abandoned','uncertain'].includes(body.state)){
          const result=body.data;
          const text=res.ok && body.state==='completed' && result?`Import job ${body.jobId} completed: ${result.created} created, ${result.updated} updated, ${result.skipped} skipped, ${result.failed} failed; ${result.importedOpenAr} Open A/R, ${result.importedHistorical} historical, ${result.stagedForReview??0} staged for review, ${result.excluded} excluded, ${result.numberingConflicts??0} numbering conflicts.${Number.isSafeInteger(result.netArCents) ? ` Added ${(result.netArCents/100).toLocaleString('en-US',{style:'currency',currency:'USD'})} to active A/R.` : ''}`:body.error;
          if(!text)throw new Error('Missing authenticated receipt');
          const reconcile=['abandoned','uncertain'].includes(body.state);
          setNotice({key,text,check:false,stale:body.state==='stale',reconcile:reconcile?review:undefined});
          if(!reconcile)sessionStorage.removeItem(key);
          if (res.ok && body.state === 'completed' && (result?.created > 0 || result?.updated > 0)) {
            void invoiceQueryClient.invalidateQueries({ queryKey: ['invoices'] });
          }
          return;
        }
        throw new Error('Receipt unavailable');
      } catch {
        if(current())setNotice({key,text:`Import outcome not confirmed for ${jobId?`job ${jobId}`:`review ${review}`}. Check the receipt again or reconcile with accounting; do not resend.`,check:true,reconcile:review});
      }
    }
    void check(0);
    return ()=>{controller.abort();clearTimeout(timer);};
  },[key,version,invoiceQueryClient]);
  async function confirm(review:string,body:object){
    if(!key || !review)throw new Error('An active organization, staff user and inspection are required.');
    if(sessionStorage.getItem(key)){refresh(v=>v+1);return;}
    sessionStorage.setItem(key,review);
    setNotice({key,text:`Submitting confirmed review ${review}...`,check:false});
    try {
      const res=await apiFetch(`${base}/import/invoices`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,reviewJobId:review})});
      // A rejected preflight has no job. A transport failure is not a rejection.
      if(res.status===400||res.status===409){const data=await res.json();if(!data.jobId && data.error && sessionStorage.getItem(key)===review){sessionStorage.removeItem(key);setNotice({key,text:`Review ${review}: ${data.error}`,check:false});return;}}
    }catch{/* Recover only via the authenticated receipt. */}
    refresh(v=>v+1);
  }
  const reconciled=()=>{
    if(!key||notice?.key!==key||notice.reconcile!==sessionStorage.getItem(key))return;
    sessionStorage.removeItem(key);setNotice(null);
  };
  return {confirm,notice:notice?.key===key?notice:null,check:()=>refresh(v=>v+1),reconciled};
}

// Only poll the actor-scoped receipt. Never repeat a provider request while waiting.
export async function quickBooksRequest(path:string,init?:RequestInit):Promise<Response>{
  const url=new URL(path,window.location.origin);
  if(url.origin!==window.location.origin || !url.pathname.startsWith('/api/integrations/quickbooks/'))throw new Error('Invalid QuickBooks route');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(path+String(init?.body??'')));
  const session=queryClient.getQueryData<{authenticated:boolean;user?:{id:string}}>([getApiUrl('/api/auth/session')]);
  const {activeOrgId}=resolveActiveOrganizationRole(queryClient.getQueryData<MyOrgsResult>([getApiUrl('/api/me/orgs')]));
  const scope=receiptScope(activeOrgId,session?.authenticated?session.user?.id:null);
  const key=scope && 'qb-receipt:'+scope+':'+Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
  const saved=key && sessionStorage.getItem(key);
  let response=saved?await poll(saved):await apiFetch(path,init);
  for(let attempt=0;response.status===202;attempt++){
    const id=(await response.json()).data?.jobId;
    if(typeof id!=='string')throw new Error('Invalid accounting submission receipt');
    if(key)sessionStorage.setItem(key,id);
    if(attempt>=30)throw new Error(`Submission ${id} is still pending. Reopen this action to check the receipt; do not resubmit.`);
    await new Promise(resolve=>setTimeout(resolve,1000));response=await poll(id);
  }
  if(key && (response.ok || (await response.clone().json().catch(()=>({}))).jobId))sessionStorage.removeItem(key);return response;
}
