import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { organizations, userOrganizations, users, organizationAiSettings } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { registerAiFoundationRoutes } from '../routes/aiFoundation.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { tenantContext } from '../tenantContext';
import { readFileSync, writeFileSync } from 'node:fs';

const root = '/api/ai/connections/chatgpt', operation = 'chatgpt.revoke_connection';
const org = randomUUID(), user = randomUUID(), actor = { organizationId: org, userId: user, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants] };
const origin = 'https://dev.printershero.com', resource = 'https://api-dev.printershero.com/mcp', issuer = 'https://fixture.invalid';
const env = { MCP_DEV_ENABLED:'true', RAILWAY_ENVIRONMENT_NAME:'development', MCP_DEV_RESOURCE_URL:resource, MCP_DEV_ISSUER:issuer,
  MCP_DEV_JWKS_URL:issuer+'/.well-known/jwks.json', MCP_DEV_INTROSPECTION_URL:issuer+'/admin/oauth2/introspect', ORY_DEV_API_BASE_URL:issuer,
  ORY_DEV_API_KEY:randomUUID(), ORY_CHATGPT_CLIENT_ID:'fixture', ORY_CHATGPT_REDIRECT_URI:'https://chatgpt.com/connector/oauth/fixture', APP_PUBLIC_WEB_ORIGIN:origin };
const savedEnv = Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
const otherOrg=randomUUID(), peer=randomUUID();
let signedIn=user, sessionID='fixture-session';
let grant: string;
const list = jest.fn(async () => ({data: [org,otherOrg].map(o=>({consent_request_id: o===org?grant:'foreign-grant', context: { ph_org_id: o, integration: 'chatgpt_business_read' }, grant_scope: ['business:read'], grant_access_token_audience: [resource], consent_request: {client:{}}}))}));
const send = jest.fn(async () => {});
jest.unstable_mockModule('../services/mcp/oryDevOAuth', () => ({ oryDevApi: () => ({ listOAuth2ConsentSessions: list, revokeOAuth2ConsentSessions: send }), trustedChatGptClient: () => true, validChatGptRequest: () => false, safeOryRedirect: () => null }));
const app = express(); app.use(express.json());
const allocations = new WeakMap<object,string>(), reached = new Map<string,string>();
app.use((req,res,next)=>{res.once('finish',()=>{
  const at=allocations.get(req.route); if(at && res.statusCode===200) reached.set(`${req.method} ${req.route.path}`,at);
});next();});
const pass: express.RequestHandler = (_r,_s,next) => next();
app.use((req,_res,next) => { Object.assign(req,{ sessionID, isAuthenticated:()=>true, user:{id:signedIn,accountType:'INTERNAL_USER'} }); next(); });
const middleware = { isAuthenticated:pass,tenantContext,requireOrgOwnerAdmin:pass };
registerAiFoundationRoutes(app,middleware); registerAssistantExecutionRoutes(app,middleware);
const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false, staffOperations:registry});
const oldSecret = process.env.SESSION_SECRET;
beforeAll(async () => {
  const { registerChatGptConnectionRoutes } = await import('../routes/chatGptConnection.routes');
  Object.assign(process.env,env,{MCP_DEV_ENABLED:'false'});
  const disabled=express(); registerChatGptConnectionRoutes(disabled,tenantContext);
  await request(disabled).get(root+'/status').expect(404);
  for(const path of ['/revoke','/revoke/input']) await request(disabled).post(root+path).send({}).expect(404);
  expect(await staffOperationsFor(disabled).discover(actor)).toEqual([]);
  Object.assign(process.env,env);
  const router=express.Router as any,original=router.route;
  router.route=function(this:any,...args:any[]) {const route=original.apply(this,args),at=new Error().stack?.replaceAll('\\','/').match(/\/(server\/routes\/chatGptConnection\.routes\.ts:\d+):\d+/)?.[1];if(at) allocations.set(route,at);return route;};
  try {registerChatGptConnectionRoutes(app,tenantContext);} finally {router.route=original;}
  process.env.SESSION_SECRET = randomUUID();
  await db.insert(organizations).values({id:org,slug:org,name:'Revoke test'});
  await db.insert(users).values({id:user,email:`${user}@test.invalid`});
  await db.insert(userOrganizations).values({organizationId:org,userId:user,isDefault:true,role:'admin'});
  await db.insert(organizations).values({id:otherOrg,slug:otherOrg,name:'Other revoke test'});
  await db.insert(users).values({id:peer,email:`${peer}@test.invalid`});
  await db.insert(userOrganizations).values([{organizationId:org,userId:peer,isDefault:true,role:'admin'}, {organizationId:otherOrg,userId:user,role:'admin'}]);
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
});
beforeEach(async () => { grant=randomUUID(); signedIn=user; sessionID='fixture-session'; send.mockClear(); list.mockClear(); await db.update(userOrganizations).set({isActive:true}).where(eq(userOrganizations.userId,user)); });
afterAll(async () => { for(const [k,v] of Object.entries({...savedEnv,SESSION_SECRET:oldSecret})) {if(v===undefined) delete process.env[k]; else process.env[k]=v;} await pool.end(); });
async function capture() {
  const status=await request(app).get(root+'/status').expect(200);
  const response=await request(app).post(root+'/revoke/input').set('origin',origin).set('x-chatgpt-revoke-csrf',status.body.data.csrfToken).send({}).expect(200);
  return response.body.data;
}
const submit=(input:unknown)=>db.transaction(tx=>registry.execute(operation,actor,input,tx)) as Promise<{submissionId:string}>;
const state=async(id:string)=>(await db.execute(sql`select state from chatgpt_revoke_submissions where id=${id}`)).rows[0]?.state;

