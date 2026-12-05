import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {jest} from '@jest/globals';
import SelectOrgPage from './SelectOrgPage';
import {finishOrgSelection} from '@/lib/finishOrgSelection';

jest.mock('@/lib/apiConfig',()=>({getApiUrl:(path:string)=>path}));
jest.mock('@/lib/finishOrgSelection',()=>({finishOrgSelection:jest.fn()}));
Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});

it.each([false,true])('native selector with a single membership (reviewed=%s)',async reviewed=>{
  window.history.replaceState(null,'',reviewed?'/select-org?reviewed=1':'/select-org');
  const original=global.fetch;
  const fetch=jest.fn<typeof global.fetch>(async (url)=>new Response());
  const reply=(data:unknown)=>({ok:true,json:async()=>({success:true,data})} as Response);
  fetch.mockImplementation(async url=>String(url).endsWith('/orgs')?reply({orgs:[{id:'real',name:'Member shop',role:'member',slug:'shop'}]}):reply({lastActiveOrgId:'real'}));
  global.fetch=fetch;
  const client=new QueryClient(), host=document.createElement('div'),root=createRoot(host);
  const settle=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,15));});
  try {
    await act(async()=>root.render(<QueryClientProvider client={client}><SelectOrgPage/></QueryClientProvider>));
    await settle();
    if(reviewed){
      expect(fetch.mock.calls.map(c=>c[0])).toEqual(['/api/me/orgs']);
      const label=Array.from(host.querySelectorAll('p')).find(p=>p.textContent==='Member shop');
      expect(label).toBeDefined();await act(async()=>label!.click());
    }
    await settle();
    expect(fetch.mock.calls[1]).toEqual(['/api/me/active-org',expect.objectContaining({credentials:'include',body:JSON.stringify({orgId:'real',...(reviewed&&{reviewedSelector:true})})})]);
    expect(finishOrgSelection).toHaveBeenCalledWith(client);
  } finally {act(()=>root.unmount());client.clear();global.fetch=original;}
});
