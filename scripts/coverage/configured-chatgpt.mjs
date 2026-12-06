import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {nativeSiteSourceDigest} from './native-site-source.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)), prefix='/api/ai/connections/chatgpt';
const cases=[
  [`GET ${prefix}/status`,'organization.connection.inspect','chatgpt.connection_status','read'],
  [`POST ${prefix}/revoke/input`,'organization.connection.stage_revocation',null,'private input delivery'],
  [`POST ${prefix}/revoke`,'organization.connection.revoke','chatgpt.revoke_connection','reviewed submission'],
];

export function matchConfiguredChatGpt({envelope,inventory,mounted,sourceDigest,challenge}) {
  assert.match(sourceDigest,/^[\da-f]{64}$/);assert.match(challenge,/^[\da-f]{64}$/);
  assert.equal(envelope.sourceDigest,sourceDigest);assert.equal(envelope.challenge,challenge);assert.equal(envelope.rows.length,3);
  return cases.map(([transport,semanticId,operation,behavior])=>{
    const observed=envelope.rows.filter(r=>r.transport===transport);assert.equal(observed.length,1);
    const [{at,...row}]=observed;
    assert.match(at,/^server\/routes\/chatGptConnection\.routes\.ts:\d+$/);
    const sites=inventory.operations.flatMap(o=>o.native.filter(n=>n.transport===transport).map(n=>({n,id:o.semanticId})));
    assert.equal(sites.length,1);assert.equal(sites[0].id,semanticId);assert.equal(sites[0].n.at,at);
    assert.deepEqual(sites[0].n.guards,['member',operation?'tenantContext':'existingTenantContext','ownerAdmin']);
    assert.ok(!mounted.paths.includes(transport),'standard mount unexpectedly exposes conditional route');
    assert.ok(!mounted.contracts.some(c=>(operation&&c.id===operation)||c.transports.some(t=>`${t.method} ${t.path}`===transport)),'standard mount advertises conditional contract');
    const base={transport,mount:'configured DEV',httpStatus:200,operation};
    assert.deepEqual(row,behavior==='read'?{...base,result:'same public status; CSRF only in native response'}:
      operation?{...base,confirmedGoOperation:operation,submissionsPerPath:[1,1],revocationsPerPath:[1,1]}:
      {...base,result:'private input delivery',deliveredFields:['handle'],submissions:0,revocations:0});
    return {at,semanticId,...row,behavior,sourceDigest,standardMountCredit:false};
  });
}

export function freshConfiguredChatGpt(inventory,mounted,sourceDigest) {
  const challenge=randomBytes(32).toString('hex');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|comspec|temp|tmp|home|userprofile|lang|appdata|localappdata)$/i.test(k)));
  const result=spawnSync(process.execPath,['scripts/coverage/run-native-site-witnesses.mjs','--configured-chatgpt',challenge],{cwd:root,env,encoding:'utf8',timeout:360000,maxBuffer:4_000_000});
  if(result.error||result.status!==0)throw Error(`Configured DEV fixture failed: ${result.error??result.stderr??result.status}`);
  assert.equal(nativeSiteSourceDigest(),sourceDigest,'sources changed during configured mount verification');
  return matchConfiguredChatGpt({envelope:JSON.parse(result.stdout),inventory,mounted,sourceDigest,challenge});
}
