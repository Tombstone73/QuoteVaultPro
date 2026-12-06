import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {matchConfiguredChatGpt} from './configured-chatgpt.mjs';

test('configured evidence is site-specific, fresh, and cannot claim a private capture or disabled registration',()=>{
  const sourceDigest='0'.repeat(64),challenge='1'.repeat(64);
  const rows=readFileSync(new URL('./chatgpt-connection.evidence.jsonl',import.meta.url),'utf8').trim().split('\n').map((s,i)=>({...JSON.parse(s),at:`server/routes/chatGptConnection.routes.ts:${i+1}`}));
  const operations=rows.map((r,i)=>({semanticId:'organization.connection.'+['inspect','stage_revocation','revoke'][i],native:[{at:r.at,transport:r.transport,guards:['member',i===1?'existingTenantContext':'tenantContext','ownerAdmin']}]}));
  const input={sourceDigest,challenge,envelope:{sourceDigest,challenge,rows},inventory:{operations},mounted:{paths:[],contracts:[]}};
  assert.ok(matchConfiguredChatGpt(input).every(r=>r.standardMountCredit===false));
  for(const mutate of [i=>i.envelope.sourceDigest='2'.repeat(64),i=>i.envelope.challenge='3'.repeat(64),i=>i.envelope.rows[0].at+='0',
    i=>i.envelope.rows[1].operation=i.envelope.rows[2].operation,i=>i.envelope.rows[1].submissions=1,i=>i.mounted.paths.push(rows[0].transport),
    i=>i.mounted.contracts.push({id:rows[0].operation,transports:[]}),i=>i.inventory.operations[1].native[0].guards[1]='tenantContext',
    i=>i.envelope.rows[0].csrfToken='not-public',i=>i.envelope.rows[2].revocationsPerPath=[2,1]]){
    const invalid=structuredClone(input);mutate(invalid);assert.throws(()=>matchConfiguredChatGpt(invalid));
  }
});
