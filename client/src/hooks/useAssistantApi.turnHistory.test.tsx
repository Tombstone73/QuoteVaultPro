import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { jest } from '@jest/globals';
import { apiRequest } from '@/lib/queryClient';
import { useSendAssistantTurn } from './useAssistantApi';

jest.mock('@/lib/queryClient', () => ({ apiRequest: jest.fn() }));
jest.mock('@/lib/apiConfig', () => ({ getApiUrl: jest.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the saved answer from the automatic conversation refetch after send', async () => {
  const queries=new QueryClient(), key=['/api/assistant/conversations','conversation-1'];
  const answer={id:'answer-1',role:'assistant',content:'The account is Active and has past-due invoices.'};
  const detail={id:'conversation-1',messages:[{id:'question-1',role:'user',content:'Are they current?'},answer]};
  const query=jest.fn(async()=>detail);
  const unsubscribe=new QueryObserver(queries,{queryKey:key,queryFn:query,staleTime:Infinity}).subscribe(()=>{});
  const root=createRoot(document.createElement('div'));
  let send!:ReturnType<typeof useSendAssistantTurn>['mutateAsync'];
  function Probe(){send=useSendAssistantTurn().mutateAsync;return null;}
  jest.mocked(apiRequest).mockResolvedValueOnce({json:async()=>({data:{message:answer,status:'responded'}})} as Response);
  try {
    await act(async()=>{act(()=>root.render(<QueryClientProvider client={queries}><Probe/></QueryClientProvider>));});
    await act(async()=>{await send({conversationId:'conversation-1',message:'Are they current?',context:{contextVersion:'v1',route:'/',pageTitle:'Workspace',capturedAt:new Date().toISOString(),selectedRecordIds:[],activeFilters:[],unsavedChanges:false}});});
    expect(query).toHaveBeenCalledTimes(2);
    expect(queries.getQueryData(key)).toEqual(detail);
  } finally {unsubscribe();act(()=>root.unmount());queries.clear();}
});