test('private capture neither provisions a tenant nor persists an implicit selection or business edit', async()=>{
  const tenantless=randomUUID(); await db.insert(users).values({id:tenantless});
  const savedOrg=async(id:string)=>(await db.select({org:users.lastActiveOrgId}).from(users).where(eq(users.id,id)))[0].org;
  const membership=async(id:string)=>db.select().from(userOrganizations).where(eq(userOrganizations.userId,id));
  const settings=()=>db.select().from(organizationAiSettings).where(eq(organizationAiSettings.orgId,org));
  const submissions=async()=>Number((await db.execute(sql`select count(*) as n from chatgpt_revoke_submissions where organization_id=${org}`)).rows[0].n);
  const input=()=>request(app).post('/api/ai/settings/input').send({assistantEnabled:false});
  const revokeInput=(token:string)=>request(app).post(root+'/revoke/input').set('origin',origin).set('x-chatgpt-revoke-csrf',token).send({});
  signedIn=tenantless;
  for (const call of [input(),revokeInput('not-a-token')]) {
    expect((await call.expect(409)).body.code).toBe('ORG_SELECTION_REQUIRED');
    expect(await membership(tenantless)).toEqual([]); expect(await savedOrg(tenantless)).toBeNull();
  }
  expect(list).not.toHaveBeenCalled();
  signedIn=peer;
  const token=(await request(app).get(root+'/status').expect(200)).body.data.csrfToken;
  // Exercise the sole-membership fallback, NOT the default or last-active branches.
  await db.update(userOrganizations).set({isDefault:false}).where(eq(userOrganizations.userId,peer));
  const before=await settings(), members=await membership(peer), count=await submissions();
  expect(before[0].assistantEnabled).toBe(true); expect(await savedOrg(peer)).toBeNull();
  try {
    for(const call of [input(),revokeInput(token)]) {
      const result=await call.expect(200); expect(Object.keys(result.body.data)).toEqual(['handle']);
      expect(await savedOrg(peer)).toBeNull(); expect(await membership(peer)).toEqual(members);
      expect(await settings()).toEqual(before); expect(await submissions()).toBe(count); expect(send).not.toHaveBeenCalled();
    }
    await revokeInput('not-a-token').expect(403); expect(await savedOrg(peer)).toBeNull();
    // The ordinary write remains separate and keeps its original tenant resolver.
    await request(app).patch('/api/ai/settings').send({assistantEnabled:false}).expect(200);
    expect((await settings())[0].assistantEnabled).toBe(false); expect(await savedOrg(peer)).toBe(org);
  } finally {
    await db.update(organizationAiSettings).set({assistantEnabled:true}).where(eq(organizationAiSettings.orgId,org));
    await db.update(userOrganizations).set({isDefault:true}).where(eq(userOrganizations.userId,peer));
  }
});

test('canonical active membership permits native settings and revoked membership denies settings and connection reads', async()=>{
  await request(app).get('/api/ai/settings').expect(200);
  await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,user));
  await request(app).get(root+'/status').expect(403);
  await expect(registry.read('chatgpt.connection_status',actor,{})).rejects.toThrow(/unavailable/);
  await expect(registry.read('ai.settings',actor,{})).rejects.toThrow(/unavailable/);
  expect(list).not.toHaveBeenCalled();
});

