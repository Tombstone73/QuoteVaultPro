import { test } from '@jest/globals';

// A fresh process has no notification, service instance or adapter cache from GO.
test('restart a committed synthetic pull',async()=>{
if(process.env.INBOUND_STAFF_PULL_CHILD!=='fixture')throw Error('Requires the isolated staff-pull fixture');
const {InboundEmailIngestionService}=await import('../../services/inboundEmailIngestionService');
const {pool}=await import('../../db');
const message=JSON.parse(process.env.INBOUND_STAFF_PULL_MESSAGE!);message.receivedAt=new Date(message.receivedAt);
let listed=0,fetched=0;
try{
  const restart=new InboundEmailIngestionService(undefined,{gmail:{
    listRecentMessages:async(_box,_limit,onPage)=>{listed++;await onPage?.([{messageId:message.messageId,threadId:null}]);return [message];},
    getMessage:async(_box,id)=>{if(id!==message.messageId)throw Error('Unexpected fixture identity');fetched++;return message;},
    downloadAttachment:async()=>{throw Error('No fixture attachment');},
  }});
  await restart.recoverStaffPulls(process.env.INBOUND_STAFF_PULL_ORG!);console.log(`STAFF_PULL_COUNTS:${listed},${fetched}`);
}finally{await pool.end();}
});
