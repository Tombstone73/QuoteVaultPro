// HTTP integration contracts with a scripted decision provider, not autonomous model tests.
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { and, eq } from 'drizzle-orm';
import * as s from '@shared/schema';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { defineStaffRead, StaffOperationError } from '../operations';
import { z } from 'zod';
import { registerAssistantRoutes } from '../routes/assistant.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { registerAiReportsRoutes } from '../routes/aiReports.routes';
import { registerAiFoundationRoutes } from '../routes/aiFoundation.routes';
import { registerAccountsReceivableReportRoutes } from '../routes/accountsReceivableReport.routes';
import { registerProcurementRoutes } from '../routes/procurement.routes';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerSystemRoutes } from '../routes/system.routes';
import { registerProductionJobsRoutes } from '../routes/productionJobs.routes';
import { registerFulfillmentRoutes } from '../routes/fulfillment.routes';
import { registerSearchRoutes } from '../routes/search.routes';
import { registerTimelineRoutes } from '../routes/timeline.routes';
import { registerCustomerRoutes } from '../routes/customers.routes';
import { registerCustomerRelationsRoutes } from '../routes/customerRelations.routes';
import { registerCustomerStatementRoutes } from '../routes/customerStatements.routes';
import { registerJobsRoutes } from '../routes/jobs.routes';
import { registerCatalogSettingsRoutes } from '../routes/catalogSettings.routes';
import { registerCatalogMigrationLabRoutes } from '../routes/catalogMigrationLab.routes';
import { presentNativeReview } from '@shared/nativeReviewPresentation';
import { PublicWebResearchClient } from '../services/assistant/publicWebResearch';
import { AssistantService } from '../services/assistant/assistantService';
import { CleanAssistantOperatorDecisionProvider } from '../services/assistant/operatorDecisionProvider';
import type { ResolvedAiProvider } from '../services/ai/aiProviderResolver';
import type { AssistantOperatorDecisionProvider } from '../services/assistant/operatorRuntime';
import { originalFormula,originalVinylConfiguration,vinylChange } from './helpers/productPricingCandidateFixture';
import { DrizzleAssistantRepository } from '../storage/assistant.repo';
import { tenantContext } from '../tenantContext';

const org = randomUUID(), other = randomUUID(), actor = randomUUID(), secondActor = randomUUID();
const app = express();
app.use(express.json());
const auth: express.RequestHandler = (req, res, next) => {
  const session=req.header('x-test-session');
  if (session !== actor && session !== secondActor) { res.sendStatus(401); return; }
  Object.assign(req, { user: { id: session, accountType: 'INTERNAL_USER' } }); next();
};
const manager: express.RequestHandler = (req, res, next) => { if (req.orgRole === 'admin') next(); else res.sendStatus(403); };
const guards = { isAuthenticated: auth, tenantContext, isAdmin: manager, isAdminOrOwner: manager };
const signed = (tenant: string = org) => ({ 'x-test-session': actor, 'x-organization-id': tenant });
const context = { contextVersion: 'v1', route: '/', pageTitle: 'Workspace', capturedAt: new Date().toISOString(), unsavedChanges: false };
type Decide = AssistantOperatorDecisionProvider['decide'];
const dispatch = (operation: string, args: Record<string, unknown>) => ({ kind: 'call_tools' as const, calls: [{ toolName: 'application.dispatch', arguments: { operation, arguments: args } }] });
let decide: Decide;
const scriptedConfig: ResolvedAiProvider = {
  enabled: true, model: 'scripted', provider: 'openai', endpoint: null, apiKey: null,
  mode: 'bring_your_own', feature: 'assistant', source: 'settings', settings: null,
};
let operatorConfig = scriptedConfig;

beforeAll(async () => {
  await db.insert(s.organizations).values([org, other].map(id => ({ id, slug: id, name: 'Composer contract' })));
  await db.insert(s.users).values([actor,secondActor].map(id=>({ id, email: `${id}@example.invalid` })));
  await db.insert(s.userOrganizations).values([...([org, other].map(organizationId => ({ organizationId, userId: actor, role: 'admin' as const }))),{organizationId:org,userId:secondActor,role:'member' as const}]);
  await db.insert(s.organizationAiSettings).values([org, other].map(orgId => ({ orgId, isEnabled: true, assistantEnabled: true })));
  registerAiReportsRoutes(app, guards);
  registerAiFoundationRoutes(app, { ...guards, requireOrgOwnerAdmin: manager });
  registerAccountsReceivableReportRoutes(app, guards);
  registerProcurementRoutes(app, guards, async () => { throw Error('Unexpected email'); });
  registerSystemRoutes(app, guards);
  registerProductionJobsRoutes(app, { ...guards, assertInternalUser: req => req.user?.accountType === 'INTERNAL_USER' });
  await registerOrderRoutes(app, guards);
  const {registerArtworkAccessRoutes}=await import('../routes/artworkAccess.routes');
  registerArtworkAccessRoutes(app,{...guards,assertInternalUser:req=>req.user?.accountType==='INTERNAL_USER'});
  registerFulfillmentRoutes(app, {...guards, requireOrgOwnerAdmin:manager});
  registerSearchRoutes(app, guards);
  registerTimelineRoutes(app, {...guards,isOwner:(req:express.Request,res:express.Response,next:express.NextFunction)=>req.orgRole==='owner'?next():res.sendStatus(403)});
  registerCustomerRoutes(app, guards);
  registerCustomerStatementRoutes(app, guards);
  registerCustomerRelationsRoutes(app, guards);
  registerJobsRoutes(app, {...guards,requireOrgOwnerAdmin:manager,assertInternalUser:req=>req.user?.accountType==='INTERNAL_USER'});
  registerCatalogSettingsRoutes(app, {...guards,requireOrgOwnerAdmin:manager});
  const repository = new DrizzleAssistantRepository();
  const service = new AssistantService(repository, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
    () => ({ decide: input => decide(input) }), { resolveProvider: async () => operatorConfig }, staffOperationsFor(app));
  registerAssistantRoutes(app, guards, { service, repository });
  registerAssistantExecutionRoutes(app, guards);
});
afterAll(() => pool.end());

test('ordinary composer keeps a newly mounted native read after reload and retry', async () => {
  const operation='fixture.native_first_display';
  staffOperationsFor(app).register(defineStaffRead({id:operation,description:'Read current organization label',
    input:z.object({}).strict(),transports:[{method:'GET',path:'/api/fixture/native-first-display'}],
    available:()=>true,authorize:()=>{},
    read:async a=>({name:(await db.select({name:s.organizations.name}).from(s.organizations).where(eq(s.organizations.id,a.organizationId)))[0]?.name})}));
  decide=async({observations})=>observations.length
    ? {kind:'complete',response:'The current organization is Composer contract.'}
    : {kind:'call_tools',calls:[
      {toolName:'application.dispatch',arguments:{operation,arguments:{unexpected:true}}},
      {toolName:'application.dispatch',arguments:{operation,arguments:{}}},
    ]};
  const url=await conversation(),clientRequestId=randomUUID();
  const first=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'What organization is this?',clientRequestId}).expect(201);
  expect(first.body.data.message.content).toContain('Composer contract');
  expect(first.body.data.message.historyWithheld).toBeUndefined();
  const refreshed=await request(app).get(url).set(signed()).expect(200);
  expect(refreshed.body.data.messages.at(-1).content).toBe(first.body.data.message.content);
  const retry=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'What organization is this?',clientRequestId}).expect(201);
  expect(retry.body.data.message.content).toBe(first.body.data.message.content);
  await request(app).get(url).set(signed(other)).expect(404);
  await request(app).get(url).set({'x-test-session':secondActor,'x-organization-id':org}).expect(404);
});

