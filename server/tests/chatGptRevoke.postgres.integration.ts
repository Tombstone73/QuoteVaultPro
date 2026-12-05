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

const root = '/api/ai/connections/chatgpt', operation = 'chatgpt.revoke_connection';
const org = randomUUID(), user = randomUUID(), actor = { organizationId: org, userId: user, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants] };
const origin = 'https://test.invalid', resource = origin + '/mcp';
const config = { clientId: 'fixture', apiBaseUrl: origin, resource, webOrigin: origin };
let grant: string;
const list = jest.fn(async () => ({data: [{consent_request_id: grant, context: { ph_org_id: org, integration: 'chatgpt_business_read' }, grant_scope: ['business:read'], grant_access_token_audience: [resource], consent_request: {client:{}}}]}));
const send = jest.fn(async () => {});
jest.unstable_mockModule('../services/mcp/oryDevConfig', () => ({ getOryDevConfig: () => config }));
jest.unstable_mockModule('../services/mcp/oryDevOAuth', () => ({ oryDevApi: () => ({ listOAuth2ConsentSessions: list, revokeOAuth2ConsentSessions: send }), trustedChatGptClient: () => true, validChatGptRequest: () => false, safeOryRedirect: () => null }));
const app = express(); app.use(express.json());
const pass: express.RequestHandler = (_r,_s,next) => next();
app.use((req,_res,next) => { Object.assign(req,{ sessionID:'fixture-session', isAuthenticated:()=>true, user:{id:user,accountType:'INTERNAL_USER'}, organizationId:org,orgRole:'admin' }); next(); });
const middleware = { isAuthenticated:pass,tenantContext:pass,requireOrgOwnerAdmin:pass };
registerAiFoundationRoutes(app,middleware); registerAssistantExecutionRoutes(app,middleware);
const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false, staffOperations:registry});
const oldSecret = process.env.SESSION_SECRET;
beforeAll(async () => {
  const { registerChatGptConnectionRoutes } = await import('../routes/chatGptConnection.routes');
  registerChatGptConnectionRoutes(app,pass);
  process.env.SESSION_SECRET = randomUUID();
  await db.insert(organizations).values({id:org,slug:org,name:'Revoke test'});
  await db.insert(users).values({id:user,email:`${user}@test.invalid`});
  await db.insert(userOrganizations).values({organizationId:org,userId:user,isDefault:true,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
});
beforeEach(async () => { grant=randomUUID(); send.mockClear(); list.mockClear(); await db.update(userOrganizations).set({isActive:true}).where(eq(userOrganizations.userId,user)); });
afterAll(async () => { if(oldSecret===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=oldSecret; await pool.end(); });
async function capture() {
  const status=await request(app).get(root+'/status').expect(200);
  const response=await request(app).post(root+'/revoke/input').set('origin',origin).set('x-chatgpt-revoke-csrf',status.body.data.csrfToken).send({}).expect(200);
  return response.body.data;
}
const submit=(input:unknown)=>db.transaction(tx=>registry.execute(operation,actor,input,tx)) as Promise<{submissionId:string}>;
const state=async(id:string)=>(await db.execute(sql`select state from chatgpt_revoke_submissions where id=${id}`)).rows[0]?.state;

test('canonical active membership permits native settings and revoked membership denies settings and connection reads', async()=>{
  await request(app).get('/api/ai/settings').expect(200);
  await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,user));
  await request(app).get(root+'/status').expect(403);
  await expect(registry.read('ai.settings',actor,{})).rejects.toThrow(/unavailable/);
  expect(list).not.toHaveBeenCalled();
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