test('configured staff URLs: safe status, attended input only, identical native and persisted GO writer',async()=>{
  const read=jest.spyOn(registry,'read'), write=jest.spyOn(registry,'execute');
  const readId='chatgpt.connection_status', statusPath=root+'/status', capturePath=root+'/revoke/input', revokePath=root+'/revoke';
  const submitCount=async()=>Number((await db.execute(sql`select count(*) as n from chatgpt_revoke_submissions where actor_user_id=${user} and organization_id=${org}`)).rows[0].n);
  const before=await submitCount();
  try {
    const statusResponse=await request(app).get(statusPath).expect(200);
    const {data}=statusResponse.body;
    expect(read.mock.calls).toEqual([[readId,expect.objectContaining({userId:user,organizationId:org}),{}]]);
    const {csrfToken,...publicStatus}=data;
    expect(Object.keys(publicStatus).sort()).toEqual(['authorizationGranted','lastRevocation','pluginInstallation','providerConfigured','resource','scope']);
    expect(typeof csrfToken).toBe('string');
    expect((await registry.readWithReceipt(readId,actor,{})).data).toEqual(publicStatus);
    const post=(path:string,from=origin)=>request(app).post(path).set('origin',from).set('x-chatgpt-revoke-csrf',csrfToken).send({});
    await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,peer)); signedIn=peer;
    try {
      await request(app).get(statusPath).expect(403);
      for(const path of [capturePath,revokePath]) await post(path).expect(403);
      const member={...actor,userId:peer,organizationRole:'member',permissions:[...resolveOrganizationRoleAuthority('member').grants]};
      expect((await registry.discover(member)).some(o=>o.id.startsWith('chatgpt.'))).toBe(false);
    } finally {signedIn=user;await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,peer));}
    for (const path of [capturePath,revokePath]) {
      await post(path,'https://other.invalid').expect(403);
      sessionID='different-session'; await post(path).expect(403); sessionID='fixture-session';
      signedIn=peer; await post(path).expect(403); signedIn=user;
      await post(path).set('x-organization-id',otherOrg).expect(400);
    }
    const captureResponse=await post(capturePath).expect(200);
    const captured=captureResponse.body.data;
    await expect(registry.preview(operation,actor,{...captured,grantId:grant})).rejects.toThrow();
    await expect(registry.read(readId,actor,{organizationId:otherOrg})).rejects.toThrow();
    expect(Object.keys(captured)).toEqual(['handle']); expect(write).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); expect(await submitCount()).toBe(before);
    const captureEvidence={transport:`POST ${capturePath}`,mount:'configured DEV',httpStatus:captureResponse.status,operation:write.mock.calls[0]?.[0]??null,result:'private input delivery',deliveredFields:Object.keys(captured),submissions:await submitCount()-before,revocations:send.mock.calls.length};
    for(const forbidden of [{...actor,userId:peer},{...actor,organizationId:otherOrg}]) await expect(registry.preview(operation,forbidden,captured)).rejects.toThrow(/unavailable/i);
    const f=await dispatchNativeGoFixture(app,gateway,actor,operation,captured);
    expect(JSON.stringify(f.plan)).not.toContain(csrfToken); expect(JSON.stringify(f.plan)).not.toContain(grant);
    expect(write).not.toHaveBeenCalled(); await f.go().expect(200); await f.go().expect(200);
    expect(write.mock.calls.map(c=>c[0])).toEqual([operation]); expect(await submitCount()).toBe(before+1);
    expect(send.mock.calls).toEqual([[{subject:user,consentRequestId:grant}]]);
    const goRows=await submitCount()-before, goCalls=send.mock.calls.length;
    grant=randomUUID(); const fresh=(await request(app).get(statusPath).expect(200)).body.data.csrfToken;
    const revokeResponse=await request(app).post(revokePath).set('origin',origin).set('x-chatgpt-revoke-csrf',fresh).send({}).expect(200);
    expect(write.mock.calls.map(c=>c[0])).toEqual([operation,operation]); expect(await submitCount()).toBe(before+2);
    expect(send).toHaveBeenLastCalledWith({subject:user,consentRequestId:grant}); expect(send).toHaveBeenCalledTimes(2);
    const cohort=readFileSync('scripts/coverage/ec2f-inventory.evidence.jsonl','utf8').split('\n').filter(x=>x.includes('server/routes/chatGptConnection.routes.ts')).map(x=>JSON.parse(x).transport).sort();
    expect(cohort).toEqual([`GET ${statusPath}`,`POST ${revokePath}`,`POST ${capturePath}`].sort());
    const transports=registry.coverage().filter(op=>[readId,operation].includes(op.id)).flatMap(op=>op.transports.map(t=>`${t.method} ${t.path}`));
    expect(transports.sort()).toEqual([`GET ${statusPath}`,`POST ${revokePath}`]);
    const observations=[{transport:`GET ${statusPath}`,mount:'configured DEV',httpStatus:statusResponse.status,operation:read.mock.calls[0][0],result:'same public status; CSRF only in native response'},captureEvidence,
      {transport:`POST ${revokePath}`,mount:'configured DEV',httpStatus:revokeResponse.status,operation:write.mock.calls[1][0],confirmedGoOperation:write.mock.calls[0][0],submissionsPerPath:[await submitCount()-before-goRows,goRows],revocationsPerPath:[send.mock.calls.length-goCalls,goCalls]}];
    expect(observations).toEqual(readFileSync('scripts/coverage/chatgpt-connection.evidence.jsonl','utf8').trim().split('\n').map(line=>JSON.parse(line)));
    if(process.env.PH_CONFIGURED_SITE_OUTPUT) writeFileSync(process.env.PH_CONFIGURED_SITE_OUTPUT, JSON.stringify(observations.map(o=>{
      const at=reached.get(o.transport);expect(at).toMatch(/^server\/routes\/chatGptConnection\.routes\.ts:\d+$/);return {...o,at};
    })),{flag:'wx'});
  } finally { read.mockRestore(); write.mockRestore(); }
});

