import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {expect,jest,test} from '@jest/globals';
import {webcrypto} from 'node:crypto';
import SettingsIntegrations from './integrations';
import {apiFetch} from '@/lib/queryClient';

let mockOrg='org-1',mockUser='staff-1';
jest.mock('@/assets/integrations/qb-logo-01.png',()=>'' );
jest.mock('@/assets/integrations/stripe-logo.png',()=>'' );
jest.mock('@/assets/integrations/enhanced-payment-systems-logo.png',()=>'' );
jest.mock('wouter',()=>({Link: 'a',useLocation:()=>['/',()=>{}]}));
jest.mock('react-router-dom',()=>({Link:'a'}));
jest.mock('@/hooks/useAuth',()=>({useAuth:()=>({user:{id:mockUser}})}));
jest.mock('@/hooks/useActiveOrganizationRole',()=>({useActiveOrganizationRole:()=>({activeOrgId:mockOrg,isAdminOrOwner:true}),resolveActiveOrganizationRole:()=>({activeOrgId:mockOrg})}));
jest.mock('@/hooks/useOrgPreferences',()=>({useOrgPreferences:()=>({})}));
jest.mock('@/hooks/usePaymentSettings',()=>({usePaymentSettings:()=>({}),useUpdatePaymentSettings:()=>({})}));
jest.mock('@/hooks/use-toast',()=>({useToast:()=>({toast:jest.fn()})}));
jest.mock('@/components/settings/PaymentProcessorSettingsCard',()=>({PaymentProcessorSettingsCard:()=>null}));
jest.mock('@/lib/apiConfig',()=>({getApiUrl:(s:string)=>s}));
jest.mock('@/lib/queryClient',()=>({apiFetch:jest.fn(),queryClient:{getQueryData:()=>({authenticated:true,user:{id:mockUser}})}}));
const reply=(body:unknown,status=200)=>({ok:status<300,status,json:async()=>body} as Response);

test('staff page resumes the confirmed import before any 202 without recreating the selection',async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  Object.defineProperty(window.crypto,'subtle',{configurable:true,value:webcrypto.subtle});
  sessionStorage.clear();const calls:string[]=[];
  let finish!:(r:Response)=>void, pending=true;
  jest.mocked(apiFetch).mockImplementation(async(path,init)=>{
    calls.push(`${init?.method??'GET'} ${path}`);
    if(path.includes('import-preview'))return reply({data:{rows:[{qbInvoiceId:'private-id',classification:'historical',totalAmt:10,balance:0,canImport:true}]}});
    if(path.endsWith('/inspection'))return reply({data:{digest:'private-digest',rows:[]},jobId:'review-1'});
    if(path.endsWith('/import/invoices'))return new Promise(r=>{finish=r;});
    expect(path).toBe('/api/integrations/quickbooks/jobs/review-1/submission?view=browser&by=review');
    return pending?reply({data:{state:'claimed',jobId:'confirmed-job'}},202):reply({jobId:'confirmed-job',state:'completed',data:{created:1,updated:0,skipped:0,failed:0,importedOpenAr:0,importedHistorical:1}});
  });
  const host=document.createElement('div');document.body.append(host);let root=createRoot(host);
  const client=new QueryClient({defaultOptions:{queries:{enabled:false,queryFn:async()=>({}),retry:false}}});client.setQueryData(['/api/integrations/quickbooks/status'],{connected:true});
  const render=()=>act(async()=>{root.render(<QueryClientProvider client={client}><SettingsIntegrations/></QueryClientProvider>);});
  const click=async(label:string)=>{const el=Array.from(document.querySelectorAll('button')).find(b=>b.textContent===label);expect(el).toBeTruthy();await act(async()=>el!.click());};
  try{
    await render();await click('Preview Historical');await click('Import this batch');await click('Confirm reviewed import');
    expect(calls.at(-1)).toMatch(/^POST .*\/import\/invoices$/);expect(sessionStorage.length).toBe(1);expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe('review-1');
    act(()=>root.unmount());root=createRoot(host);const before=calls.length;
    mockOrg='other-org';await render();mockOrg='org-1';mockUser='other-user';await render();expect(calls.length).toBe(before);expect(host.textContent).not.toContain('review-1');
    mockUser='staff-1';await render();expect(host.textContent).toContain('confirmed-job');pending=false;
    await act(async()=>{await new Promise(r=>setTimeout(r,1100));});
    expect(host.textContent).toContain('Import job confirmed-job completed: 1 created');expect(sessionStorage.length).toBe(0);
    expect(calls.slice(before)).toEqual(Array(2).fill('GET /api/integrations/quickbooks/jobs/review-1/submission?view=browser&by=review'));
  }finally{finish?.(reply({},202));act(()=>root.unmount());client.clear();host.remove();sessionStorage.clear();}
});

test.each(['stale','abandoned','uncertain','failed'])('shows the authenticated %s job without offering the old confirmation',async state=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  mockOrg='org-1';mockUser='staff-1';const key='qb-confirmed:["org-1","staff-1"]';sessionStorage.setItem(key,'review-1');
  const fetch=jest.mocked(apiFetch);fetch.mockClear().mockResolvedValue(reply({success:false,state,jobId:'original-job',error:`Job original-job: ${state}. Reconcile or inspect before proceeding.`},409));
  const host=document.createElement('div');const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{enabled:false,queryFn:async()=>({})}}});
  try{
    await act(async()=>root.render(<QueryClientProvider client={client}><SettingsIntegrations/></QueryClientProvider>));
    expect(host.textContent).toContain(`Job original-job: ${state}`);expect(host.textContent).not.toContain('Confirm reviewed import');
    expect(fetch.mock.calls.map(([url])=>url)).toEqual(['/api/integrations/quickbooks/jobs/review-1/submission?view=browser&by=review']);
    expect(sessionStorage.getItem(key)).toBe(['abandoned','uncertain'].includes(state)?'review-1':null);
  }finally{act(()=>root.unmount());client.clear();sessionStorage.clear();}
});
