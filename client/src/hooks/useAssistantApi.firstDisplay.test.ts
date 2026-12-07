import {describe,expect,jest,test} from '@jest/globals';
import {retainFirstDisplayAfterHistory} from './useAssistantApi';
import type {AssistantConversationDetail} from '@/features/assistant/types';

jest.mock('@/lib/apiConfig',()=>({apiUrl:(path:string)=>path,resolveCanonicalApiRequestUrl:(path:string)=>path}));

const message=(id:string,role:'user'|'assistant',content:string,correlationId='turn-1')=>({
  id,role,content,correlationId,structuredCards:[],attachments:[],provider:null,model:null,
  createdAt:'2026-12-07T19:42:12.000Z',
});

describe('first display after automatic history refetch',()=>{
  const user=message('user-1','user','Are they current?');
  const withheld=message('answer-1','assistant','The reply was saved, but its source access cannot be verified for display.');
  const answer=message('answer-1','assistant','There is a past-due balance.');
  const detail={id:'conversation-1',messages:[user,withheld]} as unknown as AssistantConversationDetail;
  const turn={status:'responded',correlationId:'turn-1',usage:{conversationId:'conversation-1'},message:answer as AssistantConversationDetail['messages'][number]};

  test('keeps only the exact server POST answer after its automatic GET',()=>{
    const visible=retainFirstDisplayAfterHistory(detail,'conversation-1',turn);
    expect(visible?.messages[1]?.content).toBe('There is a past-due balance.');
    expect(detail.messages[1]?.content).toContain('cannot be verified');
  });

  test.each([
    {conversationId:'other',turn},
    {conversationId:'conversation-1',turn:{...turn,correlationId:'other-turn'}},
    {conversationId:'conversation-1',turn:{...turn,message:{...answer,id:'other-answer'}}},
    {conversationId:'conversation-1',turn:{...turn,status:'failed'}},
  ])('refuses a mismatched or failed POST',({conversationId,turn:attempt})=>{
    expect(retainFirstDisplayAfterHistory(detail,conversationId,attempt as typeof turn)).toBe(detail);
  });
});