test('rollback discards submission and all provider work; persisted GO replay sends once', async()=>{
  const input=await capture(); list.mockClear(); let id='';
  await expect(withOperationalEventScope(()=>db.transaction(async tx=>{
    const result=await registry.execute(operation,actor,input,tx) as {submissionId:string}; id=result.submissionId;
    expect(list).not.toHaveBeenCalled(); throw new Error('fixture rollback');
  }))).rejects.toThrow('fixture rollback');
  expect(await state(id)).toBeUndefined(); expect(send).not.toHaveBeenCalled();
  const f=await dispatchNativeGoFixture(app,gateway,actor,operation,input);
  expect(JSON.stringify(f.plan)).not.toContain(grant);
  await f.go().expect(200); await f.go().expect(200);
  expect(send).toHaveBeenCalledTimes(1);
});

test('post-commit membership loss prevents both provider listing and delivery',async()=>{
  const input=await capture(); list.mockClear();
  const result=await withOperationalEventScope(async()=>{
    const row=await submit(input);
    expect(await state(row.submissionId)).toBe('queued');
    await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,user)); return row;
  });
  expect(await state(result.submissionId)).toBe('stale'); expect(send).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
});

test('native HTTP delivery returns success only after sending and replay makes no second call',async()=>{
  const status=await request(app).get(root+'/status').expect(200);
  const revoke=()=>request(app).post(root+'/revoke').set('origin',origin).set('x-chatgpt-revoke-csrf',status.body.data.csrfToken).send({});
  expect((await revoke().expect(200)).body.data.authorizationGranted).toBe(false);
  await revoke().expect(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith({subject:user,consentRequestId:grant});
});

test('a changed grant set is stale, an uncertain provider call is never resubmitted', async()=>{
  const old=await capture(); grant=randomUUID();
  const stale=await withOperationalEventScope(()=>submit(old));
  expect(await state(stale.submissionId)).toBe('stale'); expect(send).not.toHaveBeenCalled();
  const input=await capture(); send.mockRejectedValueOnce(new Error('ambiguous local fixture'));
  const failed=await withOperationalEventScope(()=>submit(input));
  expect(await state(failed.submissionId)).toBe('uncertain');
  const status=await request(app).get(root+'/status').expect(200);
  expect(status.body.data.lastRevocation).toEqual({...failed,state:'uncertain'});
  const newCapture=await capture(); expect(await withOperationalEventScope(()=>submit(newCapture))).toEqual(failed); expect(send).toHaveBeenCalledTimes(1);
});
