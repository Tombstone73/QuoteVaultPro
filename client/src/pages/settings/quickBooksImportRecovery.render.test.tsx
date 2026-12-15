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
    if(path.includes('import-preview'))return reply({ success:true, data:{scope:'historical',page:1,pageSize:50,
      sourceRowsOnPage:1,alreadyImportedExcludedOnPage:0,hasNextPage:false,
      rows:[{qbInvoiceId:'private-id',classification:'historical',totalAmt:10,balance:0,canImport:true}]}});
    if(path.endsWith('/inspection'))return reply({data:{digest:'private-digest',netArCents:0,rows:[{id:'private-id',action:'historical',total:10,tax:0,balance:0,currency:'USD',warnings:[]}]},jobId:'review-1'});
    if(path.endsWith('/import/invoices'))return new Promise(r=>{finish=r;});
    expect(path).toBe('/api/integrations/quickbooks/jobs/review-1/submission?view=browser&by=review');
    return pending?reply({data:{state:'claimed',jobId:'confirmed-job'}},202):reply({jobId:'confirmed-job',state:'completed',data:{created:1,updated:0,skipped:0,failed:0,importedOpenAr:0,importedHistorical:1}});
  });
  const host=document.createElement('div');document.body.append(host);let root=createRoot(host);
  const client=new QueryClient({defaultOptions:{queries:{enabled:false,queryFn:async()=>({}),retry:false}}});client.setQueryData(['/api/integrations/quickbooks/status'],{connected:true});
  const render=()=>act(async()=>{root.render(<QueryClientProvider client={client}><SettingsIntegrations/></QueryClientProvider>);});
  const click=async(label:string)=>{const el=Array.from(document.querySelectorAll('button')).find(b=>b.textContent===label);expect(el).toBeTruthy();await act(async()=>el!.click());};
  try{
    await render();await click('Preview Historical');await click('Select eligible on this page');await click('Review Selected (1)');await click('Confirm historical import');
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
    expect(host.textContent).toContain(`Job original-job: ${state}`);expect(host.textContent).not.toContain('Confirm historical import');
    expect(fetch.mock.calls.map(([url])=>url)).toEqual(['/api/integrations/quickbooks/jobs/review-1/submission?view=browser&by=review']);
    expect(sessionStorage.getItem(key)).toBe(['abandoned','uncertain'].includes(state)?'review-1':null);
  }finally{act(()=>root.unmount());client.clear();sessionStorage.clear();}
});


test('paginates source batches, explains a fully linked page, and clears the previous page selection', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  sessionStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, queryFn: async () => ({}), retry: false } } });
  client.setQueryData(['/api/integrations/quickbooks/status'], { connected: true });

  const candidate = (id: string) => ({
    qbInvoiceId: id, qbDocNumber: id, classification: 'open_ar', totalAmt: 20, balance: 20, canImport: true,
  });
  const pages = {
    'open_ar:1': { rows: [], sourceRowsOnPage: 50, alreadyImportedExcludedOnPage: 50, hasNextPage: true },
    'open_ar:2': {
      rows: Array.from({ length: 50 }, (_, index) => candidate('AR-' + (index + 51))),
      sourceRowsOnPage: 50, alreadyImportedExcludedOnPage: 0, hasNextPage: false,
    },
    'historical:1': {
      rows: [candidate('H-1')], sourceRowsOnPage: 50, alreadyImportedExcludedOnPage: 49, hasNextPage: true,
    },
    'historical:2': {
      rows: [candidate('H-51')], sourceRowsOnPage: 2, alreadyImportedExcludedOnPage: 1, hasNextPage: false,
    },
    'all_unsynced:1': {
      rows: [candidate('ALL-1')], sourceRowsOnPage: 1, alreadyImportedExcludedOnPage: 0, hasNextPage: false,
    },
  };
  const seen: string[] = [];
  jest.mocked(apiFetch).mockImplementation(async path => {
    const url = new URL(path, 'http://fixture.test');
    expect(url.pathname).toBe('/api/integrations/quickbooks/import-preview/invoices');
    const scope = url.searchParams.get('scope');
    const page = Number(url.searchParams.get('page'));
    const key = scope + ':' + page as keyof typeof pages;
    expect(url.searchParams.get('pageSize')).toBe('50');
    expect(pages[key]).toBeDefined();
    seen.push(key);
    return reply({ success: true, data: { ...pages[key], scope, page, pageSize: 50 } });
  });

  const button = (label: string) => {
    const element = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === label);
    expect(element).toBeDefined();
    return element!;
  };
  const click = async (label: string) => {
    await act(async () => button(label).click());
  };
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><SettingsIntegrations /></QueryClientProvider>));
    await click('Preview Open A/R');
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      'All 50 invoices on this page are already linked. Continue to the next page.',
    );
    expect(button('Open A/R')).toBeDefined();
    expect(button('Next page').disabled).toBe(false);
    await click('Next page');
    expect(host.textContent).toContain('AR-51');
    expect(host.textContent).toContain('AR-100');
    expect(button('Next page').disabled).toBe(true);
    expect(host.querySelector('[role="status"]')).toBeNull();

    await click('Historical');
    expect(host.textContent).toContain('1 candidate on this page · 49 already linked and excluded');
    await click('Select eligible on this page');
    expect(button('Review Selected (1)').disabled).toBe(false);
    await click('Next page');
    expect(host.textContent).toContain('Historical — page 2');
    expect(host.textContent).toContain('H-51');
    expect(button('Review Selected (0)').disabled).toBe(true);
    expect(button('Next page').disabled).toBe(true);

    await click('Select eligible on this page');
    await click('All unsynced');
    expect(host.textContent).toContain('ALL-1');
    expect(button('Review Selected (0)').disabled).toBe(true);
    expect(seen).toEqual(['open_ar:1', 'open_ar:2', 'historical:1', 'historical:2', 'all_unsynced:1']);
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    sessionStorage.clear();
  }
});