test('ordinary New Chat sends screenshot pixels on demand and reopens the same original on follow-up', async () => {
  const files = [
    ['Panel A', '48 x 28'], ['Panel B', '28 x 48'], ['Panel C', '12 x 24'], ['Panel D', '24 x 12'],
    ['Panel E', '32 x 17'], ['Panel F', '17 x 32'], ['Panel G', '36 x 20'], ['Panel H', '20 x 36'],
    ['Panel I', '45 x 9'], ['Panel J', '10.5 x 8'], ['Panel K', '8 x 10.5'],
  ].map(([name, size]) => `${name} ${size}.TIF`);
  const olderFile = 'Old proof.pdf';
  const svgRows = [...files, olderFile].map((name, i) =>
    `<text x="28" y="${85 + i * 31}" font-size="19">${name}</text><text x="438" y="${85 + i * 31}" font-size="17">${i < files.length ? '12/11/2026' : '12/02/2026'}</text>`).join('');
  const bytes = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="630" height="465">
    <rect width="100%" height="100%" fill="white"/><g font-family="sans-serif" fill="#141414">
    <text x="28" y="44" font-size="20">Name</text><text x="438" y="44" font-size="20">Date modified</text>
    ${svgRows}</g></svg>`)).png().toBuffer();
  const imageDataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
  const answers = [
    `11 TIF rows, in order:\n${files.join('\n')}\nOlder PDF: ${olderFile}. Units, quantities, and order inclusion are unspecified.`,
    'Panel A is 48 x 28 and Panel B is 28 x 48. The screenshot does not specify units.',
    'I found image.png, but the configured assistant model cannot read its pixels. Managed AI can enable this with PRINTERSHERO_MANAGED_AI_MODEL set to deepseek-flash on the official DeepSeek endpoint.',
    'The original filename is Layout artwork.pdf.',
  ];
  const initialGoals = [
    'Can you read the filenames and dimensions on the attached screenshot?',
    'On that same screenshot, what were the first two dimensions in order?',
    'Can you read the screenshot I had attached?',
    'What is the filename of the original artwork attachment?',
  ];
  const root = await mkdtemp(path.join(tmpdir(), 'ph-screenshot-chat-'));
  const originalRoot = process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT = root;
  let attachmentId: string, originalId: string;
  let turnIndex = 0, requestIndex = 0;
  const wire = jest.spyOn(globalThis, 'fetch').mockImplementation(async (endpoint, init) => {
    expect(String(endpoint)).toBe('https://api.deepseek.com/responses');
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe(operatorConfig.model);
    const content = body.input.flatMap((item: { content?: unknown }) => Array.isArray(item.content) ? item.content : []);
    const images = content.filter((part: { type: string }) => part.type === 'input_image');
    const callId = `read-attachment-${turnIndex}`;
    if (requestIndex++ === 0) {
      expect(images).toEqual([]);
      const current = JSON.parse(body.input.at(-1).content);
      expect(current.goal).toBe(initialGoals[turnIndex]);
      const metadataOnly = turnIndex === 3;
      const selected = metadataOnly ? originalId : attachmentId;
      expect(current.activeAttachmentIds).toEqual([selected]);
      expect(current.nativeOperations).toEqual(expect.arrayContaining([expect.objectContaining({id: 'attachments.inspect'})]));
      const fn = body.tools.find((tool: { description?: string }) => tool.description?.startsWith('application.dispatch:'));
      return Response.json({ status: 'completed', output: [{ type: 'function_call', call_id: callId, name: fn.name,
        arguments: JSON.stringify({ operation: 'attachments.inspect', arguments: { attachmentId: selected, ...(metadataOnly && {metadataOnly: true}) } }) }] });
    }
    expect(requestIndex).toBe(2);
    const output = body.input.find((item: { call_id?: string; type: string }) => item.type === 'function_call_output' && item.call_id === callId);
    const evidence = JSON.parse(output.output).data;
    if (turnIndex < 2) {
      expect(evidence).toMatchObject({ fileName: 'image.png', inspection: 'visual_input' });
      expect(images).toEqual([{ type: 'input_image', image_url: imageDataUrl, detail: 'high' }]);
    } else if (turnIndex === 2) {
      expect(evidence).toMatchObject({ fileName: 'image.png', inspection: 'vision_unavailable', visualInspectionPerformed: false,
        notice: expect.stringContaining('no validated image input') });
      expect(JSON.stringify(body.input)).toContain('PRINTERSHERO_MANAGED_AI_MODEL');
      expect(images).toEqual([]);
    } else {
      expect(evidence).toMatchObject({ fileName: 'Layout artwork.pdf', mimeType: 'application/pdf', inspection: 'metadata_only' });
      expect(evidence).not.toHaveProperty('text');
      expect(images).toEqual([]);
    }
    expect(output.output).not.toContain('data:image');
    return Response.json({ status: 'completed', output: [{ type: 'output_text', text: answers[turnIndex] }] });
  });
  try {
    const [local] = await db.insert(s.storageProviderConfigs).values({
      organizationId: org, providerType: 'local_filesystem', role: 'canonical',
      displayName: 'Screenshot fixture', status: 'validated', configJson: {},
    }).returning();
    await db.insert(s.organizationStorageProfiles).values({ organizationId: org, mode: 'titan_managed', status: 'active', primaryProviderConfigId: local.id, intakeProviderConfigId: local.id })
      .onConflictDoUpdate({ target: s.organizationStorageProfiles.organizationId, set: { primaryProviderConfigId: local.id, intakeProviderConfigId: local.id } });

    operatorConfig = { ...scriptedConfig, mode: 'printershero_managed', source: 'printershero_managed_env',
      provider: 'openai_compatible', endpoint: 'https://api.deepseek.com', apiKey: 'fixture', model: 'deepseek-v4-flash' };
    const newDecision = () => new CleanAssistantOperatorDecisionProvider(org, undefined, { resolveProvider: async () => operatorConfig });
    let decision = newDecision();
    decide = input => decision.decide(input);
    const url = await conversation();
    const upload = await request(app).post(url + '/attachments').set(signed()).attach('file', bytes, { filename: 'image.png', contentType: 'image/png' }).expect(201);
    attachmentId = upload.body.data.id;
    const send = async (index: number, attachmentIds: string[] = [], target = url) => {
      turnIndex = index;
      requestIndex = 0;
      decision = newDecision();
      const turn = await request(app).post(target + '/turns').set(signed())
        .send({context, message: initialGoals[index], attachmentIds, clientRequestId: randomUUID()}).expect(201);
      expect(requestIndex).toBe(2);
      expect(turn.body.data.message.content).toBe(answers[index]);
      expect(turn.body.data.message.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({kind: 'action_proposal'})]));
      expect(JSON.stringify(turn.body)).not.toContain(imageDataUrl);
      const reopened = await request(app).get(target).set(signed()).expect(200);
      expect(reopened.body.data.messages.at(-1).content).toBe(answers[index]);
      expect(JSON.stringify(reopened.body)).not.toContain(imageDataUrl);
    };
    await send(0, [attachmentId]);
    await send(1);
    await request(app).get(url + '/attachments/' + attachmentId).set(signed(other)).expect(404);
    await request(app).get(url + '/attachments/' + attachmentId).set({ 'x-test-session': secondActor, 'x-organization-id': org }).expect(404);

    const visionConfig = operatorConfig;
    operatorConfig = { ...visionConfig, model: 'deepseek-v4-pro' };
    await send(2);
    operatorConfig = visionConfig;

    const artwork = await PDFDocument.create();
    artwork.addPage().drawText('Original artwork fixture');
    const artUrl = await conversation();
    const original = await request(app).post(artUrl + '/attachments').set(signed())
      .attach('file', Buffer.from(await artwork.save()), { filename: 'Layout artwork.pdf', contentType: 'application/pdf' }).expect(201);
    originalId = original.body.data.id;
    await send(3, [originalId], artUrl);
  } finally {
    wire.mockRestore();
    operatorConfig = scriptedConfig;
    if (originalRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = originalRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test('initial native catalog supports direct dispatch and optional discovery and inspection', async () => {
  const registry=staffOperationsFor(app), operation='fixture.catalog_live_registration', hidden='fixture.catalog_hidden';
  registry.register(defineStaffRead({id:operation,description:'Read a native fixture label',input:z.object({label:z.string()}).strict(),
    transports:[{method:'GET',path:'/api/fixture/catalog-live-registration'}],available:()=>true,authorize:()=>{},read:async(_actor,input)=>({label:input.label})}));
  registry.register(defineStaffRead({id:hidden,description:'Hidden native fixture',input:z.object({}).strict(),
    transports:[{method:'GET',path:'/api/fixture/catalog-hidden'}],available:()=>false,authorize:()=>{},read:async()=>({hidden:true})}));
  decide=async input=>{
    if(input.step===1) {
      expect(input.operationCatalog).toContainEqual(expect.objectContaining({id:operation,kind:'read',input:'label:string'}));
      expect(input.operationCatalog?.map(op=>op.id)).not.toContain(hidden);
      return dispatch(operation,{label:'Direct native result'});
    }
    if(input.step===2) {
      expect(input.observations.at(-1)?.result?.data).toEqual({label:'Direct native result'});
      return {kind:'call_tools',calls:[{toolName:'application.discover',arguments:{query:operation}}]};
    }
    if(input.step===3) {
      const result = input.observations.at(-1)?.result?.data as { operations: Record<string, unknown>[] };
      expect(result).toMatchObject({operations:[{name:operation,input:'label:string'}]});
      expect(result.operations[0]).not.toHaveProperty('inputSchema');
      return {kind:'call_tools',calls:[{toolName:'application.inspect',arguments:{operation}}]};
    }
    expect(input.observations.at(-1)?.result?.data).toMatchObject({name:operation,inputSchema:{required:['label']}});
    return {kind:'complete',response:'Direct native result.'};
  };
  const url=await conversation();
  expect((await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Read fixture',clientRequestId:randomUUID()}).expect(201)).body.data.message.content).toBe('Direct native result.');
  const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,actor));
  const sizes:Record<string,number>={};
  try {
    for(const role of ['owner','member'] as const) {
      await db.update(s.userOrganizations).set({role}).where(membership);
      decide=async input=>{ sizes[role]=input.operationCatalog?.length??0; return {kind:'complete',response:'Catalog counted.'}; };
      const scoped=await conversation();
      await request(app).post(`${scoped}/turns`).set(signed()).send({context,message:'Count available operations',clientRequestId:randomUUID()}).expect(201);
    }
  } finally { await db.update(s.userOrganizations).set({role:'admin'}).where(membership); }
  expect(sizes.owner).toBeGreaterThan(sizes.member);
  expect(sizes.member).toBeGreaterThan(0);
  console.info('[CATALOG_SIZE]',sizes);
});

test('ordinary composer gets no denied finance data and explains the limitation', async () => {
  const denied='fixture.denied_receivables', allowed='fixture.allowed_customer';
  staffOperationsFor(app).register(defineStaffRead({id:denied,description:'Restricted balance',input:z.object({}).strict(),
    transports:[{method:'GET',path:'/api/fixture/denied-receivables'}],available:()=>true,
    authorize:()=>{throw new StaffOperationError(403,'Finance access denied');},read:async()=>({pastDueCents:10000})}));
  staffOperationsFor(app).register(defineStaffRead({id:allowed,description:'Customer label',input:z.object({}).strict(),
    transports:[{method:'GET',path:'/api/fixture/allowed-customer'}],available:()=>true,authorize:()=>{},read:async()=>({name:'Allowed customer'})}));
  decide=async({observations})=>observations.length
    ? (expect(observations[0]).toMatchObject({status:'permission_denied'}),
      expect(JSON.stringify(observations)).not.toContain('pastDueCents'),
      {kind:'complete',response:'I can identify Allowed customer, but I cannot access their receivables.'})
    : {kind:'call_tools',calls:[
      {toolName:'application.dispatch',arguments:{operation:denied,arguments:{}}},
      {toolName:'application.dispatch',arguments:{operation:allowed,arguments:{}}},
    ]};
  const url=await conversation();
  const first=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Are they current?',clientRequestId:randomUUID()}).expect(201);
  expect(first.body.data.message.content).toContain('cannot access their receivables');
  expect(first.body.data.message.content).not.toContain('$100');
});

test('ordinary composer keeps an Active customer and overdue statement answer as owned history', async () => {
  const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Brainstorm Print fixture',status:'active'}).returning();
  await db.insert(s.invoices).values({organizationId:org,customerId:customer.id,invoiceNumber:88001,
    displayNumber:'AR-BRAINSTORM-FIXTURE',createdByUserId:actor,accountingApprovedAt:new Date(),
    accountingApprovedVersion:1,invoiceVersion:1,status:'billed',total:'31.58',totalCents:3158,
    balanceDue:'31.58',dueDate:new Date('2020-02-01')});
  const native=(await request(app).get(`/api/customers/${customer.id}/current-statement`).set(signed()).expect(200)).body.data;
  expect(native.summary.amountDueCents).toBeGreaterThan(0);
  expect(native.openItems.some((item:{agingBucket:string})=>item.agingBucket!=='current')).toBe(true);
  const url=await conversation();
  decide=async({observations})=>observations.length
    ? (expect(observations[0].result?.data).toMatchObject({customers:[expect.objectContaining({id:customer.id,status:'active'})]}),
      {kind:'complete',response:'Brainstorm Print fixture account status is Active.'})
    : dispatch('customers.list',{view:'summary',search:'Brainstorm Print fixture'});
  const send=(message:string)=>request(app).post(`${url}/turns`).set(signed()).send({context,message,clientRequestId:randomUUID()}).expect(201);
  const first=await send("What's the account status for Brainstorm Print fixture?");
  expect(first.body.data.message.content).toContain('Active');
  let calls=0;
  decide=async({observations,conversationMessages})=>{
    expect(JSON.stringify(conversationMessages)).toContain('Brainstorm Print fixture account status is Active.');
    if (calls++===0) return dispatch('statements.current',{customerId:47});
    if (calls===2) {
      expect(observations[0]).toMatchObject({status:'rejected'});
      expect(observations[0].result).toBeUndefined();
      return dispatch('statements.current',{customerId:customer.id});
    }
    expect(observations.at(-1)?.result?.data).toMatchObject({summary:native.summary});
    return {kind:'complete',response:`They have $${(native.summary.amountDueCents/100).toFixed(2)} outstanding, including past-due invoices. The Active customer status does not mean current on payments.`};
  };
  const second=await send('Are they current on what they owe?');
  const answer=second.body.data.message.content;
  expect(answer).toContain('past-due');
  expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe(answer);
  await db.update(s.invoices).set({balanceDue:'0.00'}).where(eq(s.invoices.customerId,customer.id));
  await db.update(s.customers).set({organizationId:other}).where(eq(s.customers.id,customer.id));
  expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe(answer);
  await request(app).get(url).set(signed(other)).expect(404);
  decide=async({observations,conversationMessages})=>{
    expect(JSON.stringify(conversationMessages)).toContain(answer);
    return observations.length?{kind:'complete',response:'I cannot access a current statement for that customer now.'}:dispatch('statements.current',{customerId:customer.id});
  };
  expect((await send("What are today's figures?")).body.data.message.content).toContain('cannot access');
});

test('Orders list gives ordinary chat the same status pill and production summary as native HTTP', async () => {
  const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Status contract buyer'}).returning();
  const orderNumber=String(70000+Math.floor(Math.random()*10000));
  const [order]=await db.insert(s.orders).values({organizationId:org,customerId:customer.id,createdByUserId:actor,orderNumber,statusPillValue:'New'}).returning();
  const args={search:orderNumber,page:1,pageSize:25};
  const native=await request(app).get('/api/orders').set(signed()).query(args).expect(200);
  const row=native.body.items.find((item:any)=>item.id===order.id);
  expect(row).toMatchObject({statusPillValue:'New',productionSummary:{status:expect.any(String),stationLabel:expect.any(String)}});
  decide=async({observations})=>observations.length
    ? (expect(observations.at(-1)?.result?.data).toMatchObject({items:[expect.objectContaining({id:order.id,
        statusPillValue:row.statusPillValue,productionSummary:row.productionSummary})]}),
      {kind:'complete',response:`Order ${orderNumber} is ${row.statusPillValue}; production is ${row.productionSummary.status} / ${row.productionSummary.stationLabel}.`})
    : dispatch('orders.list',args);
  const url=await conversation();
  const first=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Give the current order and production status.',clientRequestId:randomUUID()}).expect(201);
  expect(first.body.data.message.content).toContain(`${row.productionSummary.status} / ${row.productionSummary.stationLabel}`);
});

test('ordinary chat preserves a job stage answer across edits and deletion',async()=>{
  const prior=process.env.SESSION_SECRET;
  process.env.SESSION_SECRET='disposable-composer-job-stage-history';
  try {
    const [stage]=await db.insert(s.jobStatuses).values({organizationId:org,key:randomUUID(),label:'Fixture stage before',position:4}).returning();
    const url=await conversation();
    const send=(message:string)=>request(app).post(`${url}/turns`).set(signed()).send({context,message,clientRequestId:randomUUID()}).expect(201);
    const reload=()=>request(app).get(url).set(signed()).expect(200);
    decide=async({observations})=>observations.length?{kind:'complete',response:'The stage is Fixture stage before.'}:dispatch('jobs.statuses.list',{});
    expect((await send('Which job stage is in the fixture?')).body.data.message.content).toBe('The stage is Fixture stage before.');
    expect((await reload()).text).toContain('The stage is Fixture stage before.');
    await db.update(s.jobStatuses).set({label:'Fixture stage after'}).where(eq(s.jobStatuses.id,stage.id));
    expect((await reload()).text).toContain('The stage is Fixture stage before.');
    decide=async({observations,conversationMessages})=>{
      expect(JSON.stringify(conversationMessages)).toContain('The stage is Fixture stage before.');
      return observations.length?{kind:'complete',response:'The current stage is Fixture stage after.'}:dispatch('jobs.statuses.list',{});
    };
    expect((await send('What is its current label?')).body.data.message.content).toBe('The current stage is Fixture stage after.');
    await db.delete(s.jobStatuses).where(eq(s.jobStatuses.id,stage.id));
    const denied=await reload();
    expect(denied.text).toMatch(/Fixture stage before|Fixture stage after/);
    decide=async input=>{
      expect(JSON.stringify(input.conversationMessages)).toMatch(/Fixture stage before|Fixture stage after/);
      return input.observations.length?{kind:'complete',response:'Independent settings read succeeded.'}:dispatch('ai.settings',{});
    };
    expect((await send('Check the AI settings independently')).body.data.message.content).toBe('Independent settings read succeeded.');
    expect((await reload()).text).toContain('Independent settings read succeeded.');
  } finally {if(prior===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=prior;}
});

test('Orders chat can reopen global search and full detail, and a status follow-up can independently reopen an empty owner audit read', async()=>{
  const secret=process.env.SESSION_SECRET;
  process.env.SESSION_SECRET='disposable-global-search-receipt';
  const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,actor));
  try {
    await db.update(s.userOrganizations).set({role:'owner'}).where(membership);
    const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Fixture Print 1758',status:'active'}).returning();
    const url=await conversation();
    const send=(message:string)=>request(app).post(`${url}/turns`).set(signed()).send({context:{...context,route:'/orders',pageTitle:'Orders'},message,clientRequestId:randomUUID()}).expect(201);
    const reload=()=>request(app).get(url).set(signed()).expect(200);
    const answer='Fixture Print 1758 is active.';
    decide=async({observations,pageContext})=>{
      expect(pageContext?.route).toBe('/orders');
      if(!observations.length) return dispatch('search.global',{query:customer.companyName});
      if(observations.length===1){
        expect(observations[0].result?.data).toMatchObject({customers:[{id:customer.id,title:customer.companyName}]});
        return dispatch('customers.detail',{customerId:customer.id});
      }
      expect(observations[1].result?.data).toMatchObject({companyName:customer.companyName,status:'active',creditTransactions:[]});
      return {kind:'complete',response:answer};
    };
    expect((await send('Check the customer on file')).body.data.message.content).toBe(answer);
    expect((await reload()).body.data.messages.at(-1).content).toBe(answer);
    // Simulate a real loss of access to the historical tenant result.
    await db.update(s.customers).set({organizationId:other}).where(eq(s.customers.id,customer.id));
    const denied=await reload();
    expect(denied.text).toContain(customer.companyName);
    expect(denied.text).toContain('Check the customer on file');
    const followUp='The earlier answer remains in this conversation. The audit search returned no entries.';
    decide=async input=>{
      expect(input.priorReplyUnavailable).toBe(false);
      expect(JSON.stringify(input.conversationMessages)).toMatch(/Fixture Print 1758|Check the customer on file/);
      if(!input.observations.length) return dispatch('timeline.audit_logs',{actionType:'no-fixture-event'});
      expect(input.observations[0]).toMatchObject({status:'succeeded',result:{data:[]}});
      return {kind:'complete',response:followUp};
    };
    expect((await send('Explain why an earlier reply is missing')).body.data.message.content).toBe(followUp);
    expect((await reload()).body.data.messages.at(-1).content).toBe(followUp);
    await db.update(s.userOrganizations).set({role:'admin'}).where(membership);
    expect((await reload()).text).toContain(followUp);
  } finally {
    await db.update(s.userOrganizations).set({role:'admin'}).where(membership);
    if(secret===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=secret;
  }
});

test('customer and linked history is projected per turn before display or model continuation', async () => {
  const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Original customer label'}).returning();
  const [contact]=await db.insert(s.customerContacts).values({organizationId:org,firstName:'Linked secret',lastName:'Fixture'}).returning();
  const [link]=await db.insert(s.customerContactLinks).values({organizationId:org,customerId:customer.id,contactId:contact.id}).returning();
  const url=await conversation();
  const reload=()=>request(app).get(url).set(signed()).expect(200);
  const send=(message:string,clientRequestId=randomUUID())=>request(app).post(`${url}/turns`).set(signed()).send({context,message,clientRequestId}).expect(201);
  decide=async({observations})=>observations.length?{kind:'complete',response:'Tenant product types checked.'}:dispatch('catalog.product_types',{});
  expect((await send('Read the tenant product types')).body.data.message.content).toBe('Tenant product types checked.');
  decide=async({observations})=>observations.length?{kind:'complete',response:(observations[0].result?.data as {customers:{companyName:string}[]}).customers[0].companyName}
    :dispatch('customers.list',{view:'summary'});
  expect((await send('Read the customer name')).body.data.message.structuredCards[0].sourceLinks[0].href).toContain(customer.id);
  await db.update(s.customers).set({companyName:'Updated customer label'}).where(eq(s.customers.id,customer.id));
  expect((await reload()).text).toContain('Original customer label');
  const ordersContext={...context,route:'/orders',pageTitle:'Orders'};
  decide=async({observations,pageContext})=>{
    expect(pageContext).toMatchObject({route:'/orders',pageTitle:'Orders'});
    return observations.length?{kind:'complete',response:`Linked source: ${(observations[0].result?.data as {customers:{companyName:string}[]}).customers[0].companyName}, status active.`}
      :dispatch('customers.list',{view:'summary',search:contact.firstName});
  };
  const retryId=randomUUID();
  const search=()=>request(app).post(`${url}/turns`).set(signed()).send({context:ordersContext,message:'Read the linked contact',clientRequestId:retryId}).expect(201);
  expect((await search()).body.data.message.content).toContain('Linked source: Updated customer label');
  expect((await reload()).text).toContain('Linked source: Updated customer label');
  decide=async({conversationMessages,priorReplyUnavailable})=>{
    expect(JSON.stringify(conversationMessages)).toContain('Linked source: Updated customer label');
    expect(priorReplyUnavailable).toBe(false);
    return {kind:'complete',response:'Derived from Linked secret'};
  };
  await send('Summarize that linked contact');
  await db.update(s.customerContactLinks).set({status:'removed'}).where(eq(s.customerContactLinks.id,link.id));
  const redacted=await reload();
  expect(redacted.text).toContain('Linked secret');
  expect(redacted.text).toContain('Linked source: Updated customer label');
  expect(redacted.text).toContain('Read the linked contact');
  expect(redacted.body.data.messages.filter((m:{role:string})=>m.role==='assistant').slice(-2)).toHaveLength(2);
  expect(redacted.text).toContain('Original customer label');
  expect(redacted.text).toContain('Tenant product types checked.');
  expect((await search()).text).toContain('Linked source: Updated customer label');
  decide=async input=>{
    const payload=JSON.stringify(input);
    expect(payload).toMatch(/Linked secret|Read the linked contact|Summarize that linked contact/);
    expect(payload).toContain('Original customer label');
    expect(input.priorReplyUnavailable).toBe(false);
    return {kind:'complete',response:'Continued with the saved conversation record.'};
  };
  await send('Continue independently');
  expect((await reload()).text).toContain('Continued with the saved conversation record.');
});

test('customer profile and deleted-note completions reload without a pre-write snapshot; pending GO stays stale-safe',async()=>{
  const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Pre-edit private profile'}).returning();
  const url=await conversation();
  decide=async()=>dispatch('customers.edit_profile',{customerId:customer.id,patch:{companyName:'Approved new profile'}});
  const profile=await reviewed(url,'Edit the customer profile','customers.edit_profile');
  profile.assertReload();
  await profile.confirm().set(signed()).expect(200);
  const history=()=>request(app).get(url).set(signed()).expect(200);
  expect((await history()).text).toContain('Pre-edit private profile');
  const [note]=await db.insert(s.customerNotes).values({customerId:customer.id,userId:actor,note:'Private deleted note fixture'}).returning();
  decide=async()=>dispatch('customers.delete_note',{noteId:note.id});
  const removal=await reviewed(url,'Delete the selected note','customers.delete_note');
  await removal.confirm().set(signed()).expect(200);
  const reloaded=await history();
  expect(reloaded.text).toContain('Private deleted note fixture');
  const receipt=await request(app).get(`/api/assistant/plans/${removal.planId}`).set(signed()).expect(200);
  expect(receipt.text).not.toContain('Private deleted note fixture');
  expect(await db.select().from(s.customerNotes).where(eq(s.customerNotes.id,note.id))).toEqual([]);
  decide=async()=>dispatch('customers.edit_profile',{customerId:customer.id,patch:{companyName:'Never applied profile'}});
  const stale=await reviewed(url,'Prepare another profile edit','customers.edit_profile');
  await db.update(s.customers).set({companyName:'Changed outside chat'}).where(eq(s.customers.id,customer.id));
  expect((await stale.confirm().set(signed())).status).toBe(409);
  expect((await db.select().from(s.customers).where(eq(s.customers.id,customer.id)))[0].companyName).toBe('Changed outside chat');
});

async function conversation() {
  const response = await request(app).post('/api/assistant/conversations').set(signed()).send({}).expect(201);
  return `/api/assistant/conversations/${response.body.data.id}`;
}

async function reviewed(url: string, message: string, operation: string, attachmentIds: string[] = [], secrets: string[] = [], turnContext = context) {
  const turn = await request(app).post(`${url}/turns`).set(signed()).send({ context: turnContext, message, attachmentIds, clientRequestId: randomUUID() }).expect(201);
  const card = turn.body.data.message.structuredCards.find((c: {kind: string}) => c.kind === 'action_proposal');
  expect({proposal:card?.proposal, content:turn.body.data.message.content}).toMatchObject({proposal:{ operation, turnId: turn.body.data.turnId }});
  // Capture refresh before GO; check it separately from the immediate-confirm path.
  const reload = await request(app).get(url).set(signed());
  const assertReload = () => {
    expect({ status: reload.status, error: reload.body.error?.code }).toEqual({ status: 200, error: undefined });
    expect(reload.body.data.messages.at(-1).structuredCards).toContainEqual(card);
  };
  await request(app).get(url).set(signed(other)).expect(404);
  const prepare = () => request(app).post(`${url}/plans`).send({ context: turnContext, turnId: card.proposal.turnId });
  await prepare().expect(401);
  const prepared = await prepare().set(signed()).expect(201);
  for (const response of [turn, reload, prepared]) for (const secret of secrets) expect(response.text).not.toContain(secret);
  const { plan, confirmationToken } = prepared.body.data;
  const confirm = () => request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({ context: turnContext, expectedPlanVersion: plan.planVersion, confirmationToken })
    .expect(response => { for (const secret of secrets) expect(response.text).not.toContain(secret); });
  await confirm().expect(401);
  await confirm().set(signed(other)).expect(409);
  return { confirm, planId:plan.id, version:plan.planVersion, preparedReview:plan.preview.nativeReview, snapshot: card.proposal.snapshot, assertReload };
}

test('ordinary chat discovers ranked order schemas and reopens a scoped answer for both value metrics', async () => {
  // This suite runs without a deployment's session secret.
  const priorSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = priorSecret || 'isolated-ranked-read-fixture';
  try {
  const [buyer] = await db.insert(s.customers).values({organizationId:org,companyName:'Ranking fixture'}).returning();
  const [product] = await db.insert(s.products).values({organizationId:org,name:'Ranking fixture',description:'Print'}).returning();
  const [pill] = await db.insert(s.orderStatusPills).values({organizationId:org,stateScope:'open',key:'in_production',name:'In Production'}).returning();
  const orders = await db.insert(s.orders).values(Array.from({length:52},(_,i)=>({
    organizationId:org,customerId:buyer.id,createdByUserId:actor,orderNumber:String(26000+i),jobNumber:26000+i,
    statusPillId:pill.id,statusPillValue:'In Production',total:i===0?'999.00':i===1?'888.00':'2.00',
    dueDate:new Date(i<50?'2030-01-01':'2030-01-02'),
  }))).returning();
  await db.insert(s.orderLineItems).values(orders.map((order,i)=>({orderId:order.id,productId:product.id,description:'Print',quantity:1,
    unitPrice:i>=50?'100.00':'2.00',totalPrice:i>=50?'100.00':'2.00'})));
  const ranking = {status:'in_production',customerId:buyer.id,sortBy:'value_desc',limit:2};
  const stored = {statusPillId:pill.id,customerId:buyer.id,view:'summary',sortBy:'total',sortDir:'desc',page:1,pageSize:2};
  const native = (await request(app).get('/api/dashboard/work-value').set(signed()).query(ranking).expect(200)).body.data;
  expect(native.filtered.count).toBe(52);
  expect(native.rows.map((r:{orderId:string})=>r.orderId)).toEqual(orders.slice(50).map(o=>o.id));
  const defaultPage = (await request(app).get('/api/dashboard/work-value').set(signed()).query({status:ranking.status,customerId:buyer.id}).expect(200)).body.data;
  expect(defaultPage.rows).toHaveLength(50);
  expect(defaultPage.rows.map((r:{orderId:string})=>r.orderId)).not.toContain(orders[50].id);
  const toolCall = (toolName:string,args:Record<string,unknown>) => ({kind:'call_tools' as const,calls:[{toolName,arguments:args}]});
  decide = async ({observations})=>{
    switch(observations.length) {
      case 0: return toolCall('application.discover',{query:'work value',limit:5,includeSchemas:true});
      case 1:
        expect(observations[0].result?.data).toMatchObject({operations:expect.arrayContaining([expect.objectContaining({name:'reports.dashboard.work_value',inputSchema:expect.objectContaining({properties:expect.objectContaining({sortBy:expect.objectContaining({const:'value_desc'}),limit:expect.objectContaining({type:'integer'})})})})])});
        return dispatch('reports.dashboard.work_value',ranking);
      case 2:
        expect(observations[1].result?.data).toEqual(native);
        expect(observations[1].result?.provenance?.sourceLinks.map(l=>l.entityId)).toEqual(orders.slice(50).map(o=>o.id));
        return dispatch('orders.list',stored);
      case 3:
        expect((observations[2].result?.data as {items:{id:string;total:string}[]}).items.map(r=>[r.id,Number(r.total)])).toEqual([[orders[0].id,999],[orders[1].id,888]]);
        return dispatch('orders.lineItems',{orderId:orders[50].id});
      default:
        expect((observations[3].result?.data as {items:{totalPrice:string}[]}).items.map(r=>Number(r.totalPrice))).toEqual([100]);
        return {kind:'complete',response:'The top two by billable Work Value each have $100.00. Stored order totals rank differently.'};
    }
  };
  const url = await conversation();
  await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Compare the top orders by the two metrics.',clientRequestId:randomUUID()}).expect(201);
  const refreshed=await request(app).get(url).set(signed()).expect(200);
  expect(refreshed.body.data.messages.at(-1).content).toContain('each have $100.00');
  await request(app).get(url).set(signed(other)).expect(404);
  const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,actor));
  await db.update(s.userOrganizations).set({role:'member'}).where(membership);
  try {
    await request(app).get('/api/dashboard/work-value').set(signed()).query(ranking).expect(403);
    await expect(staffOperationsFor(app).readWithReceipt('reports.dashboard.work_value',{organizationId:org,userId:actor,organizationRole:'member',permissions:['assistant.internal_staff']},ranking)).rejects.toMatchObject({status:404});
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toContain('each have $100.00');
  } finally { await db.update(s.userOrganizations).set({role:'admin'}).where(membership); }
  await db.update(s.orderLineItems).set({totalPrice:'99.00'}).where(eq(s.orderLineItems.orderId,orders[50].id));
  expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toContain('each have $100.00');
  await db.update(s.orders).set({organizationId:other}).where(eq(s.orders.id,orders[50].id));
  expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toContain('each have $100.00');
  } finally {
    if (priorSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = priorSecret;
  }
});

test('saved answer survives the observed board-then-Work-Value tool sequence', async () => {
  const priorSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = priorSecret || 'isolated-production-read-fixture';
  try {
    const [buyer] = await db.insert(s.customers).values({organizationId:org,companyName:'Production read fixture'}).returning();
    const [product] = await db.insert(s.products).values({organizationId:org,name:'Production fixture',description:'Print'}).returning();
    const orders = await db.insert(s.orders).values([300,200,100].map((total,i)=>({organizationId:org,customerId:buyer.id,createdByUserId:actor,orderNumber:String(51000+i),jobNumber:51000+i,statusPillValue:'In Production',total:String(total)}))).returning();
    const lines = await db.insert(s.orderLineItems).values(orders.map((o,i)=>({orderId:o.id,productId:product.id,description:'Print',quantity:1,unitPrice:String(300-i*100),totalPrice:String(300-i*100),status:'in_production' as const}))).returning();
    const jobs = await db.insert(s.productionJobs).values(orders.map((o,i)=>({organizationId:org,orderId:o.id,lineItemId:lines[i].id,stationKey:'roll',stepKey:'print',status:'in_progress' as const}))).returning();
    const call=(toolName:string,args:Record<string,unknown>)=>({kind:'call_tools' as const,calls:[{toolName,arguments:args}]});
    const find=(query:string)=>({toolName:'application.discover',arguments:{query,limit:3}});
    const buying={status:'in_production',customerId:buyer.id,sortBy:'value_desc',limit:2};
    const output='Orders 51000 ($300.00) and 51001 ($200.00), by billable Work Value.';
    // Same tool order as the saved turn; arguments are synthetic, not a prescribed sequence.
    decide=async({observations})=>{
      switch(observations.length){
        case 0:return {kind:'call_tools',calls:[find('production'),find('work value'),find('orders')]};
        case 3:return call('application.inspect',{operation:'production.jobs.queue'});
        case 4:return dispatch('production.jobs.queue',{customerId:buyer.id,format:'summary'});
        case 5:
          expect(observations.at(-1)?.result?.data).toMatchObject({jobs:expect.arrayContaining(jobs.map(j=>expect.objectContaining({id:j.id})))});
          return dispatch('orders.status_pills.catalog',{stateScope:'open'});
        case 6:
          return {kind:'call_tools',calls:[find('work value'),find('finance')]};
        case 8:return call('application.inspect',{operation:'reports.dashboard.work_value'});
        case 9:return dispatch('reports.dashboard.work_value',buying);
        default:
          expect(observations.at(-1)?.result?.data).toMatchObject({rows:[{orderNumber:'51000',valueCents:30000},{orderNumber:'51001',valueCents:20000}]});
          return {kind:'complete',response:output};
      }
    };
    const url=await conversation();
    await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Compare production work values.',clientRequestId:randomUUID()}).expect(201);
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe(output);
    await request(app).get(url).set(signed(other)).expect(404);
    await db.update(s.productionJobs).set({status:'paused'}).where(eq(s.productionJobs.id,jobs[0].id));
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe(output);
    await db.update(s.productionJobs).set({organizationId:other}).where(eq(s.productionJobs.id,jobs[0].id));
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe(output);
  } finally {
    if (priorSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = priorSecret;
  }
});

test('ordinary chat delivers and reloads an answer derived from native relationship reads', async () => {
  const priorSecret=process.env.SESSION_SECRET;
  process.env.SESSION_SECRET='isolated-relationship-read-fixture';
  try {
    const [buyer]=await db.insert(s.customers).values({organizationId:org,companyName:'Relationship fixture'}).returning();
    const [product]=await db.insert(s.products).values({organizationId:org,name:'Relationship fixture',description:'Print'}).returning();
    const [order]=await db.insert(s.orders).values({organizationId:org,customerId:buyer.id,createdByUserId:actor,orderNumber:'52001',jobNumber:52001,total:'125.00'}).returning();
    const [line]=await db.insert(s.orderLineItems).values({orderId:order.id,productId:product.id,description:'Print',quantity:1,unitPrice:'125.00',totalPrice:'125.00'}).returning();
    const [job]=await db.insert(s.productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:'roll',stepKey:'print',status:'in_progress'}).returning();
    const output='Order 52001 has a linked production job and a stored total of $125.00.';
    decide=async({observations})=>{
      if(!observations.length) return dispatch('investigation.related',{resource:{type:'order',id:order.id},relationships:['has_production_job']});
      if(observations.length===1){
        expect(observations[0].result?.data).toMatchObject({edges:[{to:{id:job.id}}]});
        return dispatch('orders.list',{customerId:buyer.id,view:'summary',sortBy:'total',sortDir:'desc'});
      }
      expect(observations[1].result?.data).toMatchObject({items:[{orderNumber:'52001',total:'125.00'}]});
      return {kind:'complete',response:output};
    };
    const url=await conversation();
    const posted=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Check the linked production job and stored order total.',clientRequestId:randomUUID()}).expect(201);
    expect(posted.body.data.message.content).toBe(output);
    const detail=()=>request(app).get(url).set(signed());
    expect((await detail().expect(200)).body.data.messages.at(-1).content).toBe(output);
    await request(app).get(url).set(signed(other)).expect(404);
    await db.update(s.productionJobs).set({organizationId:other}).where(eq(s.productionJobs.id,job.id));
    const denied=await detail().expect(200);
    expect(denied.text).toContain(output);
  } finally {
    if(priorSecret===undefined)delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET=priorSecret;
  }
});

test('ordinary composer reports the native filtered A/R balance, not just the current page', async () => {
  const [customer] = await db.insert(s.customers).values({organizationId:org,companyName:'Report fixture'}).returning();
  await db.insert(s.invoices).values([1250,750].map((cents,i)=>({organizationId:org,customerId:customer.id,invoiceNumber:14001+i,displayNumber:`AR-TRIAL-${i}`,createdByUserId:actor,accountingApprovedAt:new Date(),accountingApprovedVersion:1,invoiceVersion:1,status:'billed' as const,total:(cents/100).toFixed(2),totalCents:cents,balanceDue:(cents/100).toFixed(2),dueDate:new Date('2020-02-01')})));
  const query={customerId:customer.id,overdue:'true',sortBy:'invoiceNumber',sortDir:'desc',page:1,pageSize:1};
  const native=(await request(app).get('/api/reports/accounts-receivable').query(query).set(signed()).expect(200)).body.data;
  expect(native).toMatchObject({totalCount:2,pageRows:[{invoiceNumber:'AR-TRIAL-1'}],summary:{totalOutstandingCents:2000}});
  decide=async({observations})=>{
    if(!observations.length) return dispatch('reports.accounts_receivable',query);
    const report=observations[0].result?.data as typeof native;
    expect(report.totalCount).toBe(native.totalCount);
    expect(report.pageRows.map((r:{invoiceNumber:string})=>r.invoiceNumber)).toEqual(native.pageRows.map((r:{invoiceNumber:string})=>r.invoiceNumber));
    return {kind:'complete',response:`${report.totalCount} overdue invoices; total $${(report.summary.totalOutstandingCents/100).toFixed(2)}.`};
  };
  const answer=await request(app).post(`${await conversation()}/turns`).set(signed()).send({context,message:'What is the overdue balance for this customer?',clientRequestId:randomUUID()}).expect(201);
  expect(answer.body.data.message.content).toBe('2 overdue invoices; total $20.00.');
});

test('completed report review stays in history while receipt access remains separately scoped', async () => {
  const title='Private pre-GO title', url=await conversation();
  const [report]=await db.insert(s.aiReports).values({organizationId:org,ownerUserId:actor,title,dataSnapshotAt:new Date(),definitionJson:{
    version:'v1',title,audience:'private',timezone:'UTC',dataSnapshotAt:new Date().toISOString(),filters:{},sources:[],
    sections:[{kind:'kpi_grid',title:'Orders',items:[{label:'Count',value:'3'}]}],
  }}).returning();
  decide=async()=>dispatch('reports.saved_update',{reportId:report.id,title:'After GO'});
  const review=await reviewed(url,'Rename the selected report','reports.saved_update');
  await review.confirm().set(signed()).expect(200);
  const receipt=()=>request(app).get(`/api/assistant/plans/${review.planId}`).set(signed());
  const history=()=>request(app).get(url).set(signed());
  const more=()=>request(app).post(`${url}/turns`).set(signed()).send({context,message:'Continue'});
  expect((await receipt().expect(200)).text).not.toContain(title);
  expect((await history().expect(200)).text).toContain(title);
  decide=async()=>({kind:'complete',response:'Finished.'});
  await more().expect(201);
  await db.delete(s.aiReports).where(eq(s.aiReports.id,report.id));
  await receipt().expect(200);
  expect((await history().expect(200)).text).toContain(title);
  expect((await more().expect(201)).body.data.message.content).toBe('Finished.');
});

test.each([true, false])('blocked v2 history is recovered read-only (stored review: %s)', async withReview => {
  const url = await conversation(), conversationId = url.split('/').at(-1)!;
  const title = `Original ${randomUUID()}`, secret = randomUUID(), unsafe = `Unverified private lookup: ${secret}`;
  const [report] = await db.insert(s.aiReports).values({ organizationId: org, ownerUserId: actor, title, dataSnapshotAt: new Date(), definitionJson: {
    version: 'v1', title, audience: 'private', timezone: 'UTC', dataSnapshotAt: new Date().toISOString(), filters: {}, sources: [],
    sections: [{ kind: 'kpi_grid', title: 'Orders', items: [{ label: 'Count', value: '3' }] }],
  } }).returning();
  const missing = randomUUID();
  decide = async ({ observations }) => {
    if (!observations.length) return dispatch('reports.saved_get', { reportId: missing });
    expect(observations[0]).toMatchObject({ toolName: 'reports.saved_get', status: 'rejected' });
    return withReview ? dispatch('reports.saved_update', { reportId: report.id, title: 'Proposed title' }) : { kind: 'complete', response: unsafe };
  };
  const originalRequest = { context, message: 'Check the report.', clientRequestId: randomUUID() };
  const turn = await request(app).post(`${url}/turns`).set(signed()).send(originalRequest).expect(201);
  const { message, turnId } = turn.body.data;
  if (withReview) expect(message.structuredCards).toEqual([expect.objectContaining({ kind: 'action_proposal', proposal: expect.objectContaining({ operation: 'reports.saved_update', turnId }) })]);
  else expect(message.content).toBe(unsafe);

  // Serialize the old representation even if new turns start recording more precise checks.
  const [row] = await db.select().from(s.aiMessages).where(eq(s.aiMessages.id, message.id));
  if (row.operatorEvidence?.version !== 3) throw Error('Expected new operator evidence');
  await db.update(s.aiMessages).set({ content: unsafe, operatorEvidence: { ...row.operatorEvidence, version: 2, nativeChecks: [{ kind: 'blocked' }] } }).where(eq(s.aiMessages.id, row.id));
  const storedMessages = () => db.select().from(s.aiMessages).where(eq(s.aiMessages.conversationId, conversationId)).orderBy(s.aiMessages.sequence);
  const originals = await storedMessages();
  expect(originals).toHaveLength(2);
  let first;
  for (let i = 0; i < 2; i++) {
    const history = await request(app).get(url).set(signed()).expect(200);
    for (const fragment of ['Unverified private lookup', secret]) expect(history.text).not.toContain(fragment);
    const messages = history.body.data.messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ id: originals[0].id, role: 'user', content: 'Check the report.' });
    expect(messages[1]).toMatchObject({ id: row.id, role: 'assistant', content: withReview
      ? message.content : 'The reply was saved, but its source access cannot be verified for display. You can ask again in this conversation.' });
    if (withReview) expect(message.content).not.toBe('Review the saved proposal below.');
    expect(messages[1].structuredCards).toEqual(withReview ? message.structuredCards : []);
    if (i === 0) first = messages; else expect(messages).toEqual(first);
  }
  let decisions = 0;
  decide = async input => {
    decisions++;
    expect(JSON.stringify(input)).not.toMatch(new RegExp(`${secret}|Check the report`));
    expect(input.priorReplyUnavailable).toBe(true);
    return {kind:'complete',response:'Fresh safe answer. An earlier reply is unavailable.'};
  };
  const replay = await request(app).post(`${url}/turns`).set(signed()).send(originalRequest).expect(201);
  expect(replay.body.data.turnId).toBe(turnId);
  expect(replay.body.data.message.structuredCards).toEqual(withReview ? message.structuredCards : []);
  expect(replay.text).not.toContain(secret);
  expect(decisions).toBe(0);
  const membership = and(eq(s.userOrganizations.organizationId, org), eq(s.userOrganizations.userId, actor));
  await db.update(s.userOrganizations).set({ isActive: false }).where(membership);
  try {
    const denied = await request(app).get(url).set(signed()).expect(403);
    for (const secret of [unsafe, title]) expect(denied.text).not.toContain(secret);
  } finally { await db.update(s.userOrganizations).set({ isActive: true }).where(membership); }
  expect(await storedMessages()).toEqual(originals);
  expect(await db.select().from(s.aiTurns).where(eq(s.aiTurns.conversationId, conversationId))).toHaveLength(1);
  expect(await db.select().from(s.aiExecutionPlans).where(eq(s.aiExecutionPlans.conversationId, conversationId))).toEqual([]);
  expect(await db.select().from(s.aiCompositeExecutionPlans).where(eq(s.aiCompositeExecutionPlans.conversationId, conversationId))).toEqual([]);
  expect(await db.select().from(s.aiReports).where(eq(s.aiReports.id, report.id))).toEqual([report]);
  await request(app).post(`${url}/turns`).set(signed()).send({ context, message:'Ask a new question.', clientRequestId:randomUUID() }).expect(201);
  expect(decisions).toBe(1);
  expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toBe('Fresh safe answer. An earlier reply is unavailable.');
  // Other cases in this suite enumerate every saved report in the fixture org.
  await db.delete(s.aiReports).where(eq(s.aiReports.id, report.id));
});

test.each(['ai.capabilities', 'ai.settings'])('scoped AI read receipt restores %s history', async operation => {
  const url = await conversation(), answer = `Verified response for ${operation}`;
  decide = async ({ observations }) => {
    if (!observations.length) return dispatch(operation, {});
    expect(observations[0]).toMatchObject({ toolName: operation, status: 'succeeded' });
    return { kind: 'complete', response: answer };
  };
  const turn = await request(app).post(`${url}/turns`).set(signed()).send({ context, message: 'Check current AI configuration.', clientRequestId: randomUUID() }).expect(201);
  const [row] = await db.select().from(s.aiMessages).where(eq(s.aiMessages.id, turn.body.data.message.id));
  expect(row.operatorEvidence).toMatchObject({ version: 3 });
  const history = await request(app).get(url).set(signed()).expect(200);
  expect(history.body.data.messages.at(-1)).toMatchObject({ id: row.id, content: answer });
});

test('composer contract: resolve and rename the owned saved report only after GO', async () => {
  const title = 'Weekly production', renamed = 'Weekly shop production';
  const [mine, foreign] = await db.insert(s.aiReports).values([org, other].map(organizationId => ({ organizationId, ownerUserId: actor, title, dataSnapshotAt: new Date(), definitionJson: {
    version: 'v1', title, audience: 'private', timezone: 'UTC', dataSnapshotAt: new Date().toISOString(), filters: {}, sources: [], sections: [{ kind: 'kpi_grid', title: 'Orders', items: [{ label: 'Count', value: '3' }] }],
  } }))).returning();
  decide = async ({ observations }) => {
    if (!observations.length) return dispatch('reports.saved_list', {});
    const rows = observations[0].result?.data as unknown as { id: string; title: string }[];
    expect(rows.map(r => r.id)).toEqual([mine.id]);
    return dispatch('reports.saved_update', { reportId: rows.find(r => r.title === title)!.id, title: renamed });
  };
  const review = await reviewed(await conversation(), `Rename ${title} to ${renamed}.`, 'reports.saved_update', [], [foreign.id]);
  expect(review.snapshot.input).toEqual({ reportId: mine.id, title: renamed });
  const read = (id: string) => db.select().from(s.aiReports).where(eq(s.aiReports.id, id));
  expect(await read(mine.id)).toEqual([mine]);
  await review.confirm().set(signed()).expect(200);
  expect((await read(mine.id))[0].title).toBe(renamed);
  expect(await read(foreign.id)).toEqual([foreign]);
  review.assertReload();
});

test('composer contract: persisted quote reference stays link-only across reload, GO and receipt replay', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw Error('External fetch forbidden'); });
  try {
    await (await import('../routes/attachments.routes')).registerAttachmentRoutes(app, {...guards, platformIsAdmin: manager});
    const [quote] = await db.insert(s.quotes).values({organizationId:org, userId:actor, status:'draft', totalPrice:'0'}).returning();
    const [product] = await db.insert(s.products).values({organizationId:org, name:'Fixture sign', description:'Fixture sign'}).returning();
    const [line] = await db.insert(s.quoteLineItems).values({quoteId:quote.id, productId:product.id, productName:product.name,
      width:'1', height:'1', quantity:1, linePrice:'0', pbv2SnapshotJson:{}, priceBreakdown:{basePrice:0, optionsPrice:0, total:0, formula:'0'}}).returning();
    const input = {quoteId:quote.id, lineItemId:line.id, fileName:'vendor.pdf', fileUrl:'https://supplier.invalid/vendor.pdf'};
    const operation = 'documents.linkQuoteReference';
    decide = async () => dispatch(operation, input);
    const state = async () => ({
      attachments: await db.select().from(s.quoteAttachments).where(eq(s.quoteAttachments.organizationId,org)),
      assets: await db.select().from(s.assets).where(eq(s.assets.organizationId,org)),
      links: await db.select().from(s.assetLinks).where(eq(s.assetLinks.organizationId,org)),
      originals: await db.select().from(s.fileRecords).where(eq(s.fileRecords.organizationId,org)),
    });
    const initial = await state();
    const review = await reviewed(await conversation(), `Record ${input.fileUrl} as vendor.pdf on quote ${quote.id}, line ${line.id}. Link only; do not retrieve it.`, operation);
    review.assertReload();
    expect(review.snapshot.input).toEqual(input);
    expect(review.snapshot.preview.details).toEqual({...input, sourceKind:'external_link_only',bytesVerified:false,productionRole:'artwork',productionQuantity:1,assetRole:'primary'});
    expect(await state()).toEqual(initial);
    const first = await review.confirm().set(signed()).expect(200);
    const written = await state();
    const added = written.attachments.filter(r => !initial.attachments.some(old => old.id===r.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({quoteId:quote.id,quoteLineItemId:line.id,fileUrl:input.fileUrl,fileName:input.fileName,fileRecordId:null,checksum:null,productionRole:'artwork',productionQuantity:1});
    expect(written.assets.filter(r=>!initial.assets.some(old=>old.id===r.id))).toEqual([expect.objectContaining({id:added[0].id,fileKey:null,fileRecordId:null})]);
    expect(written.links.filter(r=>!initial.links.some(old=>old.id===r.id))).toEqual([expect.objectContaining({assetId:added[0].id,parentType:'quote_line_item',parentId:line.id,role:'primary'})]);
    expect(written.originals).toEqual(initial.originals);
    await review.confirm().set(signed(other)).expect(409);
    const replay = await review.confirm().set(signed()).expect(200);
    expect(replay.body.data.plan.id).toBe(first.body.data.plan.id);
    expect(replay.body.data.plan.status).toBe('succeeded');
    expect(await state()).toEqual(written);
    const [original]=await db.insert(s.fileRecords).values({organizationId:org,originalFilename:'stored.pdf',mimeType:'application/pdf',sizeBytes:10,lifecycleState:'stored_hot'}).returning();
    const [provider]=await db.insert(s.storageProviderConfigs).values({organizationId:org,providerType:'local_filesystem',role:'canonical',status:'configured',displayName:'Metadata only',configJson:{}}).returning();
    const [placement]=await db.insert(s.storagePlacements).values({fileRecordId:original.id,providerConfigId:provider.id,localPathRef:'never-open-this-test-path'}).returning();
    const storedInput={quoteId:quote.id,originalId:original.id,fileName:'stored.pdf'};
    decide=async()=>dispatch('documents.linkStoredQuoteOriginal',storedInput);
    const stored=await reviewed(await conversation(),'Link the existing stored.pdf original to this quote.', 'documents.linkStoredQuoteOriginal',[],['never-open-this-test-path']);
    stored.assertReload();
    await db.update(s.storagePlacements).set({localPathRef:'changed-test-path'}).where(eq(s.storagePlacements.id,placement.id));
    await stored.confirm().set(signed()).expect(409);
    expect((await state()).attachments).toEqual(written.attachments);
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

test('persisted v1 purchasing review is authorized for exact history only, never for direct old GO',async()=>{
  const url=await conversation(), operation='purchase_orders.apply_vendor_document';
  const [v]=await db.insert(s.vendors).values({organizationId:org,name:'Historical supplier'}).returning();
  const fileName='order-original.txt',mimeType='text/plain',bytes=Buffer.from('Historical original '+randomUUID());
  const staged=(await request(app).post('/api/purchase-orders/vendor-documents/stage').set(signed()).attach('file',bytes,{filename:fileName,contentType:mimeType}).expect(200)).body.data;
  const data={vendorId:v.id,issueDate:'2026-11-07',lineItems:[{description:'Manual line',quantityOrdered:'2',unitCost:'3.45'}]};
  const args={sourceId:staged.sourceId,vendorId:v.id,invoiceRef:randomUUID(),separateDraftConfirmed:true,documentType:'final',target:{kind:'draft',data}};
  const source={attachmentId:staged.sourceId,sha256:createHash('sha256').update(bytes).digest('hex'),fileName,mimeType,sizeBytes:bytes.length};
  const snapshot={version:'1',revision:source.sha256,input:args,effects:['vendor_document.attach_original','purchase_order.create_only_if_draft_target'],preview:{summary:'Create a tracking draft with this original. No issue, receipt or payment.',details:{source,vendor:{id:v.id,name:v.name,isActive:true,paymentTerms:v.paymentTerms},existing:null,identity:{status:'new'},materials:[],review:args}}};
  // Model an earlier server producing its v1 snapshot. Persistence, fingerprint binding,
  // planning and confirmation token issuance are real. No replay or execution mock survives.
  decide=async()=>dispatch(operation,args);
  const v1=jest.spyOn(staffOperationsFor(app),'preview').mockResolvedValue(snapshot);
  const pending=await (async()=>{try{return await reviewed(url,'Prepare a tracking draft.',operation);}finally{v1.mockRestore();}})();
  const messages=()=>db.select().from(s.aiMessages).where(eq(s.aiMessages.conversationId,url.split('/').at(-1)!)).orderBy(s.aiMessages.sequence);
  const saved=await messages();
  expect(saved.at(-1)?.structuredCards).toMatchObject([{plan:{snapshot,proposalFingerprint:expect.stringMatching(/^[a-f0-9]{64}$/)}}]);
  const history=()=>request(app).get(url).set(signed());
  expect((await history().expect(200)).body.data.messages.at(-1).structuredCards[0].proposal.snapshot).toEqual(snapshot);
  await db.update(s.vendors).set({name:'New vendor name'}).where(eq(s.vendors.id,v.id));
  expect((await history().expect(200)).body.data.messages.at(-1).content).toContain('Prepared for review');
  await db.update(s.vendors).set({name:v.name}).where(eq(s.vendors.id,v.id));
  const candidate=await request(app).post('/api/purchase-orders/workflow').set(signed()).send(data).expect(200);
  expect((await history().expect(200)).body.data.messages.at(-1).structuredCards[0].proposal.snapshot).toEqual(snapshot);
  await pending.confirm().set(signed()).expect(409);
  expect(await messages()).toEqual(saved);
  expect(await db.select({id:s.purchaseOrders.id}).from(s.purchaseOrders).where(eq(s.purchaseOrders.vendorId,v.id))).toEqual([{id:candidate.body.data.id}]);
  expect(await db.select().from(s.purchaseOrderVendorDocuments).where(eq(s.purchaseOrderVendorDocuments.vendorId,v.id))).toHaveLength(0);
  await request(app).delete('/api/purchase-orders/'+candidate.body.data.id).set(signed()).expect(200);
});

test('composer contract: selected conversation original becomes a mixed draft; free-text receipt leaves material stock alone', async () => {
  const url = await conversation(), conversationId = url.split('/').at(-1)!;
  const [vendor] = await db.insert(s.vendors).values({ organizationId: org, name: 'Contract supplier' }).returning();
  const [linkedMaterial] = await db.insert(s.materials).values({organizationId:org,name:'Catalog sheet',sku:randomUUID(),type:'sheet',
    materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',costPerUnit:'4',stockQuantity:'0'}).returning();
  const [unrelatedPageMaterial] = await db.insert(s.materials).values({organizationId:org,name:'Other catalog sheet',sku:randomUUID(),type:'sheet',
    materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',costPerUnit:'6',stockQuantity:'0'}).returning();
  const materialPageContext={...context,route:`/materials/${unrelatedPageMaterial.id}`,pageTitle:'Other catalog sheet'};
  const sourceId = randomUUID(), fileId = randomUUID(), invoiceRef = randomUUID();
  const bytes = Buffer.from(`Private supplier original ${randomUUID()}`), sha256 = createHash('sha256').update(bytes).digest('hex');
  const root = await mkdtemp(path.join(tmpdir(), 'ph-composer-')), prior = process.env.FILE_STORAGE_ROOT;
  const storageKey = `private-store-${randomUUID()}.txt`;
  process.env.FILE_STORAGE_ROOT = root;
  try {
    await writeFile(path.join(root, storageKey), bytes);
    const [provider] = await db.insert(s.storageProviderConfigs).values({ organizationId: org, providerType: 'local_filesystem', role: 'canonical', displayName: 'Fixture', status: 'validated', configJson: {} }).returning();
    await db.insert(s.fileRecords).values({ id: fileId, organizationId: org, originalFilename: 'vendor.txt', mimeType: 'text/plain', sizeBytes: bytes.length, checksum: sha256, lifecycleState: 'stored_hot', createdByUserId: actor });
    await db.insert(s.storagePlacements).values({ fileRecordId: fileId, providerConfigId: provider.id, localPathRef: storageKey, sizeBytes: bytes.length });
    await db.insert(s.aiMessageAttachments).values({ id: sourceId, orgId: org, conversationId, uploadedByUserId: actor, fileRecordId: fileId, originalFilename: 'vendor.txt', mimeType: 'text/plain', sizeBytes: bytes.length });
    decide = async ({ activeAttachmentIds, pageContext }) => {
      expect(pageContext).toMatchObject({route:materialPageContext.route});
      return dispatch('purchase_orders.apply_vendor_document', {
      sourceId: activeAttachmentIds?.[0], vendorId: vendor.id, invoiceRef, separateDraftConfirmed: true, documentType: 'final',
      target: { kind: 'draft', data: { vendorId: vendor.id, issueDate: '2026-12-05', lineItems: [
        { description: 'Frames', quantityOrdered: '2', unitCost: '10' },
        { materialId:linkedMaterial.id,description:'Catalog sheet',quantityOrdered:'1',unitCost:'4' },
      ] } },
    });
    };
    const review = await reviewed(url, `Track this original for supplier ${vendor.id} as a draft only.`, 'purchase_orders.apply_vendor_document', [sourceId], [bytes.toString(), bytes.toString('base64'), JSON.stringify([...bytes]), storageKey], materialPageContext);
    expect(review.snapshot.input).toMatchObject({ sourceId, vendorId: vendor.id, invoiceRef });
    expect(review.snapshot.input.target.data.lineItems[1].materialId).toBe(linkedMaterial.id);
    expect(review.snapshot.effects).toEqual(['vendor_document.attach_original', 'purchase_order.create_only_if_draft_target']);
    review.assertReload();
    // The incident-format saved turn lost the review check, but not its bound snapshot.
    const [savedAnswer] = await db.select().from(s.aiMessages).where(and(eq(s.aiMessages.conversationId,conversationId),eq(s.aiMessages.role,'assistant')));
    if (savedAnswer.operatorEvidence?.version !== 3) throw Error('Missing native turn evidence');
    await db.update(s.aiMessages).set({operatorEvidence:{...savedAnswer.operatorEvidence,version:2,nativeChecks:[{kind:'blocked'}]}}).where(eq(s.aiMessages.id,savedAnswer.id));
    const recovered = await request(app).get(url).set(signed()).expect(200);
    expect(recovered.body.data.messages.at(-1).structuredCards[0].proposal.snapshot).toEqual(review.snapshot);
    // The same signed-in actor must not recover the saved review after either the source bytes or its ownership change.
    const changed = Buffer.from(bytes); changed[0] ^= 1;
    await writeFile(path.join(root, storageKey), changed);
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toContain('cannot be verified');
    await writeFile(path.join(root, storageKey), bytes);
    const replacementOwner = randomUUID();
    await db.insert(s.users).values({id:replacementOwner,email:`${replacementOwner}@example.invalid`});
    await db.update(s.aiMessageAttachments).set({uploadedByUserId:replacementOwner}).where(eq(s.aiMessageAttachments.id,sourceId));
    expect((await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1).content).toContain('cannot be verified');
    await db.update(s.aiMessageAttachments).set({uploadedByUserId:actor}).where(eq(s.aiMessageAttachments.id,sourceId));
    await request(app).get(url).set(signed()).expect(200);
    const drafts = () => db.select().from(s.purchaseOrders).where(eq(s.purchaseOrders.organizationId, org));
    const docs = () => db.select().from(s.purchaseOrderVendorDocuments).where(eq(s.purchaseOrderVendorDocuments.invoiceRef, invoiceRef));
    const membership = and(eq(s.userOrganizations.userId, actor), eq(s.userOrganizations.organizationId, org));
    await db.update(s.userOrganizations).set({ role: 'member' }).where(membership);
    try { expect([403, 404, 409]).toContain((await review.confirm().set(signed())).status); }
    finally { await db.update(s.userOrganizations).set({ role: 'admin' }).where(membership); }
    expect(await drafts()).toHaveLength(0); expect(await docs()).toHaveLength(0);
    await review.confirm().set(signed()).expect(200); await review.confirm().set(signed()).expect(200);
    const saved = await drafts(); expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ vendorId: vendor.id, status: 'draft', revision: null });
    const documents = await docs(); expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ attachmentId: sourceId, purchaseOrderId: saved[0].id, originalBytes: bytes, sha256 });
    const po = `/api/purchase-orders/${saved[0].id}`;
    const draftPo=(await request(app).get(po).set(signed()).expect(200)).body.data;
    expect(draftPo.lineItems).toMatchObject([{materialId:null,purchaseUnit:null,quantityReceived:'0.00'},
      {materialId:linkedMaterial.id,purchaseUnit:'sheet',quantityReceived:'0.00'}]);
    expect(Number((await db.select().from(s.materials).where(eq(s.materials.id,linkedMaterial.id)))[0].stockQuantity)).toBe(0);
    expect((await request(app).get(`${po}/payments`).set(signed()).expect(200)).body.data.entries).toEqual([]);
    const original = `${po}/vendor-documents/${documents[0].id}/original`;
    await request(app).get(original).set(signed(other)).expect(404);
    expect((await request(app).get(original).set(signed()).expect(200)).body).toEqual(bytes);
    const issued=(await request(app).post(`${po}/issue`).set(signed()).send({expectedVersion:draftPo.version}).expect(200)).body.data;
    const receipt={expectedVersion:issued.version,items:[{lineItemId:draftPo.lineItems[0].id,quantityToReceive:'2',receivedDate:'2026-12-05T12:00:00.000Z'}]};
    const received=(await request(app).post(`${po}/receipts`).set(signed()).send(receipt).expect(200)).body.data;
    expect(received.lineItems[0]).toMatchObject({materialId:null,quantityReceived:'2.00'});
    expect(received.lineItems[1]).toMatchObject({materialId:linkedMaterial.id,quantityReceived:'0.00'});
    await request(app).post(`${po}/receipts`).set(signed()).send(receipt).expect(409);
    expect((await db.select().from(s.inventoryAdjustments).where(eq(s.inventoryAdjustments.organizationId,org))).filter(row=>row.reason===`PO receipt ${draftPo.poNumber}`)).toHaveLength(0);
    review.assertReload();
  } finally {
    if (prior === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = prior;
    await rm(root, { recursive: true, force: true });
  }
});

test('existing chat prepares a newly attached confirmation after a rejected argument without guessing tax or recording payment', async () => {
  const url = await conversation(), conversationId = url.split('/').at(-1)!;
  decide = async () => ({kind:'complete',response:'We were discussing unrelated vinyl materials.'});
  await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Tell me about vinyl materials.',clientRequestId:randomUUID()}).expect(201);
  const [vendor] = await db.insert(s.vendors).values({organizationId:org,name:'Fixture Supply'}).returning();
  const [material] = await db.insert(s.materials).values({organizationId:org,name:'Clear fixture sheet',sku:randomUUID(),vendorSku:'UB8412W',type:'sheet',
    materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',costPerUnit:'86.89',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',stockQuantity:'0',preferredVendorId:vendor.id}).returning();
  const [unrelatedPageMaterial] = await db.insert(s.materials).values({organizationId:org,name:'Different thickness sheet',sku:randomUUID(),vendorSku:'UB84316W',type:'sheet',
    materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',costPerUnit:'53.42',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',stockQuantity:'0'}).returning();
  const materialPageContext={...context,route:`/materials/${unrelatedPageMaterial.id}`,pageTitle:'Different thickness sheet'};
  const pdf=await PDFDocument.create(),page=pdf.addPage(),font=await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('Order Confirmation #36381989\nFixture Supply\nUB8412W Clear fixture sheet 3 @ $86.89 = $260.67\nShipping $0.00\nTax not supplied', {x:40,y:700,font,size:12});
  const bytes=Buffer.from(await pdf.save()),sha256=createHash('sha256').update(bytes).digest('hex');
  const sourceId=randomUUID(),fileId=randomUUID(),root=await mkdtemp(path.join(tmpdir(),'ph-po-prepare-')),storageKey=`confirmation-${randomUUID()}.pdf`;
  const prior=process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT=root;
  try {
    await writeFile(path.join(root,storageKey),bytes);
    const [provider]=await db.insert(s.storageProviderConfigs).values({organizationId:org,providerType:'local_filesystem',role:'canonical',displayName:'PO fixture',status:'validated',configJson:{}}).returning();
    await db.insert(s.fileRecords).values({id:fileId,organizationId:org,originalFilename:'vendor order 12-3-26.pdf',mimeType:'application/pdf',sizeBytes:bytes.length,checksum:sha256,lifecycleState:'stored_hot',createdByUserId:actor});
    await db.insert(s.storagePlacements).values({fileRecordId:fileId,providerConfigId:provider.id,localPathRef:storageKey,sizeBytes:bytes.length});
    await db.insert(s.aiMessageAttachments).values({id:sourceId,orgId:org,conversationId,uploadedByUserId:actor,fileRecordId:fileId,originalFilename:'vendor order 12-3-26.pdf',mimeType:'application/pdf',sizeBytes:bytes.length});
    let step=0;
    decide=async input=>{
      expect(input.activeAttachmentIds).toEqual([sourceId]);
      expect(input.pageContext).toMatchObject({route:materialPageContext.route});
      if(step++===0) return dispatch('attachments.inspect',{attachmentId:sourceId});
      if(step===2) {
        expect(JSON.stringify(input.observations.at(-1)?.result?.data)).toContain('36381989');
        return dispatch('purchase_orders.material_options',{search:'UB8412W'});
      }
      if(step===3) {
        expect(input.observations.at(-1)?.result?.data).toMatchObject({materials:[expect.objectContaining({id:material.id,vendorSku:'UB8412W'})]});
        return dispatch('purchase_orders.apply_vendor_document',{sourceId,vendorId:vendor.id,invoiceRef:'36381989',documentType:'order_confirmation',documentDate:null,
          target:{kind:'draft',data:{vendorId:vendor.id,issueDate:'2026-12-03',paymentMethod:'card from source',taxTotal:null,shippingTotal:'0.00',
            lineItems:[{description:'Clear fixture sheet',vendorSku:'UB8412W',quantityOrdered:'3',unitCost:'86.89'}]}}});
      }
      expect(input.observations.at(-1)).toMatchObject({status:'rejected',inputIssues:expect.arrayContaining([expect.objectContaining({path:'target.data.taxTotal'})])});
      return dispatch('purchase_orders.apply_vendor_document',{sourceId,vendorId:vendor.id,invoiceRef:'36381989',documentType:'order_confirmation',documentDate:null,
        target:{kind:'draft',data:{vendorId:vendor.id,issueDate:'2026-12-03',shippingTotal:'0.00',
          lineItems:[{description:'Clear fixture sheet',vendorSku:'UB8412W',quantityOrdered:'3',unitCost:'86.89'}]}}});
    };
    const turn=await request(app).post(`${url}/turns`).set(signed()).send({context:materialPageContext,message:'I need this PO added with a December 3 PO date',attachmentIds:[sourceId],clientRequestId:randomUUID()}).expect(201);
    const card=turn.body.data.message.structuredCards.find((item:{kind:string})=>item.kind==='action_proposal');
    if(!card) throw new Error(JSON.stringify({step,content:turn.body.data.message.content,cards:turn.body.data.message.structuredCards}));
    expect({step,content:turn.body.data.message.content,proposal:card?.proposal}).toMatchObject({step:4,proposal:{operation:'purchase_orders.apply_vendor_document'}});
    const snapshot=card.proposal.snapshot;
    expect(snapshot.input).toMatchObject({sourceId,vendorId:vendor.id,invoiceRef:'36381989',documentDate:null,
      target:{data:{lineItems:[{quantityOrdered:'3',unitCost:'86.89'}]}}});
    expect(snapshot.input.target.data.lineItems[0].materialId).toBeUndefined();
    expect(snapshot.input.target.data.taxTotal).toBeUndefined();
    expect(snapshot.input.target.data.paymentMethod).toBeUndefined();
    expect(snapshot.preview.details.accounting).toMatchObject({subtotal:'260.67',shippingTotal:'0.00',taxTotal:null,savedTaxTotal:'0'});
    expect(await db.select().from(s.purchaseOrders).where(eq(s.purchaseOrders.vendorId,vendor.id))).toHaveLength(0);
    expect(await db.select().from(s.purchaseOrderPayments).where(eq(s.purchaseOrderPayments.organizationId,org))).toHaveLength(0);
    const reopened=(await request(app).get(url).set(signed()).expect(200)).body.data.messages.at(-1);
    expect(reopened.structuredCards).toContainEqual(card);
    expect(reopened.content).toContain('Tax: Not supplied');
    const originalPlan=(await request(app).post(`${url}/plans`).set(signed()).send({context,turnId:turn.body.data.turnId}).expect(201)).body.data;
    const selection={context,turnId:turn.body.data.turnId,lineIndex:0,materialId:material.id};
    await request(app).post(`${url}/purchase-review/material`).set(signed(other)).send(selection).expect(409);
    await request(app).post(`${url}/purchase-review/material`).set({'x-test-session':secondActor,'x-organization-id':org}).send(selection).expect(409);
    const [foreignMaterial]=await db.insert(s.materials).values({organizationId:other,name:'Foreign sheet',sku:randomUUID(),type:'sheet',materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',vendorCostUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',costPerUnit:'1'}).returning();
    await request(app).post(`${url}/purchase-review/material`).set(signed()).send({...selection,materialId:foreignMaterial.id}).expect(409);
    const [unitless]=await db.insert(s.materials).values({organizationId:org,name:'Unitless sheet',sku:randomUUID(),type:'sheet',materialForm:'sheet',inventoryUnit:'sheet',consumptionUnit:'sheet',inventoryUnitsPerPurchaseUnit:'1',costPerUnit:'1'}).returning();
    const missingUnit=await request(app).post(`${url}/purchase-review/material`).set(signed()).send({...selection,materialId:unitless.id}).expect(409);
    expect(missingUnit.body.error.message).toContain('no configured purchase unit');
    const revised=(await request(app).post(`${url}/purchase-review/material`).set(signed()).send(selection).expect(201)).body.data;
    expect(revised.plan.preview.nativeReview).toMatchObject({input:{sourceId,target:{data:{lineItems:[{materialId:material.id,quantityOrdered:'3',unitCost:'86.89'}]}}},
      details:{accounting:{lines:[{materialId:material.id,purchaseUnit:'sheet'}]}}});
    await request(app).post(`/api/assistant/plans/${originalPlan.plan.id}/confirmations`).set(signed()).send({context,expectedPlanVersion:originalPlan.plan.planVersion,confirmationToken:originalPlan.confirmationToken}).expect(409);
    const refreshed=(await request(app).get(url).set(signed()).expect(200)).body.data.messages;
    expect(refreshed.find((message:{structuredCards?:Array<{plan?:{proposalId?:string}}>})=>message.structuredCards?.some(saved=>saved.plan?.proposalId===card.proposal.proposalId)).structuredCards[0].plan.snapshot.input.target.data.lineItems[0].materialId).toBeUndefined();
    expect(refreshed.at(-1).structuredCards[0].plan.supersedesProposalId).toBe(card.proposal.proposalId);
    const confirmed=await request(app).post(`/api/assistant/plans/${revised.plan.id}/confirmations`).set(signed()).send({context,expectedPlanVersion:revised.plan.planVersion,confirmationToken:revised.confirmationToken}).expect(200);
    expect(confirmed.body.data.plan.status).toBe('succeeded');
    await request(app).post(`/api/assistant/plans/${revised.plan.id}/confirmations`).set(signed()).send({context,expectedPlanVersion:revised.plan.planVersion,confirmationToken:revised.confirmationToken}).expect(200);
    const docs=await db.select().from(s.purchaseOrderVendorDocuments).where(eq(s.purchaseOrderVendorDocuments.attachmentId,sourceId));
    expect(docs).toHaveLength(1);expect(docs[0]).toMatchObject({originalBytes:bytes,invoiceRef:'36381989'});
    const po=(await request(app).get(`/api/purchase-orders/${docs[0].purchaseOrderId}`).set(signed()).expect(200)).body.data;
    expect(po).toMatchObject({status:'draft',vendorId:vendor.id,issueDate:expect.stringContaining('2026-12-03'),taxTotal:'0.00',lineItems:[{materialId:material.id,purchaseUnit:'sheet',quantityOrdered:'3.00',quantityReceived:'0.00',unitCost:'86.8900'}]});
    expect(Number((await db.select().from(s.materials).where(eq(s.materials.id,material.id)))[0].stockQuantity)).toBe(0);
    const issued=(await request(app).post(`/api/purchase-orders/${po.id}/issue`).set(signed()).send({expectedVersion:po.version}).expect(200)).body.data;
    const receipt={expectedVersion:issued.version,items:[{lineItemId:po.lineItems[0].id,quantityToReceive:'3',receivedDate:'2026-12-05T12:00:00.000Z'}]};
    await request(app).post(`/api/purchase-orders/${po.id}/receipts`).set(signed()).send(receipt).expect(200);
    await request(app).post(`/api/purchase-orders/${po.id}/receipts`).set(signed()).send(receipt).expect(409);
    expect(Number((await db.select().from(s.materials).where(eq(s.materials.id,material.id)))[0].stockQuantity)).toBe(3);
  } finally {
    if(prior===undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT=prior;
    await rm(root,{recursive:true,force:true});
  }
});

test('composer contract: current product choices drive a PO-only configured order', async () => {
  const [customer] = await db.insert(s.customers).values({ organizationId: org, companyName: 'Order buyer', creditLimit: '100000', creditLimitConfiguredAt: new Date() }).returning();
  const [product] = await db.insert(s.products).values({ organizationId: org, name: 'Contract sign', description: 'Fixture', measurementMode: 'quantity_only', pricingProfileKey: 'qty_only', pricingMode: 'quantity', isTaxable: false, requiresProductionJob: false }).returning();
  const [version] = await db.insert(s.pbv2TreeVersions).values({ organizationId: org, productId: product.id, status: 'ACTIVE', schemaVersion: 2, treeJson: { schemaVersion: 2, rootNodeIds: ['sides'], nodes: { sides: { id: 'sides', label: 'Sides', kind: 'question', input: { type: 'select', required: true, selectionKey: 'sides' }, choices: [{ id: 'double', value: 'double', label: 'Double' }] } }, meta: { pricingV2: { base: { perPieceCents: 400 } } } } }).returning();
  await db.update(s.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(s.products.id, product.id));
  const poNumber = `PO-${randomUUID()}`;
  decide = async ({ observations }) => {
    if (!observations.length) return dispatch('orders.entryChoices', { productId: product.id });
    const choices = observations[0].result?.data as { productId: string; treeVersionId: string; groups: { selectionKey: string; choices: {label: string; value: string}[] }[] };
    expect(choices.treeVersionId).toBe(version.id);
    const group = choices.groups[0];
    return dispatch('orders.createConfigured', { requestId: randomUUID(), header: { customerId: customer.id, poNumber }, routeAfterSave: 'save_only', lines: [{ productId: choices.productId, quantity: 2, selections: [{ key: group.selectionKey, value: group.choices.find(c => c.label === 'Double')!.value }] }] });
  };
  const review = await reviewed(await conversation(), `Prepare two double-sided ${product.name} for ${customer.companyName} under customer PO ${poNumber}.`, 'orders.createConfigured');
  expect(review.preparedReview.details.header).toMatchObject({ poNumber, label: null });
  const rows = () => db.select().from(s.orders).where(and(eq(s.orders.organizationId, org), eq(s.orders.poNumber, poNumber)));
  expect(await rows()).toHaveLength(0);
  await review.confirm().set(signed()).expect(200); await review.confirm().set(signed()).expect(200);
  const orders = await rows(); expect(orders).toHaveLength(1); expect(orders[0]).toMatchObject({ customerId: customer.id, label: null, poNumber }); expect(Number(orders[0].total)).toBe(8);
  expect(await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.orderId, orders[0].id))).toMatchObject([{ productId: product.id, pbv2TreeVersionId: version.id, quantity: 2, optionSelectionsJson: { selected: { sides: { value: 'double' } } } }]);
  review.assertReload();
});


test('ordinary New Chat assigns existing PDFs to configured lines by attachment ID', async () => {
  const [customer] = await db.insert(s.customers).values({
    organizationId: org, companyName: 'Artwork fixture buyer', creditLimit: '100000', creditLimitConfiguredAt: new Date(),
  }).returning();
  const [product] = await db.insert(s.products).values({
    organizationId: org, name: 'Fixture panel', description: 'Panel', measurementMode: 'quantity_only',
    pricingProfileKey: 'qty_only', pricingMode: 'quantity', isTaxable: false, requiresProductionJob: false,
  }).returning();
  const [version] = await db.insert(s.pbv2TreeVersions).values({
    organizationId: org, productId: product.id, status: 'ACTIVE', schemaVersion: 2, treeJson: {
      schemaVersion: 2, rootNodeIds: ['sides'], nodes: { sides: { id: 'sides', label: 'Sides', kind: 'question',
        input: { type: 'select', required: true, selectionKey: 'sides' }, choices: [{ id: 'double', value: 'double', label: 'Double' }] } },
      meta: { pricingV2: { base: { perPieceCents: 400 } } },
    },
  }).returning();
  await db.update(s.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(s.products.id, product.id));

  const label = `Chat artwork ${randomUUID()}`;
  const root = await mkdtemp(path.join(tmpdir(), 'ph-chat-order-artwork-'));
  const priorRoot = process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT = root;
  const uploadOrder = [1, 2, 3, 4];
  const lineOrder = [3, 1, 4, 2];
  const filenames = (panel: number) => `Panel-${panel}.pdf`;
  const description = (panel: number) => `Print panel ${panel}`;
  const originals = new Map<number, Buffer>();
  const attachmentIds = new Map<number, string>();
  const inspect = 'Inspect these four PDFs.';
  const prepare = 'Prepare the order for the fixture buyer. Use double-sided finishing and quantities 3, 1, 4, and 2, in panel order 3, 1, 4, 2.';
  const rows = () => db.select().from(s.orders).where(and(eq(s.orders.organizationId, org), eq(s.orders.label, label)));
  const entry = (panels: number[], useArtwork = true) => dispatch('orders.createConfigured', {
    requestId: randomUUID(), header: { customerId: customer.id, label: useArtwork ? label : label + ' without files' },
    routeAfterSave: 'save_only', lines: panels.map(panel => ({
      productId: product.id, description: description(panel), quantity: panel, selections: [{ key: 'sides', value: 'double' }],
      ...(useArtwork && { uploads: [{ attachmentId: attachmentIds.get(panel) }] }),
    })),
  });
  try {
    const [provider] = await db.insert(s.storageProviderConfigs).values({
      organizationId: org, providerType: 'local_filesystem', role: 'canonical',
      displayName: 'Artwork fixture', status: 'validated', configJson: {},
    }).returning();
    await db.insert(s.organizationStorageProfiles).values({
      organizationId: org, mode: 'titan_managed', status: 'active', primaryProviderConfigId: provider.id, intakeProviderConfigId: provider.id,
    }).onConflictDoUpdate({ target: s.organizationStorageProfiles.organizationId, set: { primaryProviderConfigId: provider.id, intakeProviderConfigId: provider.id } });
    for (const panel of uploadOrder) {
      const document = await PDFDocument.create();
      document.addPage([72 * (10 + panel), 72 * 18]);
      const bytes = Buffer.from(await document.save());
      originals.set(panel, bytes);
      await writeFile(path.join(root, filenames(panel)), bytes);
    }

    decide = async ({ goal, activeAttachmentIds, observations }) => {
      if (goal === inspect) {
        const ids = activeAttachmentIds ?? [];
        expect(ids).toHaveLength(4);
        if (!observations.length) {
          return { kind: 'call_tools', calls: ids.map(attachmentId => ({
            toolName: 'application.dispatch', arguments: { operation: 'attachments.inspect', arguments: { attachmentId } },
          })) };
        }
        if (observations.length === 4) {
          for (const [index, observation] of Array.from(observations.entries())) {
            expect(observation.status).toBe('succeeded');
            const data = observation.result?.data as { fileName: string };
            const panel = uploadOrder.find(number => filenames(number) === data?.fileName);
            expect(panel).toBeDefined();
            attachmentIds.set(panel!, ids[index]);
          }
          return { kind: 'call_tools', calls: ids.map(attachmentId => ({
            toolName: 'application.dispatch', arguments: { operation: 'artwork.pdfDimensions', arguments: { source: { attachmentId } } },
          })) };
        }
        for (const [panel, id] of Array.from(attachmentIds)) {
          expect(observations[4 + ids.indexOf(id)]).toMatchObject({ status: 'succeeded', result: { data: {
            pageCount: 1, pages: [expect.objectContaining({ widthInches: 10 + panel, heightInches: 18 })],
          } } });
        }
        return { kind: 'complete', response: 'Inspected four panels.' };
      }
      expect(goal).toBe(prepare);
      expect(new Set(activeAttachmentIds)).toEqual(new Set(attachmentIds.values()));
      if (observations.length) throw new Error('Expected protected review. Received: ' + JSON.stringify(observations));
      return entry(lineOrder);
    };

    if (process.env.PH_CHAT_ORDER_ARTWORK_BROWSER === '1') {
      const listener = app.listen(0, '127.0.0.1');
      try {
        await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
        const { port } = listener.address() as import('node:net').AddressInfo;
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const { stdout } = await promisify(execFile)(process.execPath, [
          'e2e/local-workspace-page-width/verify-chat-order-artwork.mjs', String(port), actor, org, root, label, inspect, prepare,
        ], { timeout: 175000 });
        console.log(stdout.trim());
      } finally { listener.close(); }
    } else {
      const url = await conversation();
      const ids = [];
      for (const panel of uploadOrder) {
        const uploaded = await request(app).post(url + '/attachments').set(signed())
          .attach('file', originals.get(panel)!, { filename: filenames(panel), contentType: 'application/pdf' }).expect(201);
        ids.push(uploaded.body.data.id);
      }
      const inspected = await request(app).post(url + '/turns').set(signed()).send({
        context, message: inspect, attachmentIds: ids, clientRequestId: randomUUID(),
      }).expect(201);
      expect(inspected.body.data.message.content).toContain('Inspected four panels.');
      const review = await reviewed(url, prepare, 'orders.createConfigured');
      review.assertReload();
      expect(review.preparedReview.details.lines.map((line: { files: { name: string }[] }) => line.files.map(file => file.name)))
        .toEqual(lineOrder.map(panel => [filenames(panel)]));
      expect(await rows()).toHaveLength(0);
      await review.confirm().set(signed()).expect(200);
      await review.confirm().set(signed()).expect(200);
    }

    const saved = await rows();
    expect(saved).toHaveLength(1);
    const [order] = saved;
    const lines = await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.orderId, order.id));
    const files = await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.orderId, order.id));
    const artwork = await db.select().from(s.lineItemArtwork).where(eq(s.lineItemArtwork.orderId, order.id));
    expect(lines).toHaveLength(4);
    expect(files).toHaveLength(4);
    expect(artwork).toHaveLength(4);
    expect(new Set(files.map(file => file.fileRecordId)).size).toBe(4);
    for (const panel of lineOrder) {
      const line = lines.find(item => item.description === description(panel));
      expect(line).toMatchObject({ quantity: panel, optionSelectionsJson: { selected: { sides: { value: 'double' } } } });
      const file = files.find(item => item.orderLineItemId === line?.id);
      expect(file).toMatchObject({ originalFilename: filenames(panel) });
      expect(artwork.find(item => item.lineItemId === line?.id)).toMatchObject({ fileRecordId: file?.fileRecordId, allocationQuantity: panel });
      const original = await request(app).get(`/api/artwork/file-records/${file?.fileRecordId}/content?variant=original`).set(signed())
        .buffer(true).parse((response, done) => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () => done(null, Buffer.concat(chunks)));
        }).expect(200);
      expect(original.body).toEqual(originals.get(panel));
    }

    const anotherChat = await conversation();
    decide = async ({ observations }) => {
      if (!observations.length) return entry([1]);
      expect(observations[0].status).not.toBe('succeeded');
      expect(JSON.stringify(observations[0])).toContain(`Line 1: attachment ${attachmentIds.get(1)} is unavailable in this chat.`);
      return { kind: 'complete', response: 'The attachment is unavailable in this chat.' };
    };
    const denied = await request(app).post(anotherChat + '/turns').set(signed()).send({
      context, message: 'Use the attachment from the other chat.', clientRequestId: randomUUID(),
    }).expect(201);
    expect(denied.body.data.message.content).toContain('unavailable in this chat');
    expect(denied.body.data.message.structuredCards).not.toContainEqual(expect.objectContaining({ kind: 'action_proposal' }));
    expect(await rows()).toHaveLength(1);

    const uploaded = await request(app).post(anotherChat + '/attachments').set(signed())
      .attach('file', originals.get(1)!, { filename: filenames(1), contentType: 'application/pdf' }).expect(201);
    const staleId = uploaded.body.data.id;
    attachmentIds.set(1, staleId);
    decide = async () => entry([1]);
    const stale = await reviewed(anotherChat, 'Prepare one panel with this attached artwork.', 'orders.createConfigured', [staleId]);
    const [source] = await db.select().from(s.aiMessageAttachments).where(eq(s.aiMessageAttachments.id, staleId));
    await db.update(s.fileRecords).set({ lifecycleState: 'deleted' }).where(eq(s.fileRecords.id, source.fileRecordId));
    await stale.confirm().set(signed()).expect(409);
    expect(await rows()).toHaveLength(1);

    decide = async () => entry([1], false);
    const withoutFiles = await reviewed(anotherChat, 'Prepare the line. I will add the artwork later.', 'orders.createConfigured');
    expect(withoutFiles.preparedReview.details.lines[0].files).toEqual([]);
    await withoutFiles.confirm().set(signed()).expect(200);
    const [without] = await db.select().from(s.orders).where(and(eq(s.orders.organizationId, org), eq(s.orders.label, label + ' without files')));
    expect(await db.select().from(s.orderAttachments).where(eq(s.orderAttachments.orderId, without.id))).toEqual([]);
  } finally {
    if (priorRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = priorRoot;
    await rm(root, { recursive: true, force: true });
  }
}, 200000);

test('composer contract: a ready intake creates one inactive product with its reviewed option tree', async () => {
  registerCatalogMigrationLabRoutes(app, { ...guards, assertInternalUser: req => req.user?.id === actor, productIntakeAiProvider: null });
  const name = `Contract banner ${randomUUID()}`, secret = `private-source-${randomUUID()}`;
  const fact = (value: string) => ({ value, confidence: 95, evidence: [] });
  const [session] = await db.insert(s.productIntakeSessions).values({ organizationId: org, createdByUserId: actor, updatedByUserId: actor,
    status: 'ready_for_draft', sourceType: 'text_description', sourceText: `Custom banner, $2 per square foot. Internal reference: ${secret}.`, aiBriefJson: {
      workflowState: 'REVIEW_READY', source: 'live_ai', overallConfidence: 95, fallbackReason: null,
      productIdentity: { likelyProductName: fact(name), category: fact('Banner'), productType: fact('Roll') },
      materialAnalysis: { detectedMaterialReferences: [], likelyMaterialMatches: [], confidence: 90, evidence: [] },
      sizeBehavior: { behavior: 'custom_dimensions', confidence: 90, evidence: [] }, quantityBehavior: { behavior: 'quantity_based', confidence: 90, evidence: [] },
      pricingAnalysis: { behavior: 'area_based', confidence: 90, evidence: [] }, requiredOptions: [], optionalOptions: [
        { label: 'Grommets', normalizedGroup: 'grommets', required: false, confidence: 90, sampleValues: ['None', 'Corners'], sourcePaths: [], templateMatches: [], evidence: [] },
      ], templateMatches: [], redundantFields: [], sourceEvidence: [], draftWarnings: [], missingDecisions: [],
    } }).returning();
  decide = async () => dispatch('product_intake.create_draft', { sessionId: session.id });
  const review = await reviewed(await conversation(), `Create an inactive draft from ready intake ${session.id}. Do not publish it.`, 'product_intake.create_draft', [], [secret]);
  review.assertReload();
  expect(review.snapshot.input).toEqual({ sessionId: session.id });
  const nodes = review.snapshot.preview.details.configuration.nodes;
  expect(JSON.stringify(nodes)).toContain('Corners');
  const catalog = () => db.select().from(s.products).where(and(eq(s.products.organizationId, org), eq(s.products.name, name)));
  const intake = () => db.select().from(s.productIntakeSessions).where(eq(s.productIntakeSessions.id, session.id));
  expect(await catalog()).toEqual([]); expect(await intake()).toEqual([session]);
  await review.confirm().set(signed()).expect(200); await review.confirm().set(signed()).expect(200);
  const products = await catalog(); expect(products).toHaveLength(1);
  expect(products[0]).toMatchObject({ isActive: false, pbv2ActiveTreeVersionId: null });
  const versions = await db.select().from(s.pbv2TreeVersions).where(eq(s.pbv2TreeVersions.productId, products[0].id));
  expect(versions).toHaveLength(1); expect(versions[0].status).toBe('DRAFT');
  expect(versions[0].treeJson.nodes).toEqual(nodes);
  expect(await intake()).toMatchObject([{ status: 'draft_created', createdProductId: products[0].id, createdPbv2TreeVersionId: versions[0].id }]);
});

test('composer history retains a delivered option label after the native value changes', async () => {
  const [product] = await db.insert(s.products).values({ organizationId: org, name: 'Choice history sign', description: 'Fixture' }).returning();
  const tree = (label: string) => ({ schemaVersion: 2, rootNodeIds: ['sides'], nodes: { sides: { id: 'sides', label: 'Sides', kind: 'question',
    input: { type: 'select', selectionKey: 'sides' }, choices: [{ id: 'double', value: 'double', label }] } } });
  const original = 'Double sided';
  const [version] = await db.insert(s.pbv2TreeVersions).values({ organizationId: org, productId: product.id, schemaVersion: 2, status: 'ACTIVE', treeJson: tree(original) }).returning();
  await db.update(s.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(s.products.id, product.id));
  decide = async ({ observations }) => {
    if (!observations.length) return dispatch('orders.entryChoices', { productId: product.id });
    const choices = observations[0].result?.data as { groups: { choices: { label: string }[] }[] };
    return { kind: 'complete', response: choices.groups[0].choices[0].label };
  };
  const url = await conversation();
  const turn = await request(app).post(`${url}/turns`).set(signed()).send({ context, message: `Show the choices for ${product.id}.`, clientRequestId: randomUUID() }).expect(201);
  expect(turn.body.data.message.content).toBe(original);
  const reload = () => request(app).get(url).set(signed());
  expect((await reload().expect(200)).body.data.messages.at(-1).content).toBe(original);
  const relabel = (label: string) => db.update(s.pbv2TreeVersions).set({ treeJson: tree(label) }).where(eq(s.pbv2TreeVersions.id, version.id));
  await relabel('Changed label');
  const denied = await reload().expect(200);
  expect(denied.text).toContain(original);
  await relabel(original);
  expect((await reload().expect(200)).body.data.messages.at(-1).content).toBe(original);
});

test('ordinary report detail and rename review remain in owned history after demotion', async () => {
  const url=await conversation(), title='Report follow-up';
  const [report]=await db.insert(s.aiReports).values({organizationId:org,ownerUserId:actor,title,dataSnapshotAt:new Date(),definitionJson:{version:'v1',title,audience:'private',timezone:'UTC',dataSnapshotAt:new Date().toISOString(),filters:{},sources:[],sections:[{kind:'kpi_grid',title:'Orders',items:[{label:'Count',value:'3'}]}]}}).returning();
  decide=async({observations})=>observations.length ? {kind:'complete',response:`Report: ${(observations[0].result?.data as {title:string}).title}`} : dispatch('reports.saved_get',{reportId:report.id});
  const answer=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Open this report',clientRequestId:randomUUID()}).expect(201);
  expect(answer.body.data.message.content).toContain(title);
  await request(app).get(url).set(signed()).expect(200);
  decide=async()=>dispatch('reports.saved_update',{reportId:report.id,title:'Renamed from follow-up'});
  const review=await reviewed(url,'Rename that report.','reports.saved_update');review.assertReload();
  const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,actor));
  try {
    await db.update(s.userOrganizations).set({role:'member'}).where(membership);
    const denied=await request(app).get(url).set(signed()).expect(200);expect(denied.text).toContain(title);
  } finally {await db.update(s.userOrganizations).set({role:'admin'}).where(membership);}
  await review.confirm().set(signed()).expect(200);
  expect((await db.select().from(s.aiReports).where(eq(s.aiReports.id,report.id)))[0].title).toBe('Renamed from follow-up');
});

test('ordinary vendor search follow-up retains a delivered historical result', async()=>{
  const url=await conversation(), name=`Vendor ${randomUUID()}`;
  const [vendor]=await db.insert(s.vendors).values({organizationId:org,name}).returning();
  const args={context,message:'Find this supplier',clientRequestId:randomUUID()};
  decide=async({observations})=>observations.length?{kind:'complete',response:(observations[0].result!.data as unknown as {name:string}[])[0].name}:dispatch('vendors.list',{search:name});
  expect((await request(app).post(`${url}/turns`).set(signed()).send(args).expect(201)).body.data.message.content).toBe(name);
  await db.insert(s.vendors).values({organizationId:org,name:name+' other'});
  decide=async()=>({kind:'complete',response:'Follow-up available.'});
  await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Summarize',clientRequestId:randomUUID()}).expect(201);
  await request(app).get(url).set(signed()).expect(200);
  await db.update(s.vendors).set({name:'Changed vendor'}).where(eq(s.vendors.id,vendor.id));
  let calls=0;decide=async()=>{calls++;return {kind:'complete',response:'Unexpected provider call'};};
  const continued=await request(app).post(`${url}/turns`).set(signed()).send({context,message:'Repeat'}).expect(201);
  expect(continued.body.data.message.content).toBe('Unexpected provider call');expect(calls).toBe(1);
  expect((await request(app).get(url).set(signed()).expect(200)).text).toContain(name);
});

test('customer PO comparison, a corrected size and negotiated extended pricing through composer and GO',async()=>{
  const {registerProductRoutes}=await import('../routes/products.routes');
  registerProductRoutes(app,{...guards,requireOrgOwnerAdmin:manager});
  const [customer]=await db.insert(s.customers).values({organizationId:org,companyName:'Brainstorm Print fixture',isTaxExempt:true,creditLimit:'100000',creditLimitConfiguredAt:new Date()}).returning();
  async function product(name:string, formula:string, perSqftCents:number) {
    const [p]=await db.insert(s.products).values({organizationId:org,name,description:'Synthetic pricing',pricingMode:'area',measurementMode:'dimensions_required',pricingEngine:'pricingFormula',pricingFormula:formula,isTaxable:true}).returning();
    const [tree]=await db.insert(s.pbv2TreeVersions).values({organizationId:org,productId:p.id,status:'ACTIVE',schemaVersion:2,
      treeJson:{schemaVersion:2,status:'ACTIVE',rootNodeIds:[],nodes:{},edges:[],meta:{pricingV2:{base:{perSqftCents}}}}}).returning();
    await db.update(s.products).set({pbv2ActiveTreeVersionId:tree.id}).where(eq(s.products.id,p.id));
    return p.id;
  }
  const [contact]=await db.insert(s.customerContacts).values({organizationId:org,customerId:customer.id,firstName:'Order',lastName:'Contact'}).returning();
  const one=await product('Coroplast','q * 8.25',100);
  const two=await product('White iDot film','ceil((((w + .25) * (h + .25)) * q) / 144) * p',199);
  const rush=await product('RUSH','q * 25',100);
  const lines=[{productId:one,quantity:4,width:24,height:36,description:'2 versions, two each',poLine:{number:1,description:'faces',width:24,height:36,quantity:4,price:{basis:'unit',amountCents:1100}}},
    {productId:two,quantity:18,width:24,height:36,description:'2 versions at one, 2 at eight',poLine:{number:2,description:'film',width:24,height:36,quantity:18,price:{basis:'extended',amountCents:9352}}},
    {productId:rush,quantity:1,width:1,height:1,poLine:{number:3,description:'rush',quantity:1,price:{basis:'extended',amountCents:2500}}}];
  const header={customerId:customer.id,poNumber:'153252',dueDate:'2026-12-10',label:'Fixture job'};
  const input={requestId:randomUUID(),header,lines,routeAfterSave:'save_only',printedTotalCents:16250,acceptHeaderDifference:true};
  const url=await conversation();
  const send=(message:string)=>request(app).post(url+'/turns').set(signed()).send({context,message,clientRequestId:randomUUID()}).expect(201);
  decide=async ({observations})=>{
    if(!observations.length) return dispatch('products.list_catalog',{activeOnly:true});
    const catalog=JSON.stringify(observations[0].result?.data);
    return {kind:'complete',response:[one,two,rush].every(id=>catalog.includes(id))?'Matched Coroplast, iDot and RUSH.':'Missing catalog matches.'};
  };
  expect((await send('Look up the named stock, including WHITE IDOT.')).body.data.message.content).toContain('Matched Coroplast');
  const reports: any[]=[];
  decide=async({observations})=>{
    if(!observations.length) return dispatch('orders.createConfigured',input);
    if(observations.length===1) {
      expect(observations[0]).toMatchObject({status:'rejected'});
      return dispatch('orders.compareCustomerPrices',{header:{...header,contactId:contact.id},lines,printedTotalCents:16250});
    }
    const report=observations[1].result?.data as any;
    if(observations.length===2)return dispatch('orders.createConfigured',{...input,lines:lines.map((line,i)=>i>1?line:{
      ...line,resolution:{basis:'customer',comparison:report.lines[i].revision,reason:'Use their pricing before comparison'},
    })});
    expect(observations[2]).toMatchObject({status:'rejected'});
    reports.push(report);
    return {kind:'complete',response:'Line 2 differs by '+report.lines[1].differenceCents+' cents. Which price should we use?'};
  };
  const first=await send('Enter this customer PO. The two-cent header discrepancy is fine.');
  expect(first.body.data.message.content).toContain('12538');
  expect(first.body.data.message.structuredCards).toContainEqual(expect.objectContaining({kind:'notice',title:'Customer PO line 2 price comparison',body:expect.stringContaining('$125.38 higher')}));
  expect(first.body.data.message.structuredCards).toContainEqual(expect.objectContaining({body:expect.stringContaining('$1.99/sq ft')}));
  expect(first.body.data.message.structuredCards.some((c:any)=>c.kind==='action_proposal')).toBe(false);
  expect(reports[0].header).toMatchObject({sumCents:16252,differenceCents:2});
  expect(reports[0].lines.map((l:any)=>l.differenceCents)).toEqual([-1100,12538,0]);
  const resolutions=()=>lines.map((line,i)=>i<2?{...line,resolution:{basis:'customer',reason:'Staff confirmed negotiated PO price after comparison'}}:line);
  decide=async()=>dispatch('orders.createConfigured',{...input,lines:resolutions()});
  decide=async({observations})=>observations.length
    ? (expect(observations[0]).toMatchObject({status:'rejected',warning:expect.stringContaining('header difference')}),{kind:'complete',response:'The printed header is two cents lower.'})
    : dispatch('orders.createConfigured',{...input,acceptHeaderDifference:false,lines:resolutions()});
  expect((await send('Which header amount was printed?')).body.data.message.content).toContain('two cents');
  decide=async()=>dispatch('orders.createConfigured',{...input,lines:resolutions()});
  const old=await reviewed(url,'These prices are negotiated. Use the PO amounts.','orders.createConfigured');
  lines[1].width=11;lines[1].height=17;
  const missingFile=randomUUID(), attached=randomUUID();
  await db.insert(s.fileRecords).values({id:missingFile,organizationId:org,originalFilename:'late-art.pdf',mimeType:'application/pdf',sizeBytes:100,lifecycleState:'stored_hot',createdByUserId:actor});
  await db.insert(s.aiMessageAttachments).values({id:attached,orgId:org,conversationId:url.split('/').pop()!,uploadedByUserId:actor,fileRecordId:missingFile,originalFilename:'late-art.pdf',mimeType:'application/pdf',sizeBytes:100});
  decide=async({observations,conversationMessages})=>{
    expect(JSON.stringify(conversationMessages)).toContain('2 versions at one, 2 at eight');
    if(!observations.length)return dispatch('artwork.pdfDimensions',{source:{attachmentId:attached}});
    if(observations.length===1){
      expect(observations[0]).toMatchObject({toolName:'artwork.pdfDimensions',status:'succeeded',result:{data:{pages:[],errorCode:expect.stringMatching(/^(UNAVAILABLE|READ_FAILED)$/)}}});
      return dispatch('orders.compareCustomerPrices',{header,lines:[{...lines[1],uploads:[{uploadId:randomUUID(),role:'artwork',productionQuantity:null,productionGroupId:null}]}]});
    }
    const line=(observations[1].result?.data as any).lines[0];reports.push(line);
    return {kind:'complete',response:'At the corrected size PH prices the film at '+line.catalogTotalCents+' cents.'};
  };
  const corrected=await request(app).post(url+'/turns').set(signed()).send({context,message:'Use 11 by 17 for the film. How do the numbers work out?',attachmentIds:[attached],clientRequestId:randomUUID()}).expect(201);
  expect(corrected.body.data.message.content).toContain('4975');
  expect(reports[1]).toMatchObject({source:{width:24,height:36},dimensions:{widthIn:11,heightIn:17},differenceCents:-4377,
    calculation:{finishedSqFtTotal:23.375,rounding:{result:25},inputs:{p:1.99},optionsCents:0}});
  expect([400,409]).toContain((await old.confirm().set(signed())).status);
  decide=async({observations})=>{
    if(!observations.length) return dispatch('orders.pendingEntry',{});
    const entry=observations[0].result?.data as any;
    if(observations.length===1) {
      expect(entry).toMatchObject({status:'compared',header:{customerId:customer.id,contactId:contact.id},printedTotalCents:16250});
      expect(entry.comparisons.map((c:any)=>c.status)).toEqual(['unchanged','unchanged','unchanged']);
      expect(entry.lines[1]).toMatchObject({width:11,height:17,quantity:18,poLine:{width:24,height:36}});
      return dispatch('orders.compareCustomerPrices',{header:entry.header,lines:entry.lines.map((l:any)=>l.poLine.number===1?
        {...l,resolution:{basis:'customer',reason:'Staff chose $44 for the board'}}:l),alternativesForLine:2,printedTotalCents:entry.printedTotalCents});
    }
    const prices=(observations[1].result?.data as any).alternatives;
    return {kind:'complete',response:'At 11 × 17: $'+(prices.withCatalogCents/100).toFixed(2)+' catalog, $'+(prices.withCustomerCents/100).toFixed(2)+' customer.'};
  };
  expect((await send('Give me the short version at both iDot prices.')).body.data.message.content).toBe('At 11 × 17: $118.75 catalog, $162.52 customer.');
  const createFromComparison:Decide=async({observations})=>{
    if(!observations.length) return dispatch('orders.pendingEntry',{});
    const entry=observations[0].result?.data as any;
    return dispatch('orders.createConfigured',{requestId:input.requestId,header:entry.header,printedTotalCents:entry.printedTotalCents,acceptHeaderDifference:true,
      lines:entry.lines.map((l:any)=>l.poLine.number===3 ? l : {...l,resolution:{basis:'customer',reason:'Staff confirmed negotiated customer line amounts'}})});
  };
  decide=async ctx=>{
    if(!ctx.observations.length) return dispatch('orders.createConfigured',{...input,header:{...header,shippingGuess:'unknown'},
      lines:lines.map((l,i)=>i===1?{...l,resolution:{basis:'customer',reason:'Staff chose line prices',comparison:'short'}}:l)});
    expect(ctx.observations[0]).toMatchObject({status:'rejected',inputIssues:expect.arrayContaining([
      expect.objectContaining({path:expect.stringContaining('header')}),expect.objectContaining({path:expect.stringContaining('comparison')})])});
    return createFromComparison({...ctx,observations:ctx.observations.slice(1)});
  };
  const beforePriceChange=await reviewed(url,'Use the customer’s pricing for each line.','orders.createConfigured');
  expect(beforePriceChange.snapshot.preview.details.lines.map((l:any)=>l.totalCents)).toEqual([4400,9352,2500]);
  expect(presentNativeReview('orders.createConfigured',beforePriceChange.snapshot)).toMatchObject({title:'Create order for Brainstorm Print fixture · PO 153252',
    fields:expect.arrayContaining([{label:'Printed PO total',value:'$162.50'},{label:'Order total',value:'$162.52'}]),
    lines:expect.arrayContaining([expect.objectContaining({name:'White iDot film',fields:expect.arrayContaining([{label:'Finished size',value:'11 × 17 in'}])})])});
  // An actual catalog edit affects only its own line. The old GO and an attempt to reuse its resolution fail.
  await db.update(s.products).set({pricingFormula:'q * 8'}).where(eq(s.products.id,one));
  await beforePriceChange.confirm().set(signed()).expect(409);
  decide=async({observations})=>{
    if(!observations.length) return dispatch('orders.createConfigured',{...input,lines:resolutions()});
    if(observations.length===1) {
      expect(observations[0]).toMatchObject({status:'rejected',warning:expect.stringContaining('PO line 1 (Coroplast)')});
      return dispatch('orders.pendingEntry',{});
    }
    const entry=observations[1].result?.data as any;
    if(observations.length===2) {
      expect(entry.comparisons.map((c:any)=>c.status)).toEqual(['recompare','unchanged','unchanged']);
      expect(entry.comparisons[0]).toMatchObject({previousCatalogCents:3300,catalogTotalCents:3200,customerTotalCents:4400});
      expect(entry.lines[0].resolution).toBeUndefined();
      expect(entry.lines[1].resolution).toMatchObject({basis:'customer'});
      return dispatch('orders.compareCustomerPrices',{header:entry.header,lines:[entry.lines[0]]});
    }
    return {kind:'complete',response:'Coroplast now costs $32 catalog. The customer line is $44. Keep $44?'};
  };
  expect((await send('Check that the prices are current.')).body.data.message.content).toContain('Coroplast now costs $32');
  decide=createFromComparison;
  const revised=await reviewed(url,'Yes, keep the customer prices.','orders.createConfigured');
  revised.assertReload();
  expect(revised.snapshot.preview.summary).toContain("PO line 2: negotiated $93.52");
  expect(revised.snapshot.preview.details.lines.map((l:any)=>l.totalCents)).toEqual([4400,9352,2500]);
  await old.confirm().set(signed()).expect(409);
  const lookup=()=>db.select().from(s.orders).where(and(eq(s.orders.organizationId,org),eq(s.orders.poNumber,header.poNumber)));
  expect(await lookup()).toHaveLength(0);
  const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,actor));
  await db.update(s.userOrganizations).set({role:'member'}).where(membership);
  try { expect([403,404,409]).toContain((await revised.confirm().set(signed())).status);expect(await lookup()).toHaveLength(0); }
  finally { await db.update(s.userOrganizations).set({role:'admin'}).where(membership); }
  for(const attempt of [1,2]){
    const confirmed=await revised.confirm().set(signed());
    expect({attempt,status:confirmed.status,error:confirmed.body.error?.code}).toEqual({attempt,status:200,error:undefined});
  }
  const orders=await lookup();expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({total:'162.52',shippingMethod:'ship',shippingMode:'single_shipment'});
  const saved=await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.orderId,orders[0].id));
  expect(saved.find(l=>l.productId===two)).toMatchObject({quantity:18,overrideByUserId:actor,overrideReason:expect.stringContaining('negotiated'),overridePriceCents:9352,unitPrice:'5.20',totalPrice:'93.52',specsJson:{assistantOverrideReason:expect.stringContaining('confirmed')}});
  expect(Number(saved.find(l=>l.productId===one)?.width)).toBe(24);
  expect(Number(saved.find(l=>l.productId===two)?.width)).toBe(11);
  expect(Number(saved.find(l=>l.productId===two)?.height)).toBe(17);
  decide=async ({observations})=> observations.length
    ? {kind:'complete',response:String((observations[0].result?.data as {status:string}).status)}
    : dispatch('orders.pendingEntry',{});
  expect((await send('Check the saved order status.')).body.data.message.content).toBe('completed');
},120000);

test('conversation artwork geometry measures image-only pages and enforces the active document and owner',async()=>{
  const url=await conversation(), conversationId=url.split('/').pop()!;
  const pdf=await PDFDocument.create();
  const image=await pdf.embedPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kK6cAAAAASUVORK5CYII=');
  const first=pdf.addPage([864,1296]);first.setTrimBox(0,0,792,1224);first.setBleedBox(0,0,810,1242);first.drawImage(image);
  pdf.addPage([1728,2592]).drawImage(image);
  const bytes=Buffer.from(await pdf.save()), fileId=randomUUID(), sourceId=randomUUID(), key=randomUUID()+'.pdf';
  const prior=process.env.FILE_STORAGE_ROOT,root=await mkdtemp(path.join(tmpdir(),'ph-geometry-'));
  process.env.FILE_STORAGE_ROOT=root;
  try{
    await writeFile(path.join(root,key),bytes);
    const [provider]=await db.insert(s.storageProviderConfigs).values({organizationId:org,providerType:'local_filesystem',role:'canonical',status:'validated',displayName:'Geometry fixture',configJson:{}}).returning();
    await db.insert(s.fileRecords).values({id:fileId,organizationId:org,originalFilename:'unverified-99x99.pdf',mimeType:'application/pdf',sizeBytes:bytes.length,checksum:createHash('sha256').update(bytes).digest('hex'),lifecycleState:'stored_hot',createdByUserId:actor});
    await db.insert(s.storagePlacements).values({fileRecordId:fileId,providerConfigId:provider.id,localPathRef:key,sizeBytes:bytes.length});
    await db.insert(s.aiMessageAttachments).values({id:sourceId,orgId:org,conversationId,uploadedByUserId:actor,fileRecordId:fileId,originalFilename:'unverified-99x99.pdf',mimeType:'application/pdf',sizeBytes:bytes.length});
    decide=async({activeAttachmentIds,observations})=>{
      if(!observations.length) return dispatch('artwork.pdfDimensions',{source:{attachmentId:activeAttachmentIds?.[0]}});
      expect(observations[0].result?.data).toMatchObject({pageCount:2,uniformPageSize:false,pages:[
        {sourceBox:'TrimBox',widthInches:11,heightInches:17,boxes:{MediaBox:{widthInches:12,heightInches:18},BleedBox:{widthInches:11.25,heightInches:17.25}}},
        {sourceBox:'MediaBox',widthInches:24,heightInches:36}]});
      return {kind:'complete',response:'First page trims to 11 by 17 inches. The second page is 24 by 36 inches.'};
    };
    const turn=await request(app).post(url+'/turns').set(signed()).send({context,message:'What are the measured page sizes?',attachmentIds:[sourceId],clientRequestId:randomUUID()}).expect(201);
    expect(turn.body.data.message.content).toContain('First page trims');
    const {inspectConversationPdf}=await import('../services/artwork/ArtworkPdfSizeService');
    expect(await inspectConversationPdf({organizationId:org,userId:secondActor,conversationId},sourceId)).toMatchObject({status:'unavailable',pages:[]});
    expect(await inspectConversationPdf({organizationId:other,userId:actor,conversationId},sourceId)).toMatchObject({status:'unavailable',pages:[]});
  }finally{if(prior===undefined)delete process.env.FILE_STORAGE_ROOT;else process.env.FILE_STORAGE_ROOT=prior;await rm(root,{recursive:true,force:true});}
});

(process.env.PH_TEST_EXIFTOOL === "1" ? test : test.skip)('ordinary composer reads physical sizes from uploaded JPEG and TIFF originals, including a follow-up', async () => {
  const url = await conversation();
  const root = await mkdtemp(path.join(tmpdir(), "ph-raster-chat-"));
  const priorRoot = process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT = root;
  try {
    const [provider] = await db.insert(s.storageProviderConfigs).values({
      organizationId: org, providerType: "local_filesystem", role: "canonical",
      displayName: "Raster fixture", status: "validated", configJson: {},
    }).returning();
    await db.insert(s.organizationStorageProfiles).values({
      organizationId: org, mode: "titan_managed", status: "active", primaryProviderConfigId: provider.id, intakeProviderConfigId: provider.id,
    }).onConflictDoUpdate({ target: s.organizationStorageProfiles.organizationId, set: { primaryProviderConfigId: provider.id, intakeProviderConfigId: provider.id } });

    const raster = () => sharp({ create: { width: 600, height: 900, channels: 3, background: "#abc" } });
    const originals = [
      { filename: "original.jpeg", contentType: "image/jpeg", bytes: await raster().jpeg().withMetadata({ density: 300 }).toBuffer(), width: 2, height: 3 },
      { filename: "rotated.tiff", contentType: "image/tiff", bytes: await raster().withMetadata({ orientation: 6 }).tiff({ xres: 300 / 25.4, yres: 150 / 25.4, resolutionUnit: "inch" }).toBuffer(), width: 6, height: 2 },
    ];
    const attachmentIds: string[] = [];
    for (const { filename, contentType, bytes } of originals) {
      const upload = await request(app).post(url + "/attachments").set(signed()).attach("file", bytes, { filename, contentType }).expect(201);
      expect(upload.body.data).toMatchObject({ fileName: filename, mimeType: contentType, sizeBytes: bytes.length });
      attachmentIds.push(upload.body.data.id as string);
    }

    let previousAnalyses: unknown[] = [];
    decide = async ({ activeAttachmentIds, observations }) => {
      expect(activeAttachmentIds).toEqual(attachmentIds);
      if (!observations.length) {
        return { kind: "call_tools", calls: attachmentIds.map(attachmentId => ({
          toolName: "application.dispatch", arguments: { operation: "attachments.inspect", arguments: { attachmentId } },
        })) };
      }
      const analyses = observations.map((observation, index) => {
        const original = originals[index];
        expect(observation).toMatchObject({ status: "succeeded", result: { data: {
          fileName: original.filename, visualInspectionPerformed: false,
          sizeAnalysis: { status: "succeeded", effectiveWidthInches: original.width, effectiveHeightInches: original.height },
        } } });
        return (observation.result!.data as { sizeAnalysis: unknown }).sizeAnalysis;
      });
      if (previousAnalyses.length) expect(analyses).toEqual(previousAnalyses);
      previousAnalyses = analyses;
      return { kind: "complete", response: "The JPEG measures 2 × 3 inches and the oriented TIFF measures 6 × 2 inches." };
    };
    for (const [message, attachments] of [["What sizes are these originals?", attachmentIds], ["What was the TIFF size again?", []]] as const) {
      const result = await request(app).post(url + "/turns").set(signed()).send({ context, message, attachmentIds: attachments, clientRequestId: randomUUID() }).expect(201);
      expect(result.body.data.message.content).toContain("oriented TIFF measures 6 × 2 inches");
    }
  } finally {
    if (priorRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = priorRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test('ordinary material review retains the confirmation after cancellation and reports exactly what GO saves', async () => {
  const url = await conversation();
  const [vendor] = await db.insert(s.vendors).values({organizationId:org, name:'Fixture Film Supply'}).returning();
  const root = await mkdtemp(path.join(tmpdir(),'ph-material-review-'));
  const originalRoot = process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT = root;
  const productUrl = 'https://catalog.example.com/products/window-film';
  const readPage = jest.spyOn(PublicWebResearchClient.prototype,'open').mockRejectedValue(new Error('Public page requires authentication (HTTP 401).'));
  try {
    const [local] = await db.insert(s.storageProviderConfigs).values({organizationId:org,providerType:'local_filesystem',role:'canonical',displayName:'Material fixture',status:'validated',configJson:{}}).returning();
    await db.insert(s.organizationStorageProfiles).values({organizationId:org, mode:'titan_managed', status:'active', primaryProviderConfigId:local.id,intakeProviderConfigId:local.id})
      .onConflictDoUpdate({target:s.organizationStorageProfiles.organizationId,set:{primaryProviderConfigId:local.id,intakeProviderConfigId:local.id}});
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Vendor order confirmation\nBL-PP541507030 Window film\n54 in x 150 ft\n2 rolls @ $238 each', {x:40,y:700,size:12});
    const upload = await request(app).post(url+'/attachments').set(signed()).attach('file',Buffer.from(await pdf.save()),{filename:'Vendor confirmation.pdf',contentType:'application/pdf'}).expect(201);
    const attachmentId = upload.body.data.id;
    decide = async ({observations}) => observations.length ? dispatch('purchase_orders.create',{body:{vendorId:vendor.id,issueDate:'2026-12-09',lineItems:[{description:'Window film',vendorSku:'BL-PP541507030',quantityOrdered:'2',unitCost:'238'}]}}) : dispatch('attachments.inspect',{attachmentId});
    const po = await reviewed(url,'Prepare this purchase order dated December 9','purchase_orders.create',[attachmentId]);
    await request(app).post('/api/assistant/plans/'+po.planId+'/cancel').set(signed()).send({expectedPlanVersion:po.version}).expect(200);
    const material = {name:'Precision perforated window film',sku:'SHOP-FILM-54',vendorSku:'BL-PP541507030',preferredVendorId:vendor.id,preferredVendorName:vendor.name,
      type:'roll',materialForm:'roll',width:54,rollLengthFt:150,inventoryUnit:'square_foot',consumptionUnit:'square_foot',vendorCostUnit:'roll',
      inventoryUnitsPerPurchaseUnit:675,costPerRoll:238,vendorCostPerUnit:238,costPerUnit:238/675,stockQuantity:0,vendorProductUrl:productUrl};
    const product = await db.insert(s.products).values({organizationId:org,name:'Eligible but unselected',description:'test'}).returning();
    let inspectedText = '';
    decide = async ({toolCatalog,observations,activeAttachmentIds}) => {
      expect(activeAttachmentIds).toEqual([attachmentId]);
      expect(toolCatalog.map(t=>t.name)).toContain('web.open');
      switch (observations.length) {
        case 0: return {kind:'call_tools',calls:[{toolName:'web.open',arguments:{url:productUrl}}]};
        case 1:
          expect(observations[0]).toMatchObject({status:'rejected',warning:expect.stringContaining('401')});
          return dispatch('attachments.inspect',{attachmentId});
        case 2:
          inspectedText = JSON.stringify(observations[1].result?.data);
          return dispatch('materials.list',{search:material.vendorSku,includeInactive:true});
        case 3: return dispatch('materials.list',{search:material.name,includeInactive:true});
        default:
          expect(observations.slice(2).map(o=>o.result?.data)).toEqual([{materials:[]},{materials:[]}]);
          return dispatch('materials.create',{material});
      }
    };
    const pending=await reviewed(url,'Add the film as SHOP-FILM-54. Product link: '+productUrl,'materials.create');
    expect(inspectedText).toContain('BL-PP541507030');
    expect(inspectedText).toContain('2 rolls @ $238');
    expect(readPage).toHaveBeenCalledTimes(1);
    pending.assertReload();
    expect(pending.preparedReview).toMatchObject({operation:'materials.create',input:pending.snapshot.input,details:pending.snapshot.preview.details});
    const review=presentNativeReview('materials.create',pending.snapshot)!;
    expect(Object.fromEntries(review.fields.map(f=>[f.label,f.value]))).toMatchObject({
      'Internal SKU':material.sku,'Vendor SKU':material.vendorSku,'Preferred vendor ID':vendor.id,'Width':'54 in','Roll length':'150 ft',
      'Purchase cost':'$238.00 per roll','Inventory cost':'$0.3526 per sq ft','Opening stock':'0 sq ft',
      'Conversion':'675 sq ft per roll','Product links':'None','Source URL':productUrl});
    const rows=()=>db.select().from(s.materials).where(and(eq(s.materials.organizationId,org),eq(s.materials.sku,material.sku)));
    const describe = async (status:string, expectedReview=review) => {
      decide=async ({trustedObservations})=>{
        expect(trustedObservations).toContainEqual(expect.objectContaining({toolName:'materials.create.saved_review',data:{status,title:expectedReview.title,fields:expectedReview.fields,effects:expectedReview.effects}}));
        return {kind:'complete',response:'The saved review is '+status+' with $238.00 per roll and zero opening stock.'};
      };
      const result=await request(app).post(url+'/turns').set(signed()).send({context,message:'Show me what you want to enter.',clientRequestId:randomUUID()}).expect(201);
      expect(result.body.data.message.content).toContain('saved review is '+status);
      expect(result.body.data.message.structuredCards).toHaveLength(0);
    };
    await describe('awaiting_confirmation');
    expect(await rows()).toHaveLength(0);
    const plans = () => db.select().from(s.aiExecutionPlans).where(eq(s.aiExecutionPlans.conversationId,url.split('/').pop()!));
    expect(await plans()).toHaveLength(2);
    const now = new Date();
    const expiration = (await plans()).find(plan => plan.id === pending.planId)!.expiresAt;
    await db.update(s.aiExecutionPlans).set({expiresAt:new Date(now.getTime()-60_000)}).where(eq(s.aiExecutionPlans.id,pending.planId));
    await describe('expired');
    await db.update(s.aiExecutionPlans).set({expiresAt:expiration}).where(eq(s.aiExecutionPlans.id,pending.planId));
    expect(await plans()).toHaveLength(2);
    expect(await rows()).toHaveLength(0);
    const goResponse = await pending.confirm().set(signed()).expect(200);
    await describe('succeeded');
    const [saved]=await rows();
    expect(saved).toMatchObject({sku:material.sku,vendorSku:material.vendorSku,preferredVendorId:vendor.id,stockQuantity:'0.000000',costPerUnit:'0.3526',
      vendorCostPerUnit:'238.0000',inventoryUnitsPerPurchaseUnit:'675.000000',vendorProductUrl:productUrl});
    const [storedReceipt] = await db.select({ result: s.aiIdempotencyRecords.resultSummary }).from(s.aiIdempotencyRecords).where(and(
      eq(s.aiIdempotencyRecords.orgId, org), eq(s.aiIdempotencyRecords.actorUserId, actor),
      eq(s.aiIdempotencyRecords.planId, pending.planId), eq(s.aiIdempotencyRecords.status, 'completed')));
    const reopened = await request(app).get(url + '/plans').set(signed()).expect(200);
    const restoredPlan = reopened.body.data.find((plan: { id: string }) => plan.id === pending.planId);
    const status = await request(app).get(`/api/assistant/plans/${pending.planId}/status`).set(signed()).expect(200);
    const materialReceipt = { status: 'succeeded', details: { material: {
      id: saved.id, name: material.name, sku: material.sku, created: true,
    } } };
    expect({
      go: goResponse.body.data.result,
      persisted: storedReceipt?.result,
      reopened: restoredPlan?.executionResult,
      status: status.body.data.executionResult,
    }).toMatchObject({ go: materialReceipt, persisted: materialReceipt, reopened: materialReceipt, status: materialReceipt });
    if (process.env.PH_CAPTURE_SYNTHETIC_MATERIAL_GO === '1') {
      await writeFile(path.join(process.cwd(), 'node_modules/.cache/material-go-trace.json'), JSON.stringify({
        go: goResponse.body.data.result, reopened: restoredPlan.executionResult,
      }));
    }
    expect(await db.select().from(s.materialProductLinks).where(eq(s.materialProductLinks.materialId,saved.id))).toHaveLength(0);
    decide=async ({observations})=>{
      if(!observations.length) return dispatch('materials.list',{search:material.vendorSku});
      expect(observations[0].result?.data).toMatchObject({materials:[{id:saved.id,sku:material.sku,vendorSku:material.vendorSku}]});
      return dispatch('materials.create',{material:{...material,name:'Explicit link variant',sku:'SHOP-FILM-OTHER',linkedProductIds:[product[0].id]}});
    };
    const explicit=await reviewed(url,'Prepare a separate material with the selected product','materials.create');
    expect(explicit.snapshot.preview.details.links.linkedProductIds).toEqual([product[0].id]);
    await explicit.confirm().set(signed()).expect(200);
    const [linked]=await db.select().from(s.materials).where(and(eq(s.materials.organizationId,org),eq(s.materials.sku,'SHOP-FILM-OTHER')));
    expect(await db.select().from(s.materialProductLinks).where(eq(s.materialProductLinks.materialId,linked.id))).toMatchObject([{productId:product[0].id}]);
    decide=async () => dispatch('materials.create',{material:{...material,name:'Cancelled film',sku:'CANCELLED-FILM'}});
    const cancelled=await reviewed(url,'Prepare a different material','materials.create');
    await request(app).post('/api/assistant/plans/'+cancelled.planId+'/cancel').set(signed()).send({expectedPlanVersion:cancelled.version}).expect(200);
    await describe('cancelled',presentNativeReview('materials.create',cancelled.snapshot)!);
    expect(await db.select().from(s.materials).where(and(eq(s.materials.organizationId,org),eq(s.materials.sku,'CANCELLED-FILM')))).toHaveLength(0);
  } finally {
    readPage.mockRestore();
    if(originalRoot===undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT=originalRoot;
    await rm(root,{recursive:true,force:true});
  }
});

test('ordinary public URL research separates Grimco confirmation evidence from the public family page', async () => {
  const url = await conversation();
  const root = await mkdtemp(path.join(tmpdir(), 'ph-public-product-'));
  const originalRoot = process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT = root;
  const productUrl = 'https://www.grimco.com/catalog/products/briteline7030precisionperf';
  const pageText = 'Briteline Precision Perf family. Available widths: 54 and 60 inches. Perforation pattern: 70/30.';
  const readPage = jest.spyOn(PublicWebResearchClient.prototype, 'open')
    .mockResolvedValueOnce({url:productUrl, domain:'www.grimco.com', title:'Briteline Precision Perf', contentType:'text/html', text:pageText, truncated:false, redirects:0})
    .mockRejectedValueOnce(new Error('Public page denied unauthenticated access (HTTP 403).'));
  try {
    const [local] = await db.insert(s.storageProviderConfigs).values({organizationId:org, providerType:'local_filesystem', role:'canonical', displayName:'Public research fixture', status:'validated',configJson:{}}).returning();
    await db.insert(s.organizationStorageProfiles).values({organizationId:org, mode:'titan_managed', status:'active', primaryProviderConfigId:local.id,intakeProviderConfigId:local.id})
      .onConflictDoUpdate({target:s.organizationStorageProfiles.organizationId,set:{primaryProviderConfigId:local.id,intakeProviderConfigId:local.id}});
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Vendor order confirmation\nSKU BL-PP541507030\n54 in x 150 ft\n2 rolls @ $238 each', {x:40,y:700,size:12});
    const file = await request(app).post(url+'/attachments').set(signed()).attach('file',Buffer.from(await pdf.save()),{filename:'Fixture confirmation.pdf',contentType:'application/pdf'}).expect(201);
    const attachmentId = file.body.data.id;
    decide = async ({observations,toolCatalog,activeAttachmentIds}) => {
      expect(activeAttachmentIds).toEqual([attachmentId]);
      if (observations.length === 0) return dispatch('attachments.inspect',{attachmentId});
      if (observations.length === 1) {
        expect(JSON.stringify(observations[0].result?.data)).toContain('BL-PP541507030');
        expect(JSON.stringify(observations[0].result?.data)).toContain('54 in x 150 ft');
        expect(JSON.stringify(observations[0].result?.data)).toContain('$238');
        expect(toolCatalog.some(tool => tool.name === 'web.open')).toBe(true);
        return {kind:'call_tools',calls:[{toolName:'web.open',arguments:{url:productUrl}}]};
      }
      expect(observations[1].result?.data).toMatchObject({url:productUrl,text:pageText});
      expect(JSON.stringify(observations[1].result?.data)).not.toMatch(/\$238|150 ft|BL-PP541507030/);
      return {kind:'complete',response:'The public family page lists 54- and 60-inch widths and a 70/30 pattern. The confirmation identifies BL-PP541507030 as a 54 in × 150 ft roll at $238 each. The public page did not verify that SKU or price.'};
    };
    const turn = await request(app).post(url+'/turns').set(signed()).send({context, message:'What roll sizes and specifications are listed? '+productUrl,attachmentIds:[attachmentId],clientRequestId:randomUUID()}).expect(201);
    expect(turn.body.data.message).toMatchObject({content:expect.stringContaining('54 in × 150 ft roll at $238 each'),structuredCards:[{kind:'public_web_sources',sources:[{label:'Briteline Precision Perf',href:productUrl}]}]});
    const reloaded = await request(app).get(url).set(signed()).expect(200);
    expect(reloaded.body.data.messages.at(-1).structuredCards).toEqual(turn.body.data.message.structuredCards);
    decide = async ({observations}) => {
      if (!observations.length) return {kind:'call_tools',calls:[{toolName:'web.open',arguments:{url:productUrl}}]};
      expect(observations[0]).toMatchObject({toolName:'web.open',status:'rejected',warning:expect.stringContaining('403')});
      return {kind:'complete',response:'Grimco denied unauthenticated access. The confirmation remains the source for the 54 in × 150 ft roll and $238 purchase cost.'};
    };
    const blocked = await request(app).post(url+'/turns').set(signed()).send({context,message:'Can you verify those specifications at the public link?',clientRequestId:randomUUID()}).expect(201);
    expect(blocked.body.data.message).toMatchObject({content:expect.stringContaining('denied unauthenticated access'),structuredCards:[]});
    expect(readPage).toHaveBeenCalledTimes(2);
    expect(await db.select({id:s.aiExecutionPlans.id}).from(s.aiExecutionPlans).where(eq(s.aiExecutionPlans.conversationId,url.split('/').pop()!))).toHaveLength(0);
  } finally {
    readPage.mockRestore();
    if (originalRoot===undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = originalRoot;
    await rm(root,{recursive:true,force:true});
  }
});

test('ordinary no-URL research finds and reads a public source without sending private order context or writing a proposal', async () => {
  const url = await conversation();
  const manufacturerPage = 'https://manufacturer.example/products/hx-17';
  const terms = 'Aster HX-17 reflective film specifications';
  const privateName = 'Fixture Confidential Signs';
  const privateReference = 'SHOP-PO-45621';
  const privatePrice = '$251.37';
  const privateId = randomUUID();
  const initialPrompt = 'Customer: '+privateName+'\nPO: '+privateReference+'\nOrder record ID: '+privateId+'\nNegotiated price: '+privatePrice+'\nMaterial: Aster HX-17 reflective film.';
  const tables = async () => ({
    materials: await db.$count(s.materials,eq(s.materials.organizationId,org)),
    orders: await db.$count(s.orders,eq(s.orders.organizationId,org)),
    plans: await db.$count(s.aiExecutionPlans,eq(s.aiExecutionPlans.conversationId,url.split('/').pop()!)),
  });
  const before = await tables();
  decide = async () => ({kind:'complete',response:'I have the order context.'});
  await request(app).post(url+'/turns').set(signed()).send({context,message:initialPrompt,clientRequestId:randomUUID()}).expect(201);
  const originalKey = process.env.PUBLIC_WEB_SEARCH_API_KEY;
  process.env.PUBLIC_WEB_SEARCH_API_KEY = 'fixture-key';
  const search = jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({web:{results:[{
    title:'Aster HX-17 technical information',url:manufacturerPage,description:'Aster reflective product range. See the product page for specifications.',
  }]}}),{status:200}));
  const pageText = 'HX-17 is a 4-mil reflective film sold in 24-in rolls. Published service life: three years.';
  const readPage = jest.spyOn(PublicWebResearchClient.prototype,'open').mockResolvedValue({
    url:manufacturerPage,title:'Aster HX-17 technical information',domain:'manufacturer.example',contentType:'text/html',text:pageText,truncated:false,redirects:0,
  });
  const callWeb = (toolName:string,args:Record<string,unknown>) => ({kind:'call_tools',calls:[{toolName,arguments:args}]});
  try {
    decide = async ({toolCatalog,observations,conversationMessages}) => {
      expect(conversationMessages).toContainEqual(expect.objectContaining({role:'user',content:initialPrompt}));
      switch (observations.length) {
        case 0:
          expect(toolCatalog.map(tool => tool.name)).toEqual(expect.arrayContaining(['web.search','web.open']));
          return callWeb('web.open',{url:manufacturerPage});
        case 1:
          expect(observations[0]).toMatchObject({status:'rejected'});
          return {kind:'call_tools',calls:[privateName,privateReference,privatePrice,privateId].map(query=>({toolName:'web.search',arguments:{query}}))};
        case 5:
          expect(observations.slice(1).map(observation=>observation.status)).toEqual(['rejected','rejected','rejected','rejected']);
          return callWeb('web.search',{query:terms});
        case 6:
          expect(observations[5].result?.data).toMatchObject({results:[{url:manufacturerPage}]});
          expect(JSON.stringify(observations[5].result?.data)).not.toContain('4-mil');
          return callWeb('web.open',{url:manufacturerPage});
        default:
          expect(observations[6].result?.data).toMatchObject({url:manufacturerPage,text:pageText});
          return {kind:'complete',response:'Aster lists HX-17 as a 4-mil film in 24-in rolls with a three-year service life. The page does not state a roll length.'};
      }
    };
    const result = await request(app).post(url+'/turns').set(signed()).send({context,message:'Find the manufacturer or vendor specs for this material.',clientRequestId:randomUUID()}).expect(201);
    expect(result.body.data.message).toMatchObject({content:expect.stringContaining('4-mil film in 24-in rolls with a three-year service life'),
      structuredCards:[{kind:'public_web_sources',sources:[{label:'Aster HX-17 technical information',href:manufacturerPage}]}]});
    expect(search).toHaveBeenCalledTimes(1);
    expect(new URL(String(search.mock.calls[0][0])).searchParams.get('q')).toBe(terms);
    expect(readPage.mock.calls).toEqual([[manufacturerPage, expect.any(Function)]]);
    expect(await tables()).toEqual(before);
  } finally {
    search.mockRestore();
    readPage.mockRestore();
    if (originalKey===undefined) delete process.env.PUBLIC_WEB_SEARCH_API_KEY; else process.env.PUBLIC_WEB_SEARCH_API_KEY=originalKey;
  }
});

const liveRendererTest = process.env.PH_REAL_RENDERER_QA === '1' ? test : test.skip;

liveRendererTest('fresh composer uses real sandboxed Chromium and the public sheets for Grimco roll sizes', async () => {
  const conversationUrl = await conversation();
  const target = 'https://www.grimco.com/catalog/products/briteline7030precisionperf';
  const call = (toolName: string, url: string) => ({kind:'call_tools',calls:[{toolName,arguments:{url}}]});
  let technicalSheet: string | undefined;
  let specSheet: string | undefined;
  decide = async ({toolCatalog, observations}) => {
    switch (observations.length) {
      case 0:
        expect(toolCatalog.map(tool=>tool.name)).toContain('web.open');
        expect(toolCatalog.map(tool=>tool.name)).not.toContain('web.render');
        return call('web.open',target);
      case 1:
        expect(observations[0].result?.data).toMatchObject({reader:'http',url:target,rendererAvailability:'ready'});
        expect(toolCatalog.map(tool=>tool.name)).toContain('web.render');
        return call('web.render',target);
      case 2: {
        expect(observations[1].status).toBe('succeeded');
        const data = observations[1].result?.data as {reader:string; documentLinks:{label:string;url:string}[]};
        expect(data.reader).toBe('chromium');
        technicalSheet = data.documentLinks.find(link=>/technical data sheet/i.test(link.label))?.url;
        specSheet = data.documentLinks.find(link=>/\bspec sheet\b/i.test(link.label))?.url;
        expect(technicalSheet).toMatch(/^https:\/\/cdn\.grimco\.com\/.*\/PrecisionPerf7030SpecSheet\.pdf$/);
        expect(specSheet).toMatch(/^https:\/\/cdn\.grimco\.com\/.*\/BritelinePrecisionPerf7030SpecSheet625\.pdf$/);
        return {kind:'call_tools',calls:[technicalSheet!,specSheet!].map(url=>({toolName:'web.open',arguments:{url}}))};
      }
      default: {
        expect(observations[2].result?.data).toMatchObject({contentType:'application/pdf',url:technicalSheet});
        const pdf = observations[3].result?.data as {text:string};
        expect(pdf.text).toMatch(/BL-PP541507030.*54[”"]\s*x\s*150[’']/);
        expect(pdf.text).toMatch(/BL-PP601507030.*60[”"]\s*x\s*150[’']/);
        return {kind:'complete',response:'The vendor spec sheet lists 54 in × 150 ft and 60 in × 150 ft. Chromium found the technical data sheet link: '+technicalSheet};
      }
    }
  };
  const reply = await request(app).post(conversationUrl+'/turns').set(signed()).send({
    context, message:'What roll sizes are available, and what is the technical data sheet link? '+target,
    clientRequestId:randomUUID(),
  }).expect(201);
  expect(reply.body.data.message.content).toContain('54 in × 150 ft and 60 in × 150 ft');
  expect(reply.body.data.message.structuredCards).toContainEqual({kind:'public_web_sources',sources:[
    {label:'Briteline 70/30 Precision Perf | Grimco',href:target},
    {label:'PrecisionPerf7030SpecSheet.pdf',href:technicalSheet},
    {label:'BritelinePrecisionPerf7030SpecSheet625.pdf',href:specSheet},
  ]});
  expect(await db.select({id:s.aiExecutionPlans.id}).from(s.aiExecutionPlans).where(eq(s.aiExecutionPlans.conversationId,conversationUrl.split('/').pop()!))).toHaveLength(0);
}, 60000);

test('ordinary keyless vendor research compares the tenant material with a public product table and linked PDF', async () => {
  const url = await conversation();
  const productUrl = 'https://vendor.test/films/selene-17';
  const pdfUrl = 'https://vendor.test/documents/selene-17.pdf';
  const sku = 'SELENE-17-24';
  const [material] = await db.insert(s.materials).values({organizationId:org,name:'Shop Selene film',sku:randomUUID(),vendorSku:sku,
    type:'roll',materialForm:'roll',inventoryUnit:'square_foot',consumptionUnit:'square_foot',vendorCostUnit:'roll',costPerUnit:'3',
    inventoryUnitsPerPurchaseUnit:'150',width:'24',rollLengthFt:'75'}).returning();
  await db.insert(s.materials).values({organizationId:other,name:'Foreign catalog film',sku:randomUUID(),vendorSku:sku,
    type:'roll',materialForm:'roll',inventoryUnit:'square_foot',consumptionUnit:'square_foot',vendorCostUnit:'roll',costPerUnit:'5'});
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Selene-17 product family\nStandard roll length: 75 ft. Widths are listed per variant elsewhere.', {x:24,y:700,size:12});
  const pdfBytes = Buffer.from(await pdf.save());
  const httpTransport = jest.fn(async (target:URL) => target.href === productUrl
    ? {statusCode:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Selene-17 Film</title><meta name=keywords content="'+sku+'"><details><summary>Product family</summary><table><tr><th>Finish</th><td>Satin</td></tr></table></details><a href="/documents/selene-17.pdf">Technical data sheet</a>')}
    : {statusCode:200,headers:{'content-type':'application/pdf'},body:pdfBytes});
  const reader = new PublicWebResearchClient(async () => [{address:'93.184.216.34',family:4}],httpTransport);
  const originalOpen = PublicWebResearchClient.prototype.open;
  const read = jest.spyOn(PublicWebResearchClient.prototype,'open')
    .mockImplementation((link,maySendUrl)=>originalOpen.call(reader,link,maySendUrl));
  const originalKey = process.env.PUBLIC_WEB_SEARCH_API_KEY;
  delete process.env.PUBLIC_WEB_SEARCH_API_KEY;
  const open = (link:string) => ({kind:'call_tools',calls:[{toolName:'web.open',arguments:{url:link}}]});
  try {
    decide = async ({toolCatalog,observations}) => {
      switch (observations.length) {
        case 0:
          expect(toolCatalog.map(tool=>tool.name)).toContain('web.open');
          expect(toolCatalog.map(tool=>tool.name)).not.toContain('web.search');
          return open(productUrl);
        case 1:
          expect(observations[0].result?.data).toMatchObject({metadata:{keywords:sku},tableRows:[['Finish','Satin']],documentLinks:[{url:pdfUrl}]});
          return dispatch('materials.list',{search:sku,includeInactive:true});
        case 2:
          expect(observations[1].result?.data).toMatchObject({materials:[{id:material.id,vendorSku:sku,name:'Shop Selene film'}]});
          return open(pdfUrl);
        default:
          expect(observations[2].result?.data).toMatchObject({contentType:'application/pdf',pageCount:1,text:expect.stringContaining('75 ft.')});
          return {kind:'complete',response:'Our Shop Selene film matches vendor SKU SELENE-17-24. The vendor lists satin finish for the family and confirms a standard 75 ft roll in its technical sheet. No variant width was verified.'};
      }
    };
    const reply = await request(app).post(url+'/turns').set(signed()).send({context,message:'Check our materials for this and tell me which specs the vendor confirms. '+productUrl,clientRequestId:randomUUID()}).expect(201);
    expect(reply.body.data.message.content).toContain('No variant width was verified.');
    expect(reply.body.data.message.structuredCards).toContainEqual({kind:'public_web_sources',sources:[{href:productUrl,label:'Selene-17 Film'},{href:pdfUrl,label:'selene-17.pdf'}]});
    expect(httpTransport.mock.calls.map(([target])=>target.href)).toEqual([productUrl,pdfUrl]);
    expect(await db.select({id:s.aiExecutionPlans.id}).from(s.aiExecutionPlans).where(eq(s.aiExecutionPlans.conversationId,url.split('/').pop()!))).toHaveLength(0);
  } finally {
    read.mockRestore();
    if (originalKey===undefined) delete process.env.PUBLIC_WEB_SEARCH_API_KEY; else process.env.PUBLIC_WEB_SEARCH_API_KEY=originalKey;
  }
});

test('quote pencil headings use one scoped composer review for eight stable lines', async () => {
  const { registerQuoteRoutes } = await import('../routes/quotes.routes');
  registerQuoteRoutes(app, guards);
  const [quote] = await db.insert(s.quotes).values({organizationId:org,userId:actor,customerName:'Panel shop',
    quoteNumber:21253,status:'draft',subtotal:'5604',totalPrice:'5604'}).returning();
  const [product] = await db.insert(s.products).values({organizationId:org,name:'Panel vinyl',description:'Film'}).returning();
  const prices = [690,834,834,666,852,1050,90,588];
  await db.insert(s.quoteLineItems).values(prices.map((price,index)=>({
    quoteId:quote.id,productId:product.id,productName:product.name,width:'24',height:'48',quantity:1,displayOrder:index,
    description:'Panel '+(index+1),linePrice:String(price),specsJson:{finish:'Matte laminate'},optionSelectionsJson:{selected:{}},
    pbv2SnapshotJson:{},priceBreakdown:{basePrice:price,optionsPrice:0,total:price,formula:'fixture'},
  })));
  const rows = ()=>db.select().from(s.quoteLineItems).where(eq(s.quoteLineItems.quoteId,quote.id)).orderBy(s.quoteLineItems.displayOrder);
  const before = await rows();
  let count = 1;
  decide = async ({observations,operationCatalog}) => {
    if (!observations.length) {
      expect(operationCatalog?.find(op=>op.id==='quotes.editor_form')?.description).toMatch(/heading/i);
      return dispatch('quotes.inspect_editor',{quoteId:quote.id});
    }
    const editor = observations[0].result?.data as {revision:number;lines:{id:string;description:string;heading:string}[]};
    expect(editor.lines.every(line=>line.heading===product.name)).toBe(true);
    return dispatch('quotes.editor_form',{quoteId:quote.id,form:{expectedRevision:editor.revision,header:{},
      lines:{update:editor.lines.slice(0,count).reverse().map(line=>({id:line.id,data:{customTitle:line.description}}))}}});
  };
  const url=await conversation();
  const quoteContext = {...context,route:'/quotes/'+quote.id,pageTitle:'Quote details',entityId:quote.id,entityType:'quote'};
  const single=await reviewed(url,'Rename just the first line from its description.','quotes.editor_form',[],[],quoteContext);
  expect(presentNativeReview('quotes.editor_form',single.snapshot)?.fields).toContainEqual({label:'Affected lines',value:'1 of 8'});
  await db.update(s.quotes).set({label:'Updated staff label'}).where(eq(s.quotes.id,quote.id));
  expect((await single.confirm().set(signed()).expect(409)).body.error.code).toBe('plan_stale');
  count=8;
  const all=await reviewed(url,'Use each description as its own heading on all eight lines. Show me the changes and total.','quotes.editor_form',[],[],quoteContext);
  all.assertReload();
  expect(all.snapshot.preview.details.headings).toEqual(before.map((line,i)=>({lineId:line.id,position:i+1,current:line.productName,proposed:line.description})));
  expect(all.snapshot.preview.details.currentTotal).toBe('5604.00');
  expect(await rows()).toEqual(before);
  expect([400,409]).toContain((await single.confirm().set(signed())).status);
  await all.confirm().set(signed()).expect(200);
  const saved=await rows();
  for(let i=0;i<saved.length;i++){
    const line=saved[i];
    expect(line).toMatchObject({...before[i],specsJson:{...before[i].specsJson,customTitle:before[i].description}});
  }
  const reopen=()=>request(app).get('/api/quotes/'+quote.id+'/editor').set(signed()).expect(200);
  const after=(await reopen()).body;
  expect(after.totalPrice).toBe('5604.00');
  expect(after.lines.map((line:{heading:string})=>line.heading)).toEqual(before.map(line=>line.description));
  await all.confirm().set(signed()).expect(200);
  expect((await reopen()).body.revision).toBe(after.revision);
});

test('Shop Instructions reach fresh ordinary turns after creation, edit and disable', async () => {
  const path = '/api/ai/shop-instructions';
  const title = 'PSV stock selection';
  const instruction = 'PSV means adhesive vinyl. When stock is unspecified prefer Sticker at or below one square foot per finished graphic and Substance 2755 above. Honor explicit stock.';
  const created = await request(app).post(path).set(signed()).send({ title, instruction, enabled: true }).expect(200);
  const [{ id, revision, updatedAt }] = created.body.data;
  expect(updatedAt).toBeTruthy();
  expect(created.body.data[0].updatedBy).toContain('@example.invalid');
  await request(app).get(path).set({ 'x-test-session': secondActor, 'x-organization-id': org }).expect(403);
  expect((await request(app).get(path).set(signed(other)).expect(200)).body.data).toEqual([]);
  await request(app).post(path).set(signed(other)).send({ id, revision, title, instruction, enabled: false }).expect(409);
  async function fresh(expected: string | null) {
    decide = async input => {
      expect(input.shopInstructions).toEqual(expected ? [{ id, title, instruction: expected }] : []);
      return { kind: 'complete', response: 'Catalog suggestion for this fixture.' };
    };
    const url = await conversation();
    await request(app).post(url + '/turns').set(signed()).send({
      context, message: 'Choose a stock for 3 PSV decals.', clientRequestId: randomUUID(),
    }).expect(201);
  }
  await fresh(instruction);
  const revised = instruction.replace('one square foot', 'two square feet');
  const updated = await request(app).post(path).set(signed()).send({ id, revision, title, instruction: revised, enabled: true }).expect(200);
  await fresh(revised);
  await request(app).post(path).set(signed()).send({ id, revision, title, instruction, enabled: false }).expect(409);
  await request(app).post(path).set(signed()).send({ id, revision: updated.body.data[0].revision, title, instruction: revised, enabled: false }).expect(200);
  await fresh(null);
});


test('configured-line New Chat reads both identical rows and prepares only the missing configured copy', async () => {
  const [buyer] = await db.insert(s.customers).values({ organizationId: org, companyName: 'Configured trace buyer',
    creditLimit:'100000', creditLimitConfiguredAt:new Date() }).returning();
  const [product] = await db.insert(s.products).values({ organizationId: org, name: 'Configured trace fixture',
    description: 'Fixture', isTaxable:false, requiresProductionJob:false }).returning();
  const [tree] = await db.insert(s.pbv2TreeVersions).values({ organizationId: org, productId: product.id,
    status:'ACTIVE', schemaVersion:2, treeJson:{schemaVersion:2,rootNodeIds:['sides'],
      nodes:{sides:{id:'sides',label:'Sides',kind:'question',input:{type:'select',required:true,selectionKey:'sides'},
        choices:[{id:'single',value:'single',label:'Single'},{id:'double',value:'double',label:'Double'}]}},
      meta:{pricingV2:{base:{perSqftCents:200}}}},
  }).returning();
  await db.update(s.products).set({pbv2ActiveTreeVersionId:tree.id}).where(eq(s.products.id,product.id));
  const [order] = await db.insert(s.orders).values({ organizationId: org, customerId:buyer.id, createdByUserId: actor,
    orderNumber:'21197-FIXTURE',label:'Configured-line fixture',subtotal:'18.40',total:'18.40' }).returning();
  const [first,second] = await db.insert(s.orderLineItems).values([0,1].map(sortOrder => ({
    orderId: order.id, productId: product.id, description: 'Existing panel', sortOrder, quantity: 2,
    width:'24', height:'18', unitPrice:'4.60', totalPrice:'9.20', pbv2TreeVersionId:tree.id,
    optionSelectionsJson: { ...(sortOrder && {schemaVersion:2}), selected: { sides: {value:'double'} } },
    specsJson: { priceOverride:{mode:'override_total_after_margin',valueCents:920,baseCalculatedTotalCents:1200},
      optionAudit: Array.from({length:25},(_,n)=>({id:'option-'+n, visible:true, label:'X'.repeat(80)})) },
    pbv2SnapshotJson: { selections: {sides:{value:'double'}}, treeJson: { nodes: Object.fromEntries(
      Array.from({length:60},(_,n)=>['node-'+n,{id:'node-'+n,label:'X'.repeat(190), help:'Y'.repeat(110)}])),
    }, pricing: {totalCents:1200} },
    overridePriceCents:920, overrideReason:'Prior approved line price',
  }))).returning();
  const list = await request(app).get('/api/orders/'+order.id+'/line-items').set(signed()).expect(200);
  expect(JSON.stringify(list.body).length).toBeGreaterThan(32_000);
  expect(list.body).toMatchObject([{id:first.id,pbv2SnapshotJson:expect.any(Object)},{id:second.id,pbv2SnapshotJson:expect.any(Object)}]);
  const byOrder=()=>db.select().from(s.orderLineItems).where(eq(s.orderLineItems.orderId,order.id));
  const native=staffOperationsFor(app);
  const staff={organizationId:org,userId:actor,organizationRole:'admin' as const,permissions:['assistant.internal_staff']};
  const payload={line:{orderId:order.id,productId:product.id,description:'New configured panel',quantity:2,width:24,height:18,pbv2ExplicitSelections:{sides:{value:'double'}}}};
  const plain=await native.preview('orders.createLine',staff,payload);
  expect(plain.preview.details.price).toMatchObject({effectiveTotalCents:1200});
  await expect(native.readForDispatch('orders.lineItem',{...staff,organizationId:other},{lineItemId:first.id})).rejects.toMatchObject({status:404});
  await expect(native.preview('orders.createLine',{...staff,organizationId:other},{copy:{orderId:order.id,sourceLineItemId:first.id}}))
    .rejects.toMatchObject({status:404});
  await expect(native.preview('orders.createLine',staff,{copy:{orderId:order.id,sourceLineItemId:randomUUID()}}))
    .rejects.toMatchObject({status:404});
  const goal='This order needs two Existing panel lines at 24 × 18, plus one Missing panel at 30 × 18. Keep both existing lines and prepare only the missing one using their configuration.';
  const prior = operatorConfig;
  operatorConfig={...scriptedConfig, mode:'printershero_managed',source:'printershero_managed_env',
    provider:'openai_compatible',endpoint:'https://api.deepseek.com',apiKey:'fixture',model:'deepseek-v4-flash'};
  const provider=new CleanAssistantOperatorDecisionProvider(org,undefined,{resolveProvider:async()=>operatorConfig});
  decide=input=>provider.decide(input);
  const selectedIds: string[]=[];
  const providerSizes: number[]=[];
  let step=0;
  const wire=jest.spyOn(globalThis,'fetch').mockImplementation(async (endpoint,init)=>{
    expect(String(endpoint)).toBe('https://api.deepseek.com/responses');
    const body=JSON.parse(String(init?.body));
    const cursor=step++;
    const observe=(call:number)=> {
      const result=body.input.find((item:{type:string;call_id?:string})=>item.type==='function_call_output'&&item.call_id==='line-fixture-'+call);
      providerSizes.push(result.output.length);
      return JSON.parse(result.output);
    };
    let call;
    if(cursor===0){
      expect(JSON.parse(body.input.at(-1).content)).toMatchObject({goal,nativeOperations:expect.arrayContaining([
        expect.objectContaining({id:'orders.lineItems'}),expect.objectContaining({id:'orders.createLine'}),
      ])});
      call=dispatch('orders.lineItems',{orderId:order.id,limit:1});
    }else if(cursor===1){
      const {data}=observe(0);
      expect(data).toMatchObject({total:2,nextOffset:1,items:[{id:first.id,position:1,label:'Existing panel'}]});
      selectedIds.push(data.items[0].id);
      call=dispatch('orders.lineItems',{orderId:order.id,offset:data.nextOffset,limit:1});
    }else if(cursor===2){
      const {data}=observe(1);
      expect(data).toMatchObject({total:2,nextOffset:null,items:[{id:second.id,position:2,label:'Existing panel'}]});
      selectedIds.push(data.items[0].id);
      call=dispatch('orders.lineItem',{lineItemId:selectedIds[0]});
    }else if(cursor===3){
      const {data}=observe(2);
      expect(data).toMatchObject({width:'24.00',height:'18.00',quantity:2,price:{overrideMode:'override_total_after_margin',
        overrideValueCents:920},selected:[{key:'sides',value:'double'}]});
      call=dispatch('orders.lineItem',{lineItemId:selectedIds[1]});
    }else if(cursor===4){
      expect(observe(3).data.selected).toEqual([{key:'sides',value:'double'}]);
      call=dispatch('orders.createLine',{line:{orderId:order.id,quantity:2,width:30,height:18}});
    }else{
      expect(observe(4)).toMatchObject({status:'rejected',inputIssues:expect.arrayContaining([expect.objectContaining({path:'line.productId'})])});
      expect(step).toBe(6);
      call=dispatch('orders.createLine',{copy:{orderId:order.id,sourceLineItemId:selectedIds[0],description:'Missing panel',width:30}});
    }
    const fn=body.tools.find((tool:{description?:string})=>tool.description?.startsWith('application.dispatch:'));
    return Response.json({status:'completed',output:[{type:'function_call',call_id:'line-fixture-'+cursor,name:fn.name,
      arguments:JSON.stringify(call.calls[0].arguments)}]});
  });
  try {
    if(process.env.PH_CONFIGURED_LINE_BROWSER==='1'){
      const listener=app.listen(0,'127.0.0.1');
      try {
        await new Promise<void>((resolve,reject)=>{listener.once('listening',resolve);listener.once('error',reject);});
        const port=(listener.address() as import('node:net').AddressInfo).port;
        const {execFile}=await import('node:child_process');
        const {promisify}=await import('node:util');
        const {stdout}=await promisify(execFile)(process.execPath,[
          'e2e/local-workspace-page-width/verify-chat-configured-lines.mjs',String(port),order.id,actor,org,goal,
        ],{timeout:170000});
        console.log(stdout.trim());
      }finally{listener.close();}
    }else{
      const review=await reviewed(await conversation(),goal,'orders.createLine');
      review.assertReload();
      expect(review.preparedReview).toMatchObject({details:{description:'Missing panel',sourceLineItemId:first.id,
        price:{effectiveTotalCents:920,baseCalculatedTotalCents:1500},physicalDimensions:{widthIn:30,heightIn:18}}});
      expect(await byOrder()).toHaveLength(2);
      await review.confirm().set(signed()).expect(200);
      await review.confirm().set(signed()).expect(200);
    }
    expect(selectedIds).toEqual([first.id,second.id]);
    expect(Math.max(...providerSizes)).toBeLessThan(4000);
    console.log('CONFIGURED_LINE_PROVIDER_OUTPUT_CHARS',providerSizes);
    const rows=await byOrder();
    expect(rows).toHaveLength(3);
    expect(rows.find(row=>row.id!==first.id&&row.id!==second.id)).toMatchObject({productId:product.id,description:'Missing panel',
      width:'30.00',height:'18.00',quantity:2,totalPrice:'9.20',optionSelectionsJson:{selected:{sides:{value:'double'}}}});
    expect(Number((await db.select().from(s.orders).where(eq(s.orders.id,order.id)))[0].total)).toBe(27.6);
  }finally{wire.mockRestore();operatorConfig=prior;}
},210000);


test('ordinary Product Builder chat recovers native calculator evidence and prepares one checked draft',async()=>{
  const registry=staffOperationsFor(app);
  if(!registry.kindOf('products.live_configuration')){
    const {registerProductRoutes}=await import('../routes/products.routes');
    registerProductRoutes(app,{...guards,requireOrgOwnerAdmin:manager});
  }
  const [material]=await db.insert(s.materials).values({organizationId:org,name:'Synthetic roll stock',sku:'CHAT-FIXTURE-VINYL',type:'roll',costPerUnit:'1',materialForm:'roll',inventoryUnit:'square_foot',consumptionUnit:'square_foot'}).returning();
  const [product,otherProduct]=await db.insert(s.products).values(['Cut Vinyl QA','Unrelated sign fixture'].map(name=>({
    organizationId:org,name,description:'Synthetic fixture',pricingEngine:'pricingFormula' as const,pricingFormula:name==='Cut Vinyl QA'?originalFormula:'4.25*q',
    primaryMaterialId:material.id,measurementMode:'dimensions_required' as const,pricingProfileKey:'default',
  }))).returning();
  const [active,otherTree]=await db.insert(s.pbv2TreeVersions).values([product,otherProduct].map(p=>({
    organizationId:org,productId:p.id,status:'ACTIVE' as const,schemaVersion:2,treeJson:p.id===product.id ? originalVinylConfiguration(material.id) : {
      schemaVersion:2,status:'ACTIVE',nodes:{},edges:[],rootNodeIds:[],meta:{pricingFormula:'4.25*q',formulaOutputMeaning:'final_price',
        pricingV2:{base:{perSqftCents:425}}},
    },
  }))).returning();
  await db.update(s.products).set({pbv2ActiveTreeVersionId:active.id}).where(eq(s.products.id,product.id));
  await db.update(s.products).set({pbv2ActiveTreeVersionId:otherTree.id}).where(eq(s.products.id,otherProduct.id));
  const goal="Update Cut Vinyl QA so the six regular colors are $3 per billable square foot and Silver Grey Metallic Orafol 090 is $4. Keep vinyl consumption, remove Laminate and separate Contour Cutting, and make Weeding and Taping default Yes at $0.29 per billable square foot. Allow optional 24 or 30 inch rolls at the same price. Remove the old quarter-inch allowance. Use min(ceil(w/12)*ceil(h*q/12), ceil(h/12)*ceil(w*q/12)) and a $10 minimum after finishing. Check the old $6.60 default plus the new prices, then prepare one unpublished review.";
  const old=operatorConfig;
  operatorConfig={...scriptedConfig,mode:'printershero_managed',source:'printershero_managed_env',
    provider:'openai_compatible',model:'deepseek-v4-flash',endpoint:'https://api.deepseek.com/v1',apiKey:'synthetic-key'};
  const adapter=new CleanAssistantOperatorDecisionProvider(org,undefined,{resolveProvider:async()=>operatorConfig});
  decide=input=>adapter.decide(input);
  const candidate=vinylChange(product.id,active.id);
  const readPrice=(id:string,treeVersionId:string,label:string,quantity=1)=>({productId:id,treeVersionId,cases:[{label,width:12,height:12,quantity}]});
  let phase:'partial'|'after-reads'|'bounded'='partial';
  let step=0;
  const sendWire=jest.spyOn(globalThis,'fetch').mockImplementation(async(endpoint,init)=>{
    expect(String(endpoint)).toBe('https://api.deepseek.com/responses');
    const body=JSON.parse(String(init?.body));
    const wireInput=JSON.parse(body.input.filter((item:any)=>item.role==='user').at(-1).content);
    const call=(id:string,name:string,args:object,status='completed')=>({
      type:'function_call',status,call_id:id,name:body.tools.find((tool:any)=>tool.description?.startsWith(name+':'))?.name,arguments:JSON.stringify(args),
    });
    const native=(id:string,operation:string,args:object,status='completed')=>call(id,'application.dispatch',{operation,arguments:args},status);
    const success=(...output:object[])=>Response.json({status:'completed',output});
    const cutoff=(...output:object[])=>Response.json({status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output});
    const result=(id:string)=>JSON.parse(body.input.find((item:any)=>item.type==='function_call_output'&&item.call_id===id).output);
    const cursor=step++;
    if(phase==='partial'){
      switch(cursor){
        case 0:
          expect(wireInput.goal).toBe(goal);
          expect(wireInput.nativeOperations.map((op:any)=>op.id)).toEqual(expect.arrayContaining(['products.live_configuration','products.edit_draft_configuration','pricing.implementation_reference']));
          return success(native('catalog','products.list_catalog',{}));
        case 1:
          expect(result('catalog').data).toEqual(expect.arrayContaining([expect.objectContaining({id:product.id,name:product.name})]));
          return success(call('inspect','application.inspect',{operation:'products.edit_draft_configuration'}));
        case 2:
          expect(result('inspect').data.inputGuidance['candidate.pricingMatrix']).toContain('Native dimensions');
          return success(native('reference','pricing.implementation_reference',{topic:'matrix'}));
        case 3:
          expect(result('reference').data.excerpts.some((entry:any)=>entry.path.includes('.test.ts')&&entry.excerpt.includes('expect('))).toBe(true);
          return success(native('tree','products.live_configuration',{productId:product.id}));
        case 4:
          expect(result('tree').data.active).toMatchObject({id:active.id,inputs:expect.arrayContaining([expect.objectContaining({selectionKey:'vinyl'})])});
          expect(result('tree').data.active).not.toHaveProperty('configuration');
          return cutoff(native('control','products.preview_draft_pricing',readPrice(product.id,active.id,'Old default')),
            native('ignored-review','products.edit_draft_configuration',candidate),
            {...native('partial-call','products.preview_draft_pricing',{},'incomplete'),arguments:'{"operation":"products.preview_'});
        default:
          expect(cursor).toBe(5);
          expect(wireInput.outputRecovery).toMatch(/Keep completed observations/);
          expect(result('control').data.cases[0].totalCents).toBe(660);
          expect(body.input.some((item:any)=>['partial-call','ignored-review'].includes(item.call_id))).toBe(false);
          return success(native('review','products.edit_draft_configuration',candidate));
      }
    }
    if(cursor===0) return success(native('existing','products.preview_draft_pricing',readPrice(otherProduct.id,otherTree.id,'Other default')));
    if(cursor===1){
      expect(result('existing').data.cases[0].totalCents).toBe(425);
      return success(native('next','products.preview_draft_pricing',readPrice(otherProduct.id,otherTree.id,'Other two signs',2)));
    }
    if(cursor===2){
      expect(result('next').data.cases[0].totalCents).toBe(850);
      return cutoff({...native('unfinished','products.live_configuration',{productId:otherProduct.id},'incomplete'),arguments:'{"operation":'});
    }
    expect(cursor).toBe(3);
    expect(wireInput.outputRecovery).toMatch(/remaining work/);
    expect(wireInput.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({result:expect.objectContaining({cases:[expect.objectContaining({label:'Other default',totalCents:425})]})}),
      expect.objectContaining({result:expect.objectContaining({cases:[expect.objectContaining({label:'Other two signs',totalCents:850})]})}),
    ]));
    expect(body.input.some((item:any)=>item.type==='function_call'||item.type==='function_call_output')).toBe(false);
    if(phase==='bounded') return cutoff({...native('again','products.live_configuration',{},'incomplete'),arguments:'{'});
    return success({type:'message',status:'completed',content:[{type:'output_text',text:'The two saved sign prices were $4.25 and $8.50.'}]});
  });
  try {
    const drafts=()=>db.select().from(s.pbv2TreeVersions).where(and(eq(s.pbv2TreeVersions.productId,product.id),eq(s.pbv2TreeVersions.status,'DRAFT')));
    if(process.env.PH_PRODUCT_DRAFT_BROWSER==='1'){
      const listener=app.listen(0,'127.0.0.1');
      try {
        await new Promise<void>((resolve,reject)=>{listener.once('listening',resolve);listener.once('error',reject);});
        const {port}=listener.address() as import('node:net').AddressInfo;
        const {execFile}=await import('node:child_process');
        const {promisify}=await import('node:util');
        const {stdout}=await promisify(execFile)(process.execPath,[
          'e2e/local-workspace-page-width/verify-chat-product-draft.mjs',String(port),actor,org,goal,
        ],{timeout:170000});
        console.log(stdout.trim());
      }finally{listener.close();}
    }else{
      const review=await reviewed(await conversation(),goal,'products.edit_draft_configuration');
      review.assertReload();
      expect(review.preparedReview.details.pricingChecks.map((c:{totalCents:number})=>c.totalCents)).toEqual([1000,1000,1200,1316,1600,1716,3000,4290,4290]);
      expect(await drafts()).toHaveLength(0);
      await review.confirm().set(signed()).expect(200);
      await review.confirm().set(signed()).expect(200);
    }
    expect(step).toBe(6);
    expect(await drafts()).toHaveLength(1);
    expect((await db.select().from(s.products).where(eq(s.products.id,product.id)))[0]).toMatchObject({
      isActive:true,pbv2ActiveTreeVersionId:active.id,pricingFormula:originalFormula,
    });
    for(const flow of ['after-reads','bounded'] as const){
      phase=flow;step=0;
      const url=await conversation();
      const turn=await request(app).post(url+'/turns').set(signed()).send({
        context,message:'Verify two prices for the unrelated sign fixture.',clientRequestId:randomUUID(),
      }).expect(201);
      expect(step).toBe(4);
      expect(turn.body.data.message.content).toMatch(flow==='bounded'?/Other default \$4\.25; Other two signs \$8\.50/:/The two saved sign prices were \$4\.25 and \$8\.50/);
      const saved=await request(app).get(url).set(signed()).expect(200);
      expect(saved.body.data.messages.at(-1).content).toBe(turn.body.data.message.content);
      const executions=await db.select().from(s.aiToolExecutions).where(eq(s.aiToolExecutions.turnId,turn.body.data.turnId));
      expect(executions.map(e=>e.toolName)).toEqual(['products.preview_draft_pricing','products.preview_draft_pricing']);
    }
  } finally {sendWire.mockRestore();operatorConfig=old;}
},210000);
