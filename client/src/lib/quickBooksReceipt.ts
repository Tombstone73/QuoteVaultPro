import { apiFetch } from './queryClient';

// Only poll the actor-scoped receipt. Never repeat a provider request while waiting.
export async function quickBooksRequest(path:string,init?:RequestInit):Promise<Response>{
  const url=new URL(path,window.location.origin);
  if(url.origin!==window.location.origin || !url.pathname.startsWith('/api/integrations/quickbooks/'))throw new Error('Invalid QuickBooks route');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(path+String(init?.body??'')));
  const key='qb-receipt:'+Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
  const poll=(id:string)=>apiFetch(`/api/integrations/quickbooks/jobs/${encodeURIComponent(id)}/submission?view=browser`);
  const saved=sessionStorage.getItem(key);
  let response=saved?await poll(saved):await apiFetch(path,init);
  for(let attempt=0;response.status===202;attempt++){
    const id=(await response.json()).data?.jobId;
    if(typeof id!=='string')throw new Error('Invalid accounting submission receipt');
    sessionStorage.setItem(key,id);
    if(attempt>=30)throw new Error(`Submission ${id} is still pending. Reopen this action to check the receipt; do not resubmit.`);
    await new Promise(resolve=>setTimeout(resolve,1000));response=await poll(id);
  }
  sessionStorage.removeItem(key);return response;
}
