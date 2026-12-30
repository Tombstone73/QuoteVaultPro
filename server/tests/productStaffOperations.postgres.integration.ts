import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {assistantContextEnvelopeSchema} from '@shared/assistantContracts';
import {aiConfigurableProductProposals,aiMessageAttachments,fileRecords,storagePlacements,storageProviderConfigs} from '@shared/schema';
import {DrizzleAssistantRepository} from '../storage/assistant.repo';
import express from 'express';
import { and,eq,sql } from 'drizzle-orm';
import { expect, jest, test } from '@jest/globals';
import request from 'supertest';
import { organizations, organizationAiSettings, orderLineItems, orders, pbv2OptionGroupTemplates, pbv2TreeVersions, pricingFormulas, formulaTemplates, productIntakeAnswers, productIntakeQuestions, productIntakeSessions, products, productTypes, productVariants, mediaAssets, materials, customers, quoteLineItems, quotes, users, userOrganizations } from '@shared/schema';
import { presentNativeReview } from '@shared/nativeReviewPresentation';
import { sanitizePbv2PricingMatrix } from '@shared/pbv2/pricingMatrixSanitizer';
import { planPbv2Hydration } from '../../client/src/lib/pbv2/hydrationRepairs';
import { normalizeTreeJson } from '../../client/src/lib/pbv2/pbv2ViewModel';
import { normalizeTreePricingImpacts } from '../../client/src/lib/pbv2/pricing/pricingImpact';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerProductRoutes } from '../routes/products.routes';
import { registerQuoteRoutes } from '../routes/quotes.routes';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerCatalogMigrationLabRoutes } from '../routes/catalogMigrationLab.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { AssistantService } from '../services/assistant/assistantService';
import { buildCorrectedStateContract, createDbProductIntakeSessionStore } from '../services/productIntakeWizard/productIntakeSessionService';
import type { ProductIntakeBrief } from '@shared/productIntakeWizardSchemas';
import type { AssistantOperatorDecisionProvider } from '../services/assistant/operatorRuntime';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { originalFormula, originalVinylConfiguration, vinylChange, allMatrixChecks } from './helpers/productPricingCandidateFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { createComplexProductDraft } from '../services/assistant/complexProductDraftPersistence';
import { complexProductMatrixCellKey, type ComplexProductSpecification } from '../services/assistant/complexProductSpecification';
import { CloneInactiveProductDraftService } from '../services/assistant/cloneInactiveProductDraftService';
import { createDrizzleCloneInactiveProductDraftStore } from '../services/assistant/cloneInactiveProductDraftPersistence';
import { createCanonicalProductDraftExecutionWriter } from '../services/productIntentCompiler/productIntentDraftExecution';
import { parseProductDraftIntent } from '@shared/productDraftIntent';
import { cloneTemplateIntoTree } from '@shared/pbv2/optionGroupTemplates';

const url = safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

function expectDraftOpensWithoutRepairs(persisted: unknown) {
  const editable = normalizeTreePricingImpacts(sanitizePbv2PricingMatrix(normalizeTreeJson(persisted), {allowIncompleteMatrix:true}).tree).tree;
  expect(planPbv2Hydration(persisted, editable).repairs).toEqual([]);
  return editable;
}

async function expectConfigurationRoundTrips(app: express.Express, productId: string) {
  const endpoint = `/api/products/${productId}`;
  const read = async () => (await request(app).get(`${endpoint}/pbv2/tree`).expect(200)).body.data;
  const {draft} = await read();
  expect(draft).toBeTruthy();
  const draftTree = expectDraftOpensWithoutRepairs(draft.treeJson);
  expect(draftTree).toEqual(draft.treeJson);
  for (let save = 0; save < 2; save++) {
    const current = (await read()).draft;
    const result = await request(app).put(`${endpoint}/pbv2/draft`).send({
      draftId: current.id, expectedDraftUpdatedAt: current.updatedAt, treeJson: draftTree, skipAutoActivation: true,
    });
    expect([result.status, result.body.message]).toEqual([200, undefined]);
    const reloaded = (await read()).draft;
    expect(reloaded.treeJson).toEqual(draftTree);
    expectDraftOpensWithoutRepairs(reloaded.treeJson);
  }
  const latestDraft = (await read()).draft;
  const product = (await request(app).get(endpoint).expect(200)).body;
  const publish = `/api/pbv2/tree-versions/${draft.id}/publish?confirmWarnings=true`;
  const activationRevision = {productUpdatedAt:product.updatedAt,treeUpdatedAt:latestDraft.updatedAt};
  await request(app).post(publish).send({
    activateProduct:true,revision:{...activationRevision,treeUpdatedAt:'2000-01-01T00:00:00.000Z'},
  }).expect(409);
  const published = await request(app).post(publish).send({activateProduct:true,revision:activationRevision});
  expect([published.status, published.body.message]).toEqual([200, undefined]);
  const revision = (await read()).active;
  expect(revision.id).toBe(draft.id);
  expect(revision.treeJson).toEqual({...draftTree,status:'ACTIVE'});
  const activeEditorTree = expectDraftOpensWithoutRepairs(revision.treeJson);
  expect(activeEditorTree).toEqual(draftTree);
  for (let save = 0; save < 2; save++) {
    const product = (await request(app).get(endpoint).expect(200)).body;
    const result = await request(app).post(`${endpoint}/save-live-configuration`).send({
      expectedProductUpdatedAt: product.updatedAt, expectedActiveTreeVersionId: revision.id,
      product: {}, treeJson: activeEditorTree, confirmWarnings:true,
    });
    expect([result.status, result.body.message]).toEqual([200, undefined]);
    const reloaded = (await read()).active;
    expect(reloaded.id).toBe(revision.id);
    expect(reloaded.treeJson).toEqual(revision.treeJson);
    expectDraftOpensWithoutRepairs(reloaded.treeJson);
  }
}

async function staffFixture(options:{platformDeveloper?:boolean;organizationRole?:string;decide?:AssistantOperatorDecisionProvider["decide"]}={}) {
  const organizationId = randomUUID(), userId = randomUUID();
  await db.insert(organizations).values({id:organizationId,name:'Synthetic product review',slug:organizationId});
  await db.insert(users).values({id:userId,role:'admin',isPlatformDeveloper:options.platformDeveloper===true});
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const app = express(); app.use(express.json());
  const auth:express.RequestHandler = (req,_res,next) => {Object.assign(req,{organizationId,orgRole:options.organizationRole ?? 'admin',user:{id:userId,role:'admin',accountType:'INTERNAL_USER',isPlatformDeveloper:options.platformDeveloper===true}}); next();};
  const middleware = {isAuthenticated:auth,isAdmin:auth,tenantContext:auth,isAdminOrOwner:auth,requireOrgOwnerAdmin:auth};
  const registry = staffOperationsFor(app);
  const assistant = options.decide && new AssistantService(new DrizzleAssistantRepository(),
    {getCapabilities: async () => ({enabled:true,toolsEnabled:true})}, () => ({decide:options.decide!}),
    {resolveProvider: async () => ({enabled:true,provider:'openai',endpoint:'https://example.invalid',model:'fixture',apiKey:'fixture'} as any)}, registry);
  registerProductRoutes(app,middleware);
  registerAssistantExecutionRoutes(app,middleware);
  registerQuoteRoutes(app,middleware);
  registerCatalogMigrationLabRoutes(app,{...middleware,assertInternalUser:()=>true});
  const actor = {organizationId,userId,organizationRole:options.organizationRole ?? 'admin',permissions:['assistant.internal_staff']};
  const gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry});
  return {organizationId,userId,app,actor,registry,gateway,middleware,assistant};
}

test('ordinary summary and sheet price inspect the same staff product and selection without writes or private fields',async()=>{
  const {organizationId,userId,app,actor,gateway}=await staffFixture();
  const [product]=await db.insert(products).values({organizationId,name:'Board',description:'Native board',pricingProfileKey:'flat_goods',sheetWidth:'48',sheetHeight:'96',pricingProfileConfig:{sheetWidth:48,sheetHeight:96,allowRotation:false},aiParsingDescription:'private-catalog-marker'}).returning();
  const choices=['matte','gloss'].map((value,i)=>({value,label:value,sortOrder:i,pricingOverride:{mode:'set_base_rate',unit:'perSqft',appliesTo:'area',amount:i?350:200,label:value}}));
  const tree={schemaVersion:2,status:'ACTIVE',rootNodeIds:['finish'],edges:[],meta:{pricingV2:{base:{perSqftCents:100}}},nodes:{finish:{id:'finish',kind:'question',type:'INPUT',status:'ENABLED',key:'finish',label:'Finish',input:{type:'select',valueType:'ENUM',selectionKey:'finish',defaultValue:'matte'},pricingImpact:[],weightImpact:[],choices}}};
  const [v]=await db.insert(pbv2TreeVersions).values({organizationId,productId:product.id,status:'ACTIVE',treeJson:tree,schemaVersion:2,createdByUserId:userId}).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:v.id}).where(eq(products.id,product.id));
  const context={scope:{organizationId,userId},actor,permissions:actor.permissions,conversationId:randomUUID()} as any;
  const dispatch=(operation:string,args:object,ctx=context)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:ctx});
  const state=()=>db.execute(sql`select (select to_jsonb(p) from products p where id=${product.id}) product,(select jsonb_agg(to_jsonb(v)) from pbv2_tree_versions v where product_id=${product.id}) versions,(select count(*) from quotes where organization_id=${organizationId}) quotes,(select count(*) from audit_logs where organization_id=${organizationId}) audits`);
  const initial=(await state()).rows;
  const native=(await request(app).get(`/api/products/${product.id}`).expect(200)).body;
  const summary=await dispatch('products.get_summary',{productId:product.id});expect(summary.status).toBe('succeeded');
  expect(summary.result?.data).toMatchObject({name:native.name,treeVersionId:native.pbv2ActiveTreeVersionId,options:[{key:'finish',choices:[{value:'matte'},{value:'gloss'}]}]});
  expect(JSON.stringify(summary)).not.toContain('private-catalog-marker');
  const args={productId:product.id,width:24,height:24,quantity:9,expectedTreeVersionId:v.id,optionSelectionsJson:{finish:{value:'gloss'}}};
  const http=(await request(app).post('/api/quotes/calculate').send({...args,optionSelectionsJson:JSON.stringify(args.optionSelectionsJson)}).expect(200)).body;
  const priced=await dispatch('products.get_pricing',args);expect(priced.status).toBe('succeeded');const data=priced.result?.data as any;
  expect(data.priceBreakdown).toEqual(http.priceBreakdown);expect(data.linePrice).toBeGreaterThan(0);
  expect(data.sheetLayout.computedSheets).toBeGreaterThan(0);expect(data.sheetLayout).toMatchObject({computedSheets:http.pbv2SnapshotJson.pbv2PricingSnapshot.sheetYield.computedSheets,sheetUsageMethod:'exact_flat_goods'});
  const matte=await dispatch('products.get_pricing',{...args,optionSelectionsJson:{finish:{value:'matte'}}});expect((matte.result?.data as any).linePrice).toBeLessThan(data.linePrice);
  expect(JSON.stringify(data)).not.toMatch(/treeJson|formulaVariables|rawSelections|costPerUnit/);
  const other=await staffFixture();const foreign={...context,scope:{organizationId:other.organizationId,userId:other.userId},actor:other.actor};
  expect((await dispatch('products.get_summary',{productId:product.id},foreign)).status).not.toBe('succeeded');expect((await dispatch('products.get_pricing',args,foreign)).status).not.toBe('succeeded');
  expect((await state()).rows).toEqual(initial);
  await db.update(pbv2TreeVersions).set({status:'DEPRECATED'}).where(eq(pbv2TreeVersions.id,v.id));
  const [replacement]=await db.insert(pbv2TreeVersions).values({organizationId,productId:product.id,status:'ACTIVE',schemaVersion:2,treeJson:tree,createdByUserId:userId}).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:replacement.id}).where(eq(products.id,product.id));
  expect((await dispatch('products.get_pricing',args)).status).not.toBe('succeeded');await request(app).post('/api/quotes/calculate').send(args).expect(409);
  expect((await dispatch('products.get_pricing',{...args,expectedTreeVersionId:replacement.id})).status).toBe('succeeded');
});


test('ordinary Hourly Service editor saves a tree-less Product without changing other pricing or its draft', async () => {
  const { organizationId, userId, app } = await staffFixture();
  const [product] = await db.insert(products).values({
    organizationId, name: 'Hourly Service fixture', description: 'Disposable hourly service',
    pricingProfileKey: 'hourly', pricingFormula: 'hours * hourly_rate', pricingEngine: 'pricingProfile',
    workflowIntent: 'service_fee', measurementMode: 'quantity_only', isService: true,
    requiresProductionJob: false, requiresProofApproval: false, isActive: true,
    pricingProfileConfig: { formulaVariables: { hourly_rate: 40, base_price: 3.75 } },
    priceBreaks: { enabled: false, type: 'quantity', tiers: [] },
  }).returning();
  const tree = { schemaVersion: 2, status: 'DRAFT', rootNodeIds: [], nodes: {}, edges: [],
    meta: { pricingProfileKey: 'hourly', pricingFormula: 'hours * hourly_rate', pricingFormulaVariables: { hourly_rate: 123 },
      pricingV2: { unitSystem: 'imperial', tierBasis: 'line_item_quantity', base: { perSqftCents: null, perPieceCents: null, minimumChargeCents: null } },
      billingUnit: { kind: 'hour', selectionKey: 'hours', step: 0.25 } } };
  const [draft] = await db.insert(pbv2TreeVersions).values({
    organizationId, productId:product.id, status:'DRAFT', treeJson:tree, schemaVersion:2, createdByUserId:userId,
  }).returning();
  const endpoint = '/api/products/' + product.id;
  const loaded = (await request(app).get(endpoint).expect(200)).body;
  expect(loaded).toMatchObject({ isActive: true, pbv2ActiveTreeVersionId: null });

  if (process.env.PH_HOURLY_EDITOR_BROWSER === '1') {
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable listener unavailable');
      const child = spawn(process.execPath, ['e2e/local-workspace-page-width/verify-hourly-product-edit.mjs',
        String(address.port), organizationId, userId, product.id], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(output)));
      });
      console.info(output.trim());
    } finally {
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }
  } else {
    const edit = { expectedUnversionedUpdatedAt: loaded.updatedAt,
      pricingProfileConfig: { formulaVariables: { hourly_rate: 50.25, base_price: 3.75 } } };
    await request(app).patch(endpoint).send(edit).expect(200);
    await request(app).patch(endpoint).send(edit).expect(409);
  }

  const saved = (await request(app).get(endpoint).expect(200)).body;
  expect(saved).toMatchObject({ isActive: true, pbv2ActiveTreeVersionId: null, priceBreaks: product.priceBreaks,
    pricingProfileConfig: { formulaVariables: { hourly_rate: 50.25, base_price: 3.75 } } });
  expect(await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId, product.id))).toEqual([draft]);

  // A browser that loaded a legacy Product cannot use that save path after
  // a version was published, even if it supplies the now-current timestamp.
  const activeTree = { ...tree, status: 'ACTIVE' };
  const [active] = await db.insert(pbv2TreeVersions).values({
    organizationId, productId:product.id, status:'ACTIVE', treeJson:activeTree,
    schemaVersion:2, createdByUserId:userId,
  }).returning();
  await db.update(products).set({ pbv2ActiveTreeVersionId: active.id }).where(eq(products.id, product.id));
  await request(app).patch(endpoint).send({ expectedUnversionedUpdatedAt: saved.updatedAt, description: 'Stale edit' }).expect(409);
}, 120_000);


test('Hourly Service uses final dollars with unrelated area pricing and old billable metadata', async () => {
  const { organizationId, userId, app, middleware } = await staffFixture();
  await registerOrderRoutes(app, middleware);
  const [customer] = await db.insert(customers).values({ organizationId, companyName:'Hourly test customer' }).returning();
  const [quote] = await db.insert(quotes).values({
    organizationId, customerId:customer.id, userId, status:'draft',
    totalPrice:'0', subtotal:'0',
  }).returning();
  const [order] = await db.insert(orders).values({
    organizationId, customerId:customer.id, createdByUserId:userId, orderNumber:randomUUID(), status:'new',
    state:'open', total:'0', subtotal:'0',
  }).returning();
  const fields = {
    organizationId, description:'Disposable hourly service',
    pricingProfileKey:'hourly', pricingFormula:'hours * hourly_rate', pricingEngine:'pricingProfile' as const,
    workflowIntent:'service_fee' as const, measurementMode:'quantity_only' as const, isService:true, isTaxable:false,
    requiresProductionJob:false, requiresProofApproval:false, isActive:true,
  };
  const [product, legacy] = await db.insert(products).values([
    {...fields, name:'Hourly Service independent rates fixture', pricingProfileConfig:{formulaVariables:{hourly_rate:60}}},
    {...fields, name:'Hourly Service unversioned rates fixture'},
  ]).returning();
  const treeJson = { schemaVersion:2, status:'ACTIVE', rootNodeIds:[], nodes:{}, edges:[], meta:{
    pricingProfileKey:'hourly', pricingFormula:'hours * hourly_rate', formulaOutputMeaning:'billable',
    shippingConfig:{shippingPolicy:'pickup_only',baseWeight:null},
    billingUnit:{kind:'hour', selectionKey:'hours', step:0.25},
    pricingV2:{unitSystem:'imperial', tierBasis:'line_item_quantity', base:{perSqftCents:5000, perPieceCents:null, minimumChargeCents:null}},
  }};
  const [tree, draft, legacyDraft] = await db.insert(pbv2TreeVersions).values([
    { organizationId, productId:product.id, status:'ACTIVE', treeJson, schemaVersion:2, createdByUserId:userId },
    { organizationId, productId:product.id, status:'DRAFT', treeJson:{...treeJson, status:'DRAFT'}, schemaVersion:2, createdByUserId:userId },
    { organizationId, productId:legacy.id, status:'DRAFT', treeJson:{...treeJson, status:'DRAFT'}, schemaVersion:2, createdByUserId:userId },
  ]).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:tree.id}).where(eq(products.id,product.id));

  const calculateQuote = (productId: string, quantity = 2) => request(app).post('/api/quotes/calculate').send({productId, quantity});
  const addQuoteLine = () => request(app).post('/api/quotes/' + quote.id + '/line-items').set('Idempotency-Key',String(Date.now()) + ':' + randomUUID())
    .send({productId:product.id,quantity:2,width:1,height:1,productName:product.name});
  const addOrderLine = (productId: string) => request(app).post('/api/order-line-items').set('Idempotency-Key',String(Date.now()) + ':' + randomUUID())
    .send({orderId:order.id,productId,description:'Hourly service',productType:'wide_roll',quantity:2,width:1,height:1,unitPrice:0,totalPrice:0});
  const oldQuote = (await addQuoteLine().expect(response => { if (response.status !== 200) throw Error('Quote line: ' + JSON.stringify(response.body)); })).body;
  const oldOrder = (await addOrderLine(product.id).expect(response => { if (response.status !== 200) throw Error('Order line: ' + JSON.stringify(response.body)); })).body;
  const priced = async () => ({
    quote:(await db.select({
      linePrice:quoteLineItems.linePrice, quantity:quoteLineItems.quantity, pricedAt:quoteLineItems.pricedAt,
      treeVersionId:quoteLineItems.pbv2TreeVersionId, snapshot:quoteLineItems.pbv2SnapshotJson,
    }).from(quoteLineItems).where(eq(quoteLineItems.id,oldQuote.id)))[0],
    order:(await db.select({
      unitPrice:orderLineItems.unitPrice, totalPrice:orderLineItems.totalPrice, quantity:orderLineItems.quantity,
      pricedAt:orderLineItems.pricedAt, treeVersionId:orderLineItems.pbv2TreeVersionId, snapshot:orderLineItems.pbv2SnapshotJson,
    }).from(orderLineItems).where(eq(orderLineItems.id,oldOrder.id)))[0],
  });
  const history = await priced();
  expect(Number(history.quote.linePrice)).toBe(120);
  expect(Number(history.order.totalPrice)).toBe(120);

  // Reproduce the screenshot with a genuinely empty hourly field. Catalog
  // changes below are local and deliberately leave the two saved lines alone.
  await db.update(products).set({pricingProfileConfig:null}).where(eq(products.id,product.id));
  const preview = (hourlyRate: number | null, perSqftCents: number) => request(app).post('/api/pbv2/pricing-preview').send({
    treeJson:{...treeJson, meta:{...treeJson.meta, pricingV2:{...treeJson.meta.pricingV2, base:{...treeJson.meta.pricingV2.base,perSqftCents}}}},
    quantity:2, formulaSourceMode:'profile', pricingProfileKey:'hourly', measurementMode:'quantity_only',
    pricingProfileConfig:{formulaVariables:{hourly_rate:hourlyRate}}, debug:true,
  }).expect(200);
  for (const [rate,area,total] of [[60,5000,120],[60,700,120],[60.25,700,120.5]] as const) {
    const result=await preview(rate, area);
    expect(result.body.data).toMatchObject({totalPrice:total, breakdown:{optionsPrice:0},
      debug:{variables:{hourly_rate:rate,hours:2},selectedRate:rate,baseRateUsed:null,quantityBasisUsed:'hours'}});
  }
  expect((await preview(null,700)).body).toMatchObject({success:false,errors:[expect.objectContaining({missingSymbol:'hourly_rate'})]});
  await addQuoteLine().expect(422);
  await addOrderLine(product.id).expect(422);

  if (process.env.PH_HOURLY_EDITOR_BROWSER === '1') {
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable listener unavailable');
      const child = spawn(process.execPath, ['e2e/local-workspace-page-width/verify-hourly-product-edit.mjs',
        String(address.port), organizationId, userId, product.id, product.id, legacy.id], { windowsHide:true, stdio:['ignore','pipe','pipe'] });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      await new Promise<void>((resolve,reject) => {
        child.once('error',reject);
        child.once('exit',code => code === 0 ? resolve() : reject(new Error(output)));
      });
      console.info(output.trim());
    } finally {
      await new Promise<void>((resolve,reject) => listener.close(error => error ? reject(error) : resolve()));
    }
  } else {
    const current = (await request(app).get('/api/products/' + product.id).expect(200)).body;
    await request(app).post('/api/products/' + product.id + '/save-live-configuration').send({
      expectedProductUpdatedAt:current.updatedAt, expectedActiveTreeVersionId:tree.id,
      product:{pricingProfileConfig:{formulaVariables:{hourly_rate:60.25}}},
      treeJson:{...treeJson,meta:{...treeJson.meta,pricingFormulaVariables:{hourly_rate:60.25},
        pricingV2:{...treeJson.meta.pricingV2,base:{...treeJson.meta.pricingV2.base,perSqftCents:700}}}},
      confirmWarnings:true,
    }).expect(200);
  }

  const freshCalc = (await calculateQuote(product.id).expect(200)).body;
  expect(freshCalc).toMatchObject({linePrice:120.5, pbv2SnapshotJson:{pbv2PricingSnapshot:{
    formulaVariables:{hours:2,hourly_rate:60.25},formulaOutputMeaning:'final_price',
  }}});
  expect(Number((await addQuoteLine().expect(200)).body.linePrice)).toBe(120.5);
  expect(Number((await calculateQuote(product.id, 1.25).expect(200)).body.linePrice)).toBe(75.31);
  const orderLine = (await addOrderLine(product.id).expect(200)).body;
  expect(Number(orderLine.totalPrice)).toBe(120.5);
  const [savedOrderLine] = await db.select().from(orderLineItems).where(eq(orderLineItems.id,orderLine.id));
  expect(savedOrderLine.pbv2SnapshotJson).toMatchObject({pbv2PricingSnapshot:{
    formulaVariables:{hours:2,hourly_rate:60.25},formulaOutputMeaning:'final_price',
  }});
  const legacyQuote = await calculateQuote(legacy.id);
  const legacyOrder = await addOrderLine(legacy.id);
  expect(legacyQuote.status).toBeGreaterThanOrEqual(400);
  expect(legacyOrder.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(legacyQuote.body)).toMatch(/PBV2 (tree|pricing|configuration)/i);
  const { loadPricingTreeForProduct } = await import('../services/pricing/PricingService');
  const [savedLegacy] = await db.select().from(products).where(eq(products.id,legacy.id));
  await expect(loadPricingTreeForProduct(organizationId,savedLegacy)).rejects.toThrow('does not have an active PBV2 tree');
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.productId,legacy.id)))).toHaveLength(0);
  expect(await priced()).toEqual(history);
  expect((await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,draft.id)))[0]).toEqual(draft);
  expect((await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,legacyDraft.id)))[0]).toEqual(legacyDraft);
}, 200_000);

test('catalog administration: native and ordinary reads, reviewed design changes and cascade deletion',async()=>{
  const {organizationId,userId,app,actor,registry,gateway}=await staffFixture();
  const other=await staffFixture();
  const [p,inactive,foreign]=await db.insert(products).values([
    {organizationId,name:'Active',description:'private catalog text',storefrontVisible:false},
    {organizationId,name:'Inactive',description:'',isActive:false},
    {organizationId:other.organizationId,name:'Foreign',description:''},
  ]).returning();
  const context={scope:{organizationId,userId},actor,permissions:actor.permissions,conversationId:randomUUID()} as any;
  const dispatch=(operation:string,args:object={},ctx=context)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:ctx});
  const read=async(operation:string,args:object={})=>{const r=await dispatch(operation,args);expect(r.status).toBe('succeeded');return r.result?.data;};
  const list=(await request(app).get('/api/products?activeOnly=1').expect(200)).body;
  expect(list.map((x:any)=>x.id)).toEqual([p.id]);
  expect(await read('products.list_catalog',{activeOnly:true})).toEqual([{id:p.id,name:p.name,isActive:true,requiresDesign:false,requiresPrepress:list[0].requiresPrepress}]);
  for(const [operation,path] of [['pricing.preview_variables','variables'],['pricing.preview_reference','reference']]){
    const native=(await request(app).get(`/api/pbv2/pricing-preview/${path}`).expect(200)).body;
    expect(await read(operation)).toEqual(native.data);
  }
  const storefront=(await request(app).get('/api/admin/products/storefront-enable-preview').expect(200)).body;
  expect(storefront).toMatchObject({totalActive:1,needingEnablement:1});expect(await read('products.preview_storefront_enablement')).toEqual(storefront);
  const url=`/api/products/${p.id}/design-config`;
  expect((await request(app).get(url).expect(200)).body.data).toBeNull();
  const initial=(await request(app).put(url).send({requiresDesign:true}).expect(200)).body.data;
  expect(JSON.parse(JSON.stringify(await read('products.design_config',{productId:p.id})))).toEqual(initial);
  await request(app).put(`/api/products/${foreign.id}/design-config`).send({requiresDesign:true}).expect(404);
  expect((await dispatch('products.design_config',{productId:foreign.id})).status).not.toBe('succeeded');
  const config={productId:p.id,config:{estimatedDesignMinutes:12}};
  expect((await dispatch('products.save_design_config',config,{...context,actor:{...actor,organizationRole:'staff'}})).status).not.toBe('succeeded');
  const edit=await dispatchNativeGoFixture(app,gateway,actor,'products.save_design_config',config);
  expect((await request(app).get(url)).body.data.estimatedDesignMinutes).not.toBe(12);
  await edit.go().expect(200);expect((await request(app).get(url)).body.data.estimatedDesignMinutes).toBe(12);
  const args={productId:p.id};const plan=await registry.preview('products.delete',actor,args);
  expect(plan.preview.details.effects).toEqual(expect.arrayContaining([expect.objectContaining({table:'product_design_configs',id:initial.id,action:'delete'})]));
  const stale=await dispatchNativeGoFixture(app,gateway,actor,'products.delete',args);
  await request(app).put(url).send({estimatedDesignMinutes:22}).expect(200);
  await stale.go().expect(409);await request(app).get(url).expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'products.delete',args)).go().expect(200);
  await request(app).get(url).expect(404);await request(app).delete(`/api/products/${inactive.id}`).expect(200);
  await request(app).delete(`/api/products/${foreign.id}`).expect(404);
  expect((await db.select().from(products).where(eq(products.id,foreign.id)))).toHaveLength(1);
});

test('staff variant HTTP CRUD uses the mounted registry and does not authorize by known IDs',async()=>{
  const {app,registry,organizationId}=await staffFixture();
  const other=await staffFixture();
  const [mine,foreign]=await db.insert(products).values([organizationId,other.organizationId].map(org=>({organizationId:org,name:'Catalog',description:''}))).returning();
  const execute=jest.spyOn(registry,'execute'),read=jest.spyOn(registry,'read');
  const url=`/api/products/${mine.id}/variants`,fields={name:'Gloss',basePricePerSqft:'2.50',displayOrder:1};
  const created=await request(app).post(url).send(fields).expect(200);
  expect(created.body).toMatchObject({name:'Gloss',productId:mine.id,basePricePerSqft:'2.5000'});
  expect(execute).toHaveBeenCalledWith('products.edit_variant',expect.objectContaining({organizationId}),{productId:mine.id,change:{kind:'create',fields}},expect.anything());
  expect((await request(app).get(url).expect(200)).body).toEqual([created.body]);
  expect(read).toHaveBeenCalledWith('products.variants',expect.objectContaining({organizationId}),{productId:mine.id});
  const otherVariant=await request(other.app).post(`/api/products/${foreign.id}/variants`).send(fields).expect(200);
  await request(app).patch(`${url}/${otherVariant.body.id}`).send({name:'forbidden'}).expect(404);
  await request(app).delete(`/api/products/${foreign.id}/variants/${otherVariant.body.id}`).expect(404);
  expect((await request(app).patch(`${url}/${created.body.id}`).send({name:'Matte'}).expect(200)).body.name).toBe('Matte');
  expect((await request(app).delete(`${url}/${created.body.id}`).expect(200)).body).toEqual({message:'Product variant deleted successfully'});
});

test('legacy CSV template and export are native delivery; staged GO rolls back late failures and consumes exactly once',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const csv=(await request(app).get('/api/products/csv-template').expect(200)).text;
  expect(csv).toContain('Business Cards');
  const source=(await request(app).post('/api/products/import/stage').send({csvData:csv}).expect(201)).body;
  const input={sourceId:source.sourceId};const load=()=>db.select().from(products).where(eq(products.organizationId,organizationId));
  const review=await dispatchNativeGoFixture(app,gateway,actor,'products.import_csv',input);
  expect(await load()).toEqual([]);
  await expect(db.transaction(async tx=>{await registry.execute('products.import_csv',actor,input,tx);throw Error('forced outer rollback');})).rejects.toThrow('forced outer rollback');
  expect(await load()).toEqual([]);
  await review.go().expect(200);await review.go().expect(200);
  expect(await load()).toHaveLength(2);
  const exportData=(await request(app).get('/api/products/export').expect(200)).text;expect(exportData).toContain('Lamination');
  expect(JSON.stringify(await registry.readWithReceipt('products.export_csv',actor,{}))).not.toContain('Lamination');
  const bad='Type,Product Name,Measurement Mode\nPRODUCT,First,quantity_only\nPRODUCT,Second,bad';
  await request(app).post('/api/products/import').send({csvData:bad}).expect(400);expect(await load()).toHaveLength(2);
  const [csvProduct]=await load();
  const endpoint=`/api/products/${csvProduct.id}/pbv2`;
  expect((await request(app).get(`${endpoint}/tree`).expect(200)).body.data).toMatchObject({draft:null,active:null});
  const treeJson={schemaVersion:2,status:'DRAFT',nodes:{},edges:[],rootNodeIds:[],meta:{pricingV2:{base:{perPieceCents:250}}}};
  await request(app).put(`${endpoint}/draft`).send({treeJson,createDraft:true,skipAutoActivation:true}).expect(200);
  await expectConfigurationRoundTrips(app,csvProduct.id);
});

test('product manifest stage is independently discoverable and executable through native HTTP and selected-original GO',async()=>{
  const {app,actor,registry,gateway,organizationId,userId}=await staffFixture();
  const operation='products.stage_csv',endpoint='/api/products/import/stage';
  expect((await registry.inspect(operation,actor)).id).toBe(operation);
  expect(registry.coverage().find(o=>o.id===operation)?.transports).toContainEqual({method:'POST',path:endpoint});
  const csv=(await request(app).get('/api/products/csv-template').expect(200)).text;
  const native=(text:string)=>request(app).post(endpoint).send({csvData:text});
  const sources=async()=>(await db.execute(sql`select id from product_csv_sources where organization_id=${organizationId} and user_id=${userId} order by id`)).rows;
  const live=()=>db.select({id:products.id}).from(products).where(eq(products.organizationId,organizationId));
  const repo=new DrizzleAssistantRepository(),scope={userId,organizationId},conversationId=(await repo.createConversation(scope)).id;
  const attachmentId=randomUUID(),fileId=randomUUID(),provider=randomUUID(),filename='product-groups.csv',mimeType='text/csv',bytes=Buffer.from(csv);
  const root=await mkdtemp(path.join(process.cwd(),'.tmp-product-original-')),prevRoot=process.env.FILE_STORAGE_ROOT;
  process.env.FILE_STORAGE_ROOT=root;
  try{
    await writeFile(path.join(root,filename),bytes);
    await db.insert(storageProviderConfigs).values({id:provider,organizationId,providerType:'local_filesystem',role:'canonical',displayName:'Test catalog storage',status:'validated',configJson:{}});
    await db.insert(fileRecords).values({id:fileId,organizationId,createdByUserId:userId,originalFilename:filename,mimeType,sizeBytes:bytes.length,checksum:createHash('sha256').update(bytes).digest('hex'),lifecycleState:'stored_hot'});
    await db.insert(storagePlacements).values({fileRecordId:fileId,providerConfigId:provider,localPathRef:filename,sizeBytes:bytes.length});
    await db.insert(aiMessageAttachments).values({id:attachmentId,orgId:organizationId,conversationId,uploadedByUserId:userId,fileRecordId:fileId,originalFilename:filename,mimeType,sizeBytes:bytes.length});
    const staff={...actor,email:null,ipAddress:null,userAgent:null};
    const context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false});
    const correlationId=randomUUID(),goal='Stage the attached product manifest, do not import it';
    const bound={...staff,sourceContext:{conversationId,activeAttachmentIds:[attachmentId]}};
    await expect(registry.preview(operation,actor,{attachmentId})).rejects.toThrow();
    await expect(registry.preview(operation,bound,{attachmentId,path:filename})).rejects.toThrow();
    await expect(registry.preview(operation,{...bound,userId:randomUUID()},{attachmentId})).rejects.toThrow();
    const reviewed=await gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:{attachmentId}},context:{scope,actor:staff,context,correlationId,conversationId,activeAttachmentIds:[attachmentId],permissions:actor.permissions,goal}});
    expect(reviewed.status).toBe('succeeded');
    const turn=await repo.createFoundationTurn({...scope,actor:staff,conversationId,correlationId,context,message:goal,response:'Prepared manifest',attachmentIds:[attachmentId],structuredCards:reviewed.presentation!.cards});
    const prepared=(await request(app).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn!.turnId,context}).expect(201)).body.data;
    const go=()=>request(app).post(`/api/assistant/plans/${prepared.plan.id}/confirmations`).send({expectedPlanVersion:prepared.plan.planVersion,confirmationToken:prepared.confirmationToken,context});
    expect(await sources()).toEqual([]);expect(await live()).toEqual([]);
    await writeFile(path.join(root,filename),Buffer.alloc(bytes.length,65));await go().expect(409);expect(await sources()).toEqual([]);
    await writeFile(path.join(root,filename),bytes);await go().expect(200);const staged=await sources();expect(staged).toHaveLength(1);
    await go().expect(200);const same=(await native(csv).expect(201)).body;expect(same.sourceId).toBe(staged[0].id);expect(same.groups.length).toBe(2);expect(await sources()).toEqual(staged);
    const snapshot=await registry.preview(operation,bound,{attachmentId});
    expect(snapshot.preview.details.batches).toEqual([{counts:same.counts,groups:same.groups}]);
    const replaced=(await native(csv.replaceAll('Business Cards','Different Cards')).expect(201)).body;
    expect(replaced.sourceId).not.toBe(same.sourceId);expect(await sources()).toEqual([{id:replaced.sourceId}]);
    expect((await registry.preview(operation,bound,{attachmentId})).revision).not.toBe(snapshot.revision);
    await expect(registry.preview('products.import_csv',actor,{sourceId:same.sourceId})).rejects.toThrow();expect(await live()).toEqual([]);
  }finally{if(prevRoot===undefined)delete process.env.FILE_STORAGE_ROOT;else process.env.FILE_STORAGE_ROOT=prevRoot;await rm(root,{recursive:true,force:true});}
});

test('native patch and options share tenant-targeted execution, reject foreign parents, roll back field combinations',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const [p,q]=await db.insert(products).values(['Banner','Other'].map(name=>({name,organizationId,description:''}))).returning();
  const fields={name:'Lamination',type:'toggle',displayOrder:0,setupCost:1};
  const opt=(await request(app).post(`/api/products/${p.id}/options`).send(fields).expect(200)).body;
  const op=await dispatchNativeGoFixture(app,gateway,actor,'products.edit_option',{productId:p.id,change:{kind:'update',id:opt.id,form:{name:'Gloss finish'}}});await op.go().expect(200);
  expect((await request(app).get(`/api/products/${p.id}/options`).expect(200)).body[0].name).toBe('Gloss finish');
  await request(app).post(`/api/products/${q.id}/options`).send({...fields,parentOptionId:opt.id}).expect(400);
  await request(app).patch(`/api/products/${p.id}`).send({category:'new',workflowIntent:'service_fee'}).expect(200);
  const args={productId:p.id,form:{category:'final'}};
  await expect(db.transaction(async tx=>{await registry.execute('products.patch',actor,args,tx);throw Error('rollback patch');})).rejects.toThrow('rollback patch');
  expect((await db.select().from(products).where(eq(products.id,p.id)))[0]).toMatchObject({category:'new',measurementMode:'quantity_only'});
  await (await dispatchNativeGoFixture(app,gateway,actor,'products.patch',args)).go().expect(200);
  expect((await db.select().from(products).where(eq(products.id,p.id)))[0].category).toBe('final');
  const [material]=await db.insert(materials).values({organizationId,name:'Native banner stock',sku:randomUUID(),type:'roll',costPerUnit:'4.50'}).returning();
  const selection={productId:p.id,form:{primaryMaterialId:material.id,category:'paired'}};
  const reviewed=await dispatchNativeGoFixture(app,gateway,actor,'products.patch',selection);
  await db.update(materials).set({isActive:false}).where(eq(materials.id,material.id));
  expect((await reviewed.go()).status).not.toBe(200);
  expect((await db.select().from(products).where(eq(products.id,p.id)))[0]).toMatchObject({category:'final',primaryMaterialId:null});
  await db.update(materials).set({isActive:true}).where(eq(materials.id,material.id));
  expect((await request(app).patch(`/api/products/${p.id}`).send(selection.form).expect(200)).body.primaryMaterialId).toBe(material.id);
});

test('large CSV stages complete independent groups and diagnostics dispatch has no provider or environment fields',async()=>{
  const {app,actor,registry,organizationId,gateway}=await staffFixture();
  const csvData=['Type,Product Name,Variant Name,Base Price Per Sqft',...Array.from({length:101},(_,i)=>`PRODUCT,Banner ${i},,`),'VARIANT,Banner 100,Gloss,2.50'].join('\n');
  const {batches}= (await request(app).post('/api/products/import').send({csvData}).expect(200)).body;
  expect(batches.map((b:any)=>b.counts.products)).toEqual([100,1]);
  expect(await db.select().from(products).where(eq(products.organizationId,organizationId))).toHaveLength(0);
  const other=await staffFixture();await expect(other.registry.preview('products.import_csv',other.actor,{sourceId:batches[1].sourceId})).rejects.toThrow();
  await (await dispatchNativeGoFixture(app,gateway,actor,'products.import_csv',{sourceId:batches[1].sourceId})).go().expect(200);
  const [p]=await db.select().from(products).where(eq(products.organizationId,organizationId));expect(p.name).toBe('Banner 100');
  expect(await db.select().from(productVariants).where(eq(productVariants.productId,p.id))).toHaveLength(1);
  const native=await request(app).get('/api/admin/product-intake-wizard/ai-readiness').expect(200);
  expect(native.body.data).toHaveProperty('managedEnv');
  const dispatch=await registry.readWithReceipt('product_intake.readiness',actor,{});expect(dispatch.data).toEqual({enabled:native.body.data.enabled,featureReviewEnabled:native.body.data.featureReviewEnabled,canAttemptLiveAi:native.body.data.canAttemptLiveAi});
});

test('active products require an explicit draft, and overrides stay independent of configuration saves',async()=>{
  const {organizationId,app,actor,gateway,registry}=await staffFixture();
  await db.update(organizations).set({pbv2ActivationMode:'auto_on_save'}).where(eq(organizations.id,organizationId));
  const [p]=await db.insert(products).values({organizationId,name:'Auto',description:''}).returning();
  const treeJson={schemaVersion:2,status:'DRAFT',nodes:{},edges:[],rootNodeIds:[],meta:{pricingV2:{base:{perPieceCents:250}}}};
  const base=`/api/products/${p.id}/pbv2`;
  await request(app).put(`${base}/draft`).send({treeJson}).expect(409);
  expect(await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,p.id))).toHaveLength(0);
  const saved=await request(app).post(`/api/products/${p.id}/save-live-configuration`).send({
    expectedProductUpdatedAt:p.updatedAt.toISOString(),expectedActiveTreeVersionId:null,product:{},treeJson,confirmWarnings:true,
  }).expect(200);
  const activeId=saved.body.data.activeTreeVersionId;
  expect(activeId).toEqual(expect.any(String));
  const reviewed=await dispatchNativeGoFixture(app,gateway,actor,'products.edit_draft_configuration',{
    productId:p.id,treeJson,createDraft:true,
  });await reviewed.go().expect(200);
  expect((await db.select().from(products).where(eq(products.id,p.id)))[0].pbv2ActiveTreeVersionId).toBe(activeId);
  const v=await request(app).post(`${base}/override/save`).send({treeJsonText:JSON.stringify(treeJson),enable:true}).expect(200);
  expect(v.body.data.enabled).toBe(true);
  await (await dispatchNativeGoFixture(app,gateway,actor,'products.edit_override',{productId:p.id,change:{kind:'disable'}})).go().expect(200);
  expect((await request(app).get(`${base}/override`).expect(200)).body.data).toMatchObject({enabled:false,treeVersionId:v.body.data.treeVersionId});
  expect(JSON.stringify(await registry.readWithReceipt('products.override',actor,{productId:p.id}))).not.toContain('perPieceCents');
  const live = (await request(app).get(`/api/products/${p.id}`).expect(200)).body;
  const deactivated = await request(app).post(`/api/products/${p.id}/save-live-configuration`).send({
    expectedProductUpdatedAt:live.updatedAt,expectedActiveTreeVersionId:activeId,product:{isActive:false},
    treeJson:live.optionTreeJson,confirmWarnings:true,
  }).expect(200);
  expect(deactivated.body.data.product.isActive).toBe(false);
});

test('wizard platform access uses current database flags even for a known operation and stale HTTP identity',async()=>{
  const {userId,app,actor,registry}=await staffFixture({platformDeveloper:true,organizationRole:'member'});
  await request(app).get('/api/admin/product-intake-wizard/sessions').expect(200);
  await db.update(users).set({isPlatformDeveloper:false}).where(eq(users.id,userId));
  await expect(registry.read('product_intake.list',actor,{})).rejects.toThrow();
  expect((await request(app).get('/api/admin/product-intake-wizard/sessions')).status).not.toBe(200);
});

test('portable JSON export is delivered natively and its import is scoped to the importing actor',async()=>{
  const source=await staffFixture(),destination=await staffFixture();
  const [product]=await db.insert(products).values({organizationId:source.organizationId,name:'Portable product',description:'Import test',isActive:false}).returning();
  const exported=await request(source.app).get(`/api/admin/products/export?productIds=${product.id}`).expect(200);
  const run=jest.spyOn(destination.registry,'execute');
  const planned=await request(destination.app).post('/api/admin/products/import?dryRun=true').send(exported.body).expect(200);
  expect(planned.body.counts.create).toBe(1);
  const load=()=>db.select().from(products).where(eq(products.organizationId,destination.organizationId));
  expect(await load()).toEqual([]);
  const applied=await request(destination.app).post('/api/admin/products/import').send(exported.body).expect(200);
  expect(applied.body.counts.created).toBe(1);
  expect((await load())[0].name).toBe(product.name);
  expect(run.mock.calls.map(call=>call[0])).toEqual(['products.import_catalog','products.import_catalog']);
});

test('reviewing a priced option does not modify catalog data; one GO publishes its reviewed area rate and preserves the draft', async () => {
  const {organizationId,userId,app,actor,gateway} = await staffFixture();
  const [product] = await db.insert(products).values({organizationId,name:'Synthetic banner',description:'Price by area',isActive:true,updatedAt:new Date()}).returning();
  const tree = {schemaVersion:2,status:'ACTIVE',rootNodeIds:['weight'],edges:[],meta:{pricingV2:{base:{perSqftCents:100}}},nodes:{weight:{id:'weight',kind:'question',type:'INPUT',status:'ENABLED',key:'weight',label:'Weight',input:{type:'select',valueType:'ENUM',selectionKey:'weight',defaultValue:'13oz'},pricingImpact:[],weightImpact:[],choices:[{value:'13oz',label:'13oz Banner',sortOrder:0,pricingOverride:{mode:'set_base_rate',unit:'perSqft',appliesTo:'area',amount:150,label:'13oz Banner'}}]}}};
  const [active, draft] = await db.insert(pbv2TreeVersions).values((['ACTIVE','DRAFT'] as const).map(status => ({organizationId,productId:product.id,status,schemaVersion:2,treeJson:{...tree,status},createdByUserId:userId,updatedByUserId:userId}))).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:active.id,optionTreeJson:tree}).where(eq(products.id,product.id));
  const versions = () => db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
  const args = {productId:product.id,confirmWarnings:true,product:{shopName:'Banner Shop',category:'Wide Format'},builder:{pricingV2:{base:{perSqftCents:250}},options:[{kind:'update_choice_selling_rate',input:'Weight',choice:'13oz Banner',priceCents:275,basis:'per_square_foot'},{kind:'add_group',group:{key:'finishing',label:'Finishing'}},{kind:'add_input',group:'finishing',input:{selectionKey:'finish',label:'Finish',type:'text',visibilityRules:[{type:'equals',selectionKey:'weight',value:'13oz'}]}}]}};
  await staffOperationsFor(app).preview('products.edit_live_configuration',actor,args);
  const staged = await dispatchNativeGoFixture(app,gateway,actor,'products.edit_live_configuration',args);
  expect(await versions()).toHaveLength(2);
  expect((await versions()).find(v=>v.id===active.id)?.treeJson).toEqual(tree);
  const confirmed=await staged.go();expect([confirmed.status,confirmed.body.error ?? confirmed.body.message ?? null]).toEqual([200,null]);
  await staged.go();
  const saved = await versions();
  expect(saved).toHaveLength(3);
  expect(saved.find(v=>v.id === draft.id)).toEqual(draft);
  expect(saved.find(v=>v.id === active.id)?.status).toBe('DEPRECATED');
  const live = saved.find(v=>v.status==='ACTIVE');
  expect(live?.treeJson.nodes.weight.choices[0].pricingOverride.amount).toBe(275);
  const [fresh] = await db.select().from(products).where(eq(products.id,product.id));
  expect(fresh.pbv2ActiveTreeVersionId).toBe(live?.id);
  expect(fresh.shopName).toBe('Banner Shop');
  expect(live?.treeJson.meta.pricingV2.base.perSqftCents).toBe(250);
  expect(Object.values(live!.treeJson.nodes)).toContainEqual(expect.objectContaining({visibility:{rules:[{type:'equals',selectionKey:'weight',value:'13oz'}]}}));
});

test('combined product form previews effective service defaults and rejects unknown tenant references',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const args={name:'Design fee',description:'One fee per job',shopName:'Service desk',workflowIntent:'service_fee',measurementMode:'dimensions_required',requiresProductionJob:true,requiresProofApproval:true,storefrontVisible:false,pricingMode:'quantity',allowZeroPrice:false};
  await expect(registry.preview('products.create',actor,{form:{...args,pricingFormulaId:randomUUID()}})).rejects.toThrow('pricing formula');
  const reviewed=await registry.preview('products.create',actor,{form:args});
  expect(reviewed.preview.details.product).toMatchObject({measurementMode:'quantity_only',requiresProductionJob:false,requiresProofApproval:false});
  const staged=await dispatchNativeGoFixture(app,gateway,actor,'products.create',{form:args});
  const load=()=>db.select().from(products).where(eq(products.organizationId,organizationId));
  expect(await load()).toHaveLength(0);
  await staged.go().expect(200);
  expect(await load()).toEqual([expect.objectContaining({shopName:'Service desk',measurementMode:'quantity_only',requiresProductionJob:false,requiresProofApproval:false,storefrontVisible:false})]);
});

const selectOption = (key:string, choices:Array<{value:string;label:string;pricingImpact?:unknown[]}>) => ({
  id:key, key, label:key, kind:'question', type:'INPUT', status:'ENABLED', displayOrder:0,
  ui:{groupKey:'options',sortOrder:0},
  input:{type:'select',valueType:'ENUM',selectionKey:key,defaultValue:choices[0].value},choices,
});
const singleOptionTree = (option:ReturnType<typeof selectOption>, perSqftCents:number) => ({
  schemaVersion:2,status:'DRAFT',rootNodeIds:[option.id],
  nodes:{ options:{id:'options',key:'options',label:'Options',type:'GROUP',kind:'group',status:'ENABLED',displayOrder:0,ui:{sortOrder:0}},
    [option.id]:option },
  edges:[{id:'options_'+option.id,fromNodeId:'options',toNodeId:option.id,status:'DISABLED',priority:0,
    condition:{op:'EXISTS',value:{op:'literal',value:true}}}],
  meta:{pricingV2:{base:{perSqftCents}}},
});
const originalQuantityTree = {
  schemaVersion:2,status:'DRAFT',rootNodeIds:[],edges:[],nodes:{},
  meta:{pricingV2:{base:{perPieceCents:250}},formulaOutputMeaning:'final_price'},
};

function portableLayoutFixture() {
  const base = singleOptionTree(selectOption('z_setup',[{value:'standard',label:'Standard'}]),200);
  const {displayOrder:_displayOrder, ...setup} = base.nodes.options;
  const finish = selectOption('a_finish',[{value:'none',label:'None'},{value:'yes',label:'Yes',pricingImpact:[
    {mode:'addPerUnit',unit:'perPiece',centsPerUnit:62.5}, {mode:'addPercent',percent:10},
  ]}]);
  return {...base,rootNodeIds:['z_setup','a_finish'],nodes:{...base.nodes,
    options:{...setup,ui:{sortOrder:20}},
    finishing:{...setup,id:'finishing',key:'finishing',label:'Finishing',ui:{sortOrder:30}},
    a_finish:{...finish,ui:{groupKey:'finishing',sortOrder:0},visibility:{rules:[{type:'equals',selectionKey:'z_setup',value:'standard'}]}},
  },edges:[...base.edges,{...base.edges[0],id:'finishing_edge',fromNodeId:'finishing',toNodeId:'a_finish'}]};
}

test.each(['manual', 'duplicate draft', 'duplicate active', 'catalog import', 'legacy clone approval'] as const)(
  'PBV2 %s creation opens cleanly and survives save, publish and repeated saves', async (origin) => {
    const fixture=await staffFixture();
    const tree=portableLayoutFixture();
    const created=await request(fixture.app).post('/api/products').send({name:'Portable layout',description:'Synthetic',isActive:false}).expect(200);
    const sourceId=created.body.id;
    let app=fixture.app, productId=sourceId;
    if (origin==='manual') {
      await request(app).put(`/api/products/${sourceId}/pbv2/draft`).send({treeJson:tree,skipAutoActivation:true}).expect(200);
    } else {
      // A historical source can lack the editor ranks even though its option and pricing rules are valid.
      const status=origin==='duplicate draft'?'DRAFT':'ACTIVE';
      const [source]=await db.insert(pbv2TreeVersions).values({organizationId:fixture.organizationId,productId:sourceId,
        status,schemaVersion:2,treeJson:{...tree,status},createdByUserId:fixture.userId}).returning();
      if (status==='ACTIVE') await db.update(products).set({pbv2ActiveTreeVersionId:source.id,optionTreeJson:source.treeJson}).where(eq(products.id,sourceId));
      if (origin==='catalog import') {
        const exported=await request(app).get(`/api/admin/products/export?productIds=${sourceId}`).expect(200);
        const destination=await staffFixture();
        app=destination.app;
        const applied=await request(app).post('/api/admin/products/import').send(exported.body).expect(200);
        expect(applied.body.counts.created).toBe(1);
        const [imported]=await db.select().from(products).where(eq(products.organizationId,destination.organizationId));
        productId=imported.id;
        const current=(await request(app).get(`/api/products/${productId}/pbv2/tree`).expect(200)).body.data;
        expectDraftOpensWithoutRepairs(current.active.treeJson);
      } else if (origin==='legacy clone approval') {
        const clone = new CloneInactiveProductDraftService(createDrizzleCloneInactiveProductDraftStore());
        const actor={organizationId:fixture.organizationId,actorUserId:fixture.userId};
        const plan=await clone.prepareProposal({...actor,sourceProductId:sourceId,requestedChanges:{newName:'Approved legacy clone'}});
        const result=await clone.execute({...actor,proposalId:plan.id,proposalFingerprint:plan.fingerprint,idempotencyKey:randomUUID()});
        productId=result.productId;
      } else {
        const duplicate=await request(app).post(`/api/products/${sourceId}/duplicate`).send({}).expect(200);
        const [copy]=await db.select().from(products).where(and(eq(products.organizationId,fixture.organizationId),eq(products.name,'Portable layout (Copy)')));
        expect(duplicate.body).toBeTruthy();
        productId=copy.id;
      }
      const [original]=await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,source.id));
      expect(original.treeJson).toEqual(source.treeJson);
    }
    const {draft}= (await request(app).get(`/api/products/${productId}/pbv2/tree`).expect(200)).body.data;
    expect(draft.treeJson).toMatchObject({rootNodeIds:tree.rootNodeIds,nodes:{
      options:{displayOrder:0},finishing:{displayOrder:1},a_finish:tree.nodes.a_finish,
    }});
    await expectConfigurationRoundTrips(app,productId);
  },
);

test('PBV2 legacy configured approval creates an editable tree and round-trips', async () => {
  const {app,organizationId,userId}=await staffFixture();
  const option = (proposalKey:string) => ({proposalKey,name:proposalKey,required:true as const,selectionMode:'single' as const,
    values:[{value:'standard',label:'Standard'}]});
  const specification:ComplexProductSpecification = {kind:'configurable_product',name:'Legacy configured fixture',description:'Synthetic',category:'Print',taxable:true,
    measurementMode:'quantity_only',minimumChargeCents:200,optionGroups:[option('z_size'),option('a_finish')],
    pricing:{kind:'two_dimensional_per_piece',rowKey:'z_size',columnKey:'a_finish',rowValues:['standard'],columnValues:['standard'],
      cells:{[complexProductMatrixCellKey('standard','standard')]:200}},
    review:{assumptions:[],warnings:[],blockers:[],unsupportedRelationships:[]}};
  const fingerprint=createHash('sha256').update(JSON.stringify(specification)).digest('hex');
  const [proposal]=await db.insert(aiConfigurableProductProposals).values({orgId:organizationId,actorUserId:userId,specification,fingerprint,status:'proposed'}).returning();
  const result=await createComplexProductDraft({organizationId,proposalId:proposal.id,fingerprint,actorUserId:userId,idempotencyKey:randomUUID()});
  await expectConfigurationRoundTrips(app,result.productId);
});

test('PBV2 Product Intent approval creates an editable tree and round-trips', async () => {
  const {app,organizationId,userId}=await staffFixture();
  const intent=parseProductDraftIntent({contractVersion:1,intentId:randomUUID(),organizationId,revision:1,state:'ready_for_review',operation:'new_product',
    identity:{name:'Approved Product Intent fixture',description:'Synthetic',category:{state:'resolved',id:'print',label:'Print'}},
    lifecycle:{productStatus:'inactive',published:false},measurement:{mode:'dimensions_required'},quantity:{behavior:'customer_entered',minimum:1},
    pricing:{model:'scalar',unit:'per_square_foot',priceCents:200},material:{state:'explicitly_unset'},
    optionGroups:[{key:'finish',label:'Finish',required:true,selectionMode:'single',values:[{key:'standard',label:'Standard',isDefault:true}]}],
    workflow:{kind:'standard_production',requiresProofApproval:false,requiresProductionJob:false},
    production:{route:{state:'explicitly_unset'},configuration:{}},visibility:{catalogVisible:false},unresolvedFields:[],fieldMetadata:{},revisionMetadata:{parentRevision:0},operationContext:{}});
  const result=await createCanonicalProductDraftExecutionWriter().execute({intent,organizationId,actorUserId:userId,idempotencyKey:randomUUID()});
  await expectConfigurationRoundTrips(app,result.productId);
});

test('PBV2 option group template import preserves existing runtime ordering through save and publish', async () => {
  const {app}=await staffFixture();
  const {body:product}=await request(app).post('/api/products').send({name:'Template layout',description:'Synthetic',isActive:false}).expect(200);
  const base=portableLayoutFixture();
  const template=singleOptionTree(selectOption('trim',[{value:'none',label:'None'}]),200);
  const imported=cloneTemplateIntoTree(base,{...template,rootGroupId:'options'},{importInstanceId:'test_layout'});
  if (!imported.ok) throw new Error(JSON.stringify(imported));
  expect(imported.tree.rootNodeIds.slice(0,2)).toEqual(base.rootNodeIds);
  expect(imported.tree.nodes[imported.importedGroupId].key).not.toBe(base.nodes.options.key);
  const saved=await request(app).put(`/api/products/${product.id}/pbv2/draft`).send({treeJson:imported.tree,skipAutoActivation:true});
  expect([saved.status,saved.body.findings]).toEqual([200,undefined]);
  await expectConfigurationRoundTrips(app,product.id);
});

test.each(['SM100 reusable roll pricing','substantial changes to a catalog configuration','original formula without a template'])(
  'ordinary configured Product creation uses one GO for %s',async scenario=>{
    const operations:string[]=[];
    let creation:Record<string,unknown>;
    let sourceId:string|undefined;
    let sourceTreeId:string|undefined;
    let expected:number[];
    const call=(operation:string,input:Record<string,unknown>)=>({toolName:'application.dispatch',arguments:{operation,arguments:input}});
    const decide:AssistantOperatorDecisionProvider['decide']=async input=>{
      if (sourceId && input.step===1) {
        operations.push('products.live_configuration');
        return {kind:'call_tools',calls:[call('products.live_configuration',{productId:sourceId,view:'tree'})]};
      }
      if (sourceId && input.step===2) {
        expect(input.observations.at(-1)?.result?.data).toMatchObject({active:{id:sourceTreeId}});
      }
      if (input.step===(sourceId?2:1)) {
        operations.push('products.preview_create');
        return {kind:'call_tools',calls:[call('products.preview_create',creation)]};
      }
      expect(input.observations.at(-1)?.result?.data).toMatchObject({
        pricingChecks:expected.map(totalCents=>({totalCents,matches:true})),
      });
      operations.push('products.create');
      return {kind:'call_tools',calls:[call('products.create',creation)]};
    };
    const {organizationId,userId,app,actor,registry,assistant}=await staffFixture({decide});
    const form={name:scenario,description:'Synthetic configured Product'};
    if(scenario==='SM100 reusable roll pricing'){
      const [template]=await db.insert(formulaTemplates).values({organizationId,name:'Roll media',formula:'billed_linear_feet * linear_foot_rate'}).returning();
      const tree=singleOptionTree(selectOption('layers',[{value:'single',label:'Single'},{value:'double',label:'Double'}]),500);
      const mounting=selectOption('mounting',[{value:'none',label:'None'},
        {value:'roll',label:'Roll mounting',pricingImpact:[{mode:'addPerUnit',unit:'perBilledRollFoot',centsPerUnit:400}]}]);
      const vars={physical_roll_width:50,printable_width:48,billing_width_increment:48,billing_length_increment:1,
        piece_allowance_x:0,piece_allowance_y:0,registration_waste:0,allow_rotation:true,linear_foot_rate:20};
      const pricingMatrix={dimensions:['layers'],rows:[{id:'one',when:{layers:'single'},variables:{linear_foot_rate:20}},
        {id:'two',when:{layers:'double'},variables:{linear_foot_rate:25}}]};
      expected=[2000,2500,2167,2708,3000,3750,4000,5000,10000,12500];
      const prices=[[4,4],[48,13],[48,18],[48,24],[60,10]].flatMap(([width,height],i)=>['single','double'].map((layers,j)=>({
        label:`${width} x ${height} ${layers}`,width,height,quantity:1,selections:{layers,mounting:'none'},expectedTotalCents:expected[i*2+j],
      })));
      expected.push(46400);
      prices.push({label:'Tiled double layer with roll mounting',width:56,height:95.2,quantity:1,
        selections:{layers:'double',mounting:'roll'},expectedTotalCents:46400});
      creation={form:{...form,pricingEngine:'pricingFormula',pricingFormula:`max(1, billed_linear_feet) * linear_foot_rate`,
        pricingProfileConfig:{allowRotation:true,formulaOutputMeaning:'final_price',formulaVariables:vars}},
        initialDraft:{treeJson:{...tree,rootNodeIds:[...tree.rootNodeIds,mounting.id],nodes:{...tree.nodes,mounting},
          pricingMatrix,meta:{...tree.meta,formulaOutputMeaning:'final_price',formulaVariables:vars}},
          pricingChecks:prices}};
      expect(template.formula).toBe('billed_linear_feet * linear_foot_rate');
    } else if (scenario==='substantial changes to a catalog configuration'){
      const source=singleOptionTree(selectOption('finish',[{value:'matte',label:'Matte'},{value:'gloss',label:'Gloss'}]),300);
      const [record]=await db.insert(products).values({organizationId,name:'Original display',description:'Synthetic source',isActive:true}).returning();
      const [version]=await db.insert(pbv2TreeVersions).values({organizationId,productId:record.id,treeJson:{...source,status:'ACTIVE'},status:'ACTIVE',schemaVersion:2}).returning();
      sourceId=record.id;sourceTreeId=version.id;
      await db.update(products).set({pbv2ActiveTreeVersionId:version.id}).where(eq(products.id,record.id));
      const option=selectOption('finish',[{value:'satin',label:'Satin'},
        {value:'reinforced',label:'Reinforced',pricingImpact:[{mode:'addPerSqft',amountCents:150}]}]);
      const changed={...source,nodes:{finish:option},edges:[],meta:{pricingV2:{base:{perSqftCents:600,minimumChargeCents:1000}}}};
      expected=[2400,3000];
      creation={form:{...form,category:'Rigid displays',requiresProofApproval:true},initialDraft:{treeJson:changed,
        pricingChecks:option.choices.map((choice,i)=>({label:choice.label,width:24,height:24,quantity:1,selections:{finish:choice.value},expectedTotalCents:expected[i]}))}};
    } else {
      expected=[700,3800];
      const tree={...originalQuantityTree,meta:{...originalQuantityTree.meta,pricingV2:{base:{perSqftCents:200}}}};
      creation={form:{...form,pricingProfileKey:'default',pricingEngine:'pricingFormula',
        pricingFormula:'total_finished_sqft * base_price + ceil(q / 7) * 3'},
        initialDraft:{treeJson:tree,pricingChecks:[{label:'Single unit',width:24,height:12,quantity:1,expectedTotalCents:700},
          {label:'Two packaging groups',width:24,height:12,quantity:8,expectedTotalCents:3800}]}};
    }
    const preflight=await request(app).post('/api/products/create-preview').send(creation);
    expect(preflight.body).toMatchObject({pricingChecks:expected.map(totalCents=>({totalCents,matches:true}))});
    const scope={organizationId,userId};
    const repo=new DrizzleAssistantRepository();
    const {id:conversationId}=await repo.createConversation(scope);
    const context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false});
    const turn=await assistant!.createTurn(scope,conversationId,{...actor,email:null,ipAddress:null,userAgent:null},
      {message:`Create ${scenario} from the supplied configuration.`,attachmentIds:[],context});
    expect(operations).toEqual([...(sourceId?['products.live_configuration']:[]),'products.preview_create','products.create']);
    expect(await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.organizationId,organizationId))).toEqual([]);
    const load=()=>db.select().from(products).where(eq(products.organizationId,organizationId));
    expect(await load()).toHaveLength(sourceId?1:0);
    const {plan,confirmationToken}=(await request(app).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn.turnId,context}).expect(201)).body.data;
    const go=()=>request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion:plan.planVersion,confirmationToken,context});
    await go().expect(200);
    await go().expect(200);
    const saved=await load();
    expect(saved).toHaveLength(sourceId?2:1);
    const product=saved.find(value=>value.name===scenario)!;
    expect(product).toMatchObject({isActive:false,pbv2ActiveTreeVersionId:null});
    const trees=await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
    expect(trees).toHaveLength(1);
    expect(trees[0].status).toBe('DRAFT');
    const loadedTree = (await request(app).get(`/api/products/${product.id}/pbv2/tree`).expect(200)).body.data.draft.treeJson;
    expectDraftOpensWithoutRepairs(loadedTree);
    const initial=(creation.initialDraft as {pricingChecks:unknown[]});
    const prices=await registry.readForDispatch('products.preview_draft_pricing',actor,{productId:product.id,treeVersionId:trees[0].id,cases:initial.pricingChecks});
    expect(prices.data).toMatchObject({cases:expected.map(totalCents=>({totalCents,matches:true}))});
    if(sourceId && sourceTreeId){
      expect(trees[0].treeJson).toMatchObject({rootNodeIds:['finish'],nodes:{group_options:{type:'GROUP'}},
        edges:[{fromNodeId:'group_options',toNodeId:'finish',status:'DISABLED'}]});
      expect(saved.find(record=>record.id===sourceId)).toMatchObject({isActive:true,pbv2ActiveTreeVersionId:sourceTreeId});
      const [sourceVersion]=await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,sourceTreeId));
      expect(sourceVersion.treeJson.nodes.finish.choices.map((choice:{value:string})=>choice.value)).toEqual(['matte','gloss']);
    }
    await expectConfigurationRoundTrips(app,product.id);
  },
);

test('configured Product preview is read-only, rejects invalid references and prices, and the native write rolls back both records',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const [type]=await db.insert(productTypes).values({organizationId,name:'Synthetic type'}).returning();
  const form={name:'Native configured draft',description:'Synthetic',productTypeId:type.id,
    measurementMode:'quantity_only',pricingProfileKey:'qty_only',pricingEngine:'pricingFormula',pricingFormula:'q * unitPrice'};
  const initialDraft={treeJson:originalQuantityTree,pricingChecks:[{label:'Two items',quantity:2,expectedTotalCents:500}]};
  const input={form,initialDraft};
  const counts=async()=>[(await db.select().from(products).where(eq(products.organizationId,organizationId))).length,
    (await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.organizationId,organizationId))).length];
  const preview=await request(app).post('/api/products/create-preview').send(input).expect(200);
  expect(preview.body.pricingChecks).toMatchObject([{totalCents:500,matches:true}]);
  const other=await staffFixture();
  const [foreign]=await db.insert(materials).values({organizationId:other.organizationId,name:'Foreign roll',sku:'FOREIGN',type:'roll',costPerUnit:'0'}).returning();
  await expect(registry.preview('products.create',actor,{...input,form:{...form,primaryMaterialId:foreign.id}})).rejects.toThrow();
  await expect(registry.preview('products.create',actor,{...input,initialDraft:{...initialDraft,pricingChecks:[{label:'Wrong expected price',quantity:2,expectedTotalCents:100}]}}))
    .rejects.toThrow('calculator totals');
  expect(await counts()).toEqual([0,0]);
  await expect(db.transaction(async tx=>{
    await registry.execute('products.create',actor,input,tx);
    throw Error('rollback probe');
  })).rejects.toThrow('rollback probe');
  expect(await counts()).toEqual([0,0]);
  const stale=await dispatchNativeGoFixture(app,gateway,actor,'products.create',input);
  await db.update(productTypes).set({updatedAt:new Date(Date.now()+1000)}).where(eq(productTypes.id,type.id));
  expect((await stale.go()).status).not.toBe(200);
  expect(await counts()).toEqual([0,0]);
  const base=singleOptionTree(selectOption('packaging',[{value:'standard',label:'Standard'}]),200);
  const {displayOrder:_displayOrder, ...setup}=base.nodes.options;
  const treeJson={...base,rootNodeIds:['packaging','finish'],nodes:{...base.nodes,
    options:{...setup,ui:{sortOrder:20}},
    finishing:{...setup,id:'finishing',key:'finishing',label:'Finishing',ui:{sortOrder:30}},
    finish:{...selectOption('finish',[{value:'none',label:'None'}]),ui:{groupKey:'finishing',sortOrder:0}}},
    edges:[...base.edges,{...base.edges[0],id:'finishing_edge',fromNodeId:'finishing',toNodeId:'finish'}],
    meta:originalQuantityTree.meta};
  const saved=await request(app).post('/api/products').send({...input,initialDraft:{...initialDraft,treeJson}}).expect(200);
  expect(saved.body).toMatchObject({isActive:false,draftTreeVersionId:expect.any(String)});
  expect(await counts()).toEqual([1,1]);
  const {treeJson:loadedTree}=(await request(app).get(`/api/products/${saved.body.id}/pbv2/tree`).expect(200)).body.data.draft;
  expect(loadedTree).toMatchObject({rootNodeIds:['packaging','finish'],nodes:{
    options:{displayOrder:0,ui:{sortOrder:0}},finishing:{displayOrder:1,ui:{sortOrder:1}},
  }});
  expectDraftOpensWithoutRepairs(loadedTree);
});

test('variant create, stale update, and unused delete have independent review boundaries',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const [product]=await db.insert(products).values({organizationId,name:'Variant catalog',description:''}).returning();
  const productId=product.id;
  const stage=(change:object)=>dispatchNativeGoFixture(app,gateway,actor,'products.edit_variant',{productId,change});
  const list=()=>registry.read('products.variants',actor,{productId}) as Promise<any[]>;
  const creation=await stage({kind:'create',fields:{name:'Gloss',basePricePerSqft:3,displayOrder:0,retailMinCharge:10}});
  expect(await list()).toHaveLength(0);
  await creation.go().expect(200);
  const [variant]=await list();
  expect(Number(variant.basePricePerSqft)).toBe(3);
  const stale=await stage({kind:'update',variantId:variant.id,fields:{name:'Pearl'}});
  await db.update(productVariants).set({name:'Satin'}).where(eq(productVariants.id,variant.id));
  expect((await stale.go()).status).not.toBe(200);
  expect((await list())[0].name).toBe('Satin');
  const remove=await stage({kind:'delete',variantId:variant.id});
  await remove.go().expect(200);
  expect(await list()).toEqual([]);
});

test('image review contains references, not delivery URLs; only GO assigns a tenant media asset',async()=>{
  const {organizationId,userId,app,actor,registry,gateway}=await staffFixture();
  const [product]=await db.insert(products).values({organizationId,name:'Image test',description:''}).returning();
  const [media]=await db.insert(mediaAssets).values({organizationId,uploadedBy:userId,url:'/objects/private-image',filename:'banner.png',mimeType:'image/png',fileSize:256}).returning();
  const args={productId:product.id,images:[{mediaId:media.id}]};
  const preview=await registry.preview('products.assign_images',actor,args);
  expect(JSON.stringify(preview)).not.toContain(media.url);
  await expect(registry.preview('products.assign_images',actor,{...args,images:[{mediaId:randomUUID()}]})).rejects.toThrow();
  const staged=await dispatchNativeGoFixture(app,gateway,actor,'products.assign_images',args);
  const load=async()=>(await db.select().from(products).where(eq(products.id,product.id)))[0].thumbnailUrls;
  expect(await load()).toEqual([]);
  await staged.go().expect(200);
  expect(await load()).toEqual([media.url]);
});

test('storefront batch rejects a target swap even when summary counts match',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const [a,b]=await db.insert(products).values([false,true].map((visible,i)=>({organizationId,name:`Catalog ${i}`,description:'',isActive:true,storefrontVisible:visible}))).returning();
  const stage=()=>dispatchNativeGoFixture(app,gateway,actor,'products.enable_storefront',{confirm:true});
  const first=await stage();
  await db.update(products).set({storefrontVisible:true}).where(eq(products.id,a.id));
  await db.update(products).set({storefrontVisible:false}).where(eq(products.id,b.id));
  expect((await first.go()).status).not.toBe(200);
  const preview=await registry.preview('products.enable_storefront',actor,{confirm:true});
  expect(preview.preview.details.changes).toEqual([expect.objectContaining({id:b.id,before:false,after:true})]);
  await (await stage()).go().expect(200);
  expect((await db.select().from(products).where(eq(products.id,b.id)))[0].storefrontVisible).toBe(true);
});

test('pasted JSON prepares and reuses a wizard session without GO or configured external analysis',async()=>{
  const {organizationId,actor,registry,gateway}=await staffFixture();
  const args={request:{sourceType:'pasted_json',sourceJson:{Products:[{Name:'Rigid catalog sign',Category:'Signs'}]}}};
  const context = {scope:{organizationId,userId:actor.userId},actor:{...actor,email:null,ipAddress:null,userAgent:null},
    correlationId:randomUUID(),conversationId:randomUUID(),permissions:actor.permissions,goal:'Prepare this product from JSON',
    context:assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false})};
  const run = (arguments_:unknown, readOnly = false) => gateway.execute({toolName:'application.dispatch',
    arguments:{operation:'product_intake.start',arguments:arguments_},context:{...context,readOnly}});
  const sessions=()=>db.select().from(productIntakeSessions).where(eq(productIntakeSessions.organizationId,organizationId));
  expect(registry.mcpReadDisposition('product_intake.start')).not.toBe('available');
  await expect(registry.preview('product_intake.start',actor,args)).rejects.toThrow('not protected');
  expect(await run({...args,useConfiguredAnalysis:true})).toMatchObject({status:'permission_denied'});
  expect(await run(args,true)).toMatchObject({status:'rejected'});
  expect(await sessions()).toEqual([]);
  const [first, retry] = await Promise.all([run(args),run(args)]);
  expect(first).toMatchObject({status:'succeeded',result:{data:{session:{sourceType:'json_paste'}}}});
  expect(first.presentation).toBeUndefined();
  expect(retry.result?.data).toEqual(first.result?.data);
  expect(await sessions()).toEqual([expect.objectContaining({sourceType:'json_paste',sourceJson:args.request.sourceJson})]);
});

test('New Chat starts a local intake, asks for its missing category and only requests GO for the ready product', async () => {
  let sessionId: string;
  const name = 'Synthetic document retrieval';
  const requestText = `Create ${name}, a quantity-only service at $12 per piece with no production job.`;
  const question = 'What category should I use for this product?';
  const call = (operation: string, args: Record<string, unknown>) => ({
    kind:'call_tools' as const,calls:[{toolName:'application.dispatch',arguments:{operation,arguments:args}}],
  });
  const decide = jest.fn<AssistantOperatorDecisionProvider['decide']>(async ({step,goal,observations}) => {
    if (goal === requestText) {
      if (step === 1) return call('product_intake.start',{request:{sourceType:'text_description',description:requestText}});
      const result = observations.find(({toolName}) => toolName === 'product_intake.start')?.result?.data as any;
      expect(result).toMatchObject({session:{id:expect.any(String)},readiness:{canCreateDraft:false}});
      expect(result.readiness.penalties).toContainEqual(expect.objectContaining({label:'Product category is required before creating a draft.'}));
      sessionId = result.session.id;
      return {kind:'ask_user',question,missingInformation:['Product category']};
    }
    if (step === 1) return call('product_intake.answer',{sessionId,form:{corrections:{name,category:'Services',
      sizeBehavior:'none',quantityBehavior:'per_piece',pricingModel:'flat',perPieceCents:1200,workflowIntent:'service_fee',
      requiresProductionJob:false,requiresProofApproval:false,primaryMaterialId:null}}});
    expect(observations.find(({toolName}) => toolName === 'product_intake.answer')?.result?.data)
      .toMatchObject({readiness:{canCreateDraft:true,unansweredRequiredQuestions:[]}});
    return call('product_intake.create_draft',{sessionId});
  });
  const {organizationId,userId,actor,app,assistant,registry} = await staffFixture({decide});
  const scope = {organizationId,userId};
  const {id:conversationId} = await new DrizzleAssistantRepository().createConversation(scope);
  const operator = {...actor,email:null,ipAddress:null,userAgent:null};
  const context = assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false});
  const send = (message: string) => assistant!.createTurn(scope,conversationId,operator,{message,attachmentIds:[],context});
  const catalog = () => db.select().from(products).where(eq(products.organizationId,organizationId));
  const first = await send(requestText);
  expect(first.assistantMessage.content).toContain(question);
  expect(first.assistantMessage.structuredCards ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({kind:'action_proposal'})]));
  expect(await catalog()).toHaveLength(0);
  expect(await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.organizationId,organizationId)))
    .toEqual([expect.objectContaining({status:'needs_answers',createdProductId:null})]);
  await expect(registry.preview('product_intake.create_draft',actor,{sessionId:sessionId!})).rejects.toThrow();

  const next = await send('Use Services as the category.');
  const {plan,confirmationToken} = (await request(app).post(`/api/assistant/conversations/${conversationId}/plans`)
    .send({turnId:next.turnId,context}).expect(201)).body.data;
  expect(await catalog()).toHaveLength(0);
  await request(app).post(`/api/assistant/plans/${plan.id}/confirmations`)
    .send({expectedPlanVersion:plan.planVersion,confirmationToken,context}).expect(200);
  expect(await catalog()).toEqual([expect.objectContaining({name,category:'Services',isActive:false})]);
  expect(await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.organizationId,organizationId)))
    .toEqual([expect.objectContaining({status:'DRAFT'})]);
});

test('ordinary capability discovery can restart an abandoned intake without GO',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  const context = {scope:{organizationId,userId:actor.userId},actor:{...actor,email:null,ipAddress:null,userAgent:null},
    correlationId:randomUUID(),conversationId:randomUUID(),permissions:actor.permissions,goal:'Start another product intake',
    context:assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false})};
  const gatewayCall = (toolName:string, args:Record<string,unknown>) => gateway.execute({toolName,arguments:args,context});
  const prepare = (description:string) => gatewayCall('application.dispatch',{operation:'product_intake.start',
    arguments:{request:{sourceType:'text_description',description}}});
  expect(await prepare('Synthetic product')).toMatchObject({status:'succeeded'});
  const [first] = await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.organizationId,organizationId));
  await (await dispatchNativeGoFixture(app,gateway,actor,'product_intake.abandon',{sessionId:first.id})).go().expect(200);
  expect(await gatewayCall('application.discover',{query:'missing narrow product workflow'}))
    .toMatchObject({result:{data:{operations:[],total:0,nextOffset:null}}});
  expect(await gatewayCall('application.discover',{query:'product_intake',offset:999}))
    .toMatchObject({result:{data:{operations:[],nextOffset:null}}});
  expect(await gatewayCall('application.discover',{query:'product_intake.start'}))
    .toMatchObject({result:{data:{operations:[{name:'product_intake.start',kind:'workspace'}]}}});
  expect(await gatewayCall('application.inspect',{operation:'product_intake.start'}))
    .toMatchObject({result:{data:{inputSchema:{properties:{request:{properties:{description:{type:'string'}}}}}}}});
  expect(await gatewayCall('application.dispatch',{operation:'product_intake.start',input:{}}))
    .toMatchObject({status:'rejected'});
  expect(await gatewayCall('application.dispatch',{operation:'product_intake.start',arguments:{request:{sourceType:'text_description'}}}))
    .toMatchObject({status:'rejected',validationIssuePaths:['request.description']});
  expect(await prepare('Synthetic product')).toMatchObject({status:'succeeded'});
  const restarted = await registry.read('product_intake.list',actor,{});
  expect(restarted).toEqual(expect.arrayContaining([
    expect.objectContaining({id:first.id,status:'abandoned'}),
    expect.objectContaining({id:expect.not.stringMatching(first.id)}),
  ]));
});

test('bulk intake cleanup identifies children and leaves catalog products alone',async()=>{
  const {organizationId,app,actor,registry,gateway}=await staffFixture();
  await db.transaction(tx=>registry.runWorkspace('product_intake.start',actor,{request:{sourceType:'text_description',description:'Printed banner on vinyl'}},tx));
  const [session]=await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.organizationId,organizationId));
  const input={filter:{mode:'selected',sessionIds:[session.id]}};
  const review=await registry.preview('product_intake.cleanup',actor,input);
  expect(review.preview.details.questions).toEqual(expect.arrayContaining([expect.objectContaining({sessionId:session.id})]));
  const staged=await dispatchNativeGoFixture(app,gateway,actor,'product_intake.cleanup',input);
  expect(await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.id,session.id))).toHaveLength(1);
  await staged.go().expect(200);
  expect(await db.select().from(productIntakeSessions).where(eq(productIntakeSessions.id,session.id))).toHaveLength(0);
});

test('editing a specific unpublished draft never publishes; a stale pricing change cannot overwrite it',async()=>{
  const {organizationId,userId,app,actor,gateway}=await staffFixture();
  const [product]=await db.insert(products).values({organizationId,name:'Draft',description:'',isActive:false}).returning();
  const tree={status:'DRAFT',schemaVersion:2,rootNodeIds:[],nodes:{},edges:[],meta:{pricingV2:{base:{perPieceCents:100}}}};
  const [draft]=await db.insert(pbv2TreeVersions).values({organizationId,productId:product.id,status:'DRAFT',schemaVersion:2,treeJson:tree,createdByUserId:userId}).returning();
  await expect(staffOperationsFor(app).preview('products.edit_draft_configuration',actor,{productId:product.id,draftId:draft.id,builder:{pricingV2:{base:{flatCents:250}}}})).rejects.toThrow();
  const stage=(value:number)=>dispatchNativeGoFixture(app,gateway,actor,'products.edit_draft_configuration',{productId:product.id,draftId:draft.id,builder:{pricingV2:{base:{perPieceCents:value}}}});
  const first=await stage(200), stale=await stage(300);
  await first.go().expect(200);
  expect((await stale.go()).status).not.toBe(200);
  const rows=await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
  expect(rows).toEqual([expect.objectContaining({id:draft.id,status:'DRAFT',treeJson:expect.objectContaining({meta:expect.objectContaining({pricingV2:{base:{perPieceCents:200}}})})})]);
  expect((await db.select().from(products).where(eq(products.id,product.id)))[0].pbv2ActiveTreeVersionId).toBeNull();
});

test.each(['linked formula', 'formula template'])('SM100 intake with a %s prepares on the original turn and uses one GO to create the product', async (sourceKind) => {
  let sessionId: string;
  let materialId: string;
  let productTypeId: string;
  let pricingFormulaId: string;
  let formulaTemplateId: string | undefined;
  let templateIds: string[];
  const draftRequest = 'Create the editable SM100 product draft using the supplied material, prices and options.';
  const call = (operation:string,args:Record<string,unknown>) => ({toolName:'application.dispatch',arguments:{operation,arguments:args}});
  const billedArea = 'billed_linear_feet * printable_width / 12';
  const name = 'SM100 Brushed Metallic Polyester Film';
  const usingTemplate = sourceKind === 'formula template';
  const variables = { physical_roll_width:50, printable_width:48, billing_width_increment:48, billing_length_increment:12,
    piece_allowance_x:0.25, piece_allowance_y:0.25, registration_waste:0, allow_rotation:true, linear_foot_rate:20 };
  const answer = () => call('product_intake.answer',{sessionId,form:{
    answers:[{questionKey:'confirm-category',answer:'Roll'}],
    corrections:{name,description:'Synthetic printed polyester film',primaryMaterialId:materialId,productTypeId,
      sizeBehavior:'custom_size',quantityBehavior:'per_piece',pricingModel:'formula',
      ...(usingTemplate ? {formulaTemplate:{id:formulaTemplateId,variables}} : {pricingFormulaId}),perSqftCents:500,
      requiresProductionJob:true,requiresProofApproval:true,requiresDesign:false,
      removedOptionKeys:['laminate','contour-cut'],
      optionGroups:[
        {label:'Print Layers',normalizedGroup:'print_layer',required:true,selectionMode:'single',defaultChoice:'single',choices:[
          {label:'Single Layer',value:'single',pricing:usingTemplate ? {mode:'none'} : {mode:'set_per_sqft',amount:5}},
          {label:'Double Layer',value:'double',...(usingTemplate ? {pricingImpact:[{mode:'addFormula',formula:'billed_linear_feet * 5'}]} : {pricing:{mode:'set_per_sqft',amount:6.25}})},
        ]},
        {label:'Finishing',normalizedGroup:'finishing',required:true,defaultChoice:'none',selectionMode:'single',choices:[
          {label:'None',value:'none',pricing:{mode:'none'}},
          {label:'Lamination',value:'lamination',pricingImpact:[{mode:'addFormula',formula:billedArea}]},
          {label:'Mount to Substance 2755',value:'mount',pricingImpact:[{mode:'addFormula',formula:billedArea}]},
        ]},
        ...['Contour Cutting','Weed and Tape'].map((label,index)=>({label,normalizedGroup:label,reuseTemplateId:templateIds[index]})),
      ],
    },
  }});
  const decide = jest.fn<AssistantOperatorDecisionProvider["decide"]>(async (input) => {
    expect(input.goal).toBe(draftRequest);
    if (input.step === 1) return {kind:'call_tools',calls:[answer()]};
    expect(input.observations).toEqual(expect.arrayContaining([expect.objectContaining({
      toolName:'product_intake.answer', status:'succeeded',
      result:{status:'succeeded',data:expect.objectContaining({readiness:expect.objectContaining({canCreateDraft:true})})},
    })]));
    return {kind:'call_tools',calls:[call('product_intake.create_draft',{sessionId})]};
  });
  const {organizationId,userId,app,actor,registry,assistant} = await staffFixture({decide});
  const [material] = await db.insert(materials).values({organizationId,name:'Synthetic metallic film',sku:'Natura_SM100',
    type:'roll',materialForm:'roll',width:'50',rollLengthFt:'100',thickness:'6',thicknessUnit:'mil',
    costPerUnit:'344',costPerRoll:'344',inventoryUnit:'roll'}).returning();
  materialId = material.id;
  const [productType] = await db.insert(productTypes).values({organizationId,name:'Printed media'}).returning();
  productTypeId = productType.id;
  const [formula] = await db.insert(pricingFormulas).values({organizationId,name:'Synthetic full-width roll billing',pricingProfileKey:'default',
    expression:billedArea,config:{formulaOutputMeaning:'billable',variables:{printable_width:48,billing_width_increment:48,
      billing_length_increment:12,piece_allowance_x:0.25,piece_allowance_y:0.25,allow_rotation:1}}}).returning();
  pricingFormulaId = formula.id;
  if (usingTemplate) {
    const [template] = await db.insert(formulaTemplates).values({organizationId,name:'Roll media – billed linear feet',
      formula:'billed_linear_feet * linear_foot_rate',category:'Roll'}).returning();
    formulaTemplateId = template.id;
  }
  const templates = await db.insert(pbv2OptionGroupTemplates).values([
    {label:'Contour Cutting',key:'contour_cutting',amount:200},{label:'Weed and Tape',key:'weed_and_tape',amount:300},
  ].map(({label,key,amount})=>({organizationId,category:'finishing',name:label,slug:key,templateTree:{
    schemaVersion:2,rootGroupId:'group',rootNodeIds:['group'],
    nodes:{group:{id:'group',kind:'group',type:'GROUP',status:'ENABLED',label},option:{id:'option',kind:'question',type:'INPUT',status:'ENABLED',label,key,
      input:{type:'select',selectionKey:key},choices:[{value:'no',label:'No'},{value:'yes',label:'Yes',pricingImpact:[{mode:'addCents',cents:amount}]}]}},
    edges:[{id:'edge',fromNodeId:'group',toNodeId:'option'}],
  }}))).returning();
  templateIds = templates.map(({id})=>id);
  const fact = (value:string) => ({value,confidence:95,evidence:[]});
  const source = 'A long description instead of a product name. Estimating cost $366 per roll. Ink cost $0.25 per square foot per layer. Selling price $5.00 per square foot. Width 12-48 inches. SKU Natura_SM100-250. Do not use quantity tiers.';
  const optionsBase = {source:'product_specific' as const,required:true,selectionMode:'single' as const,confidence:100,sourcePaths:[],evidence:[],templateMatches:[]};
  const oldBrief = {
    workflowState:'REVIEW_READY', source:'live_ai', fallbackReason:null, overallConfidence:95,
    productIdentity:{likelyProductName:fact('A long description instead of a product name'),category:{value:null,confidence:0,evidence:[]},productType:fact('Unknown')},
    materialAnalysis:{detectedMaterialReferences:[],likelyMaterialMatches:[],confidence:90,evidence:[]},
    sizeBehavior:{behavior:'custom_dimensions',confidence:90,evidence:[]}, quantityBehavior:{behavior:'quantity_based',confidence:90,evidence:[]},pricingAnalysis:{behavior:'area_based',confidence:90,evidence:[]},
    requiredOptions:[
      {...optionsBase, label:'Print Layers', normalizedGroup:'print_layer', defaultChoice:'single', sampleValues:['Single Layer','Double Layer'],
        choices:[{value:'single',label:'Single Layer'},{value:'double',label:'Double Layer'}]},
      {...optionsBase, label:'Laminate', normalizedGroup:'laminate', sampleValues:[]},
      {...optionsBase, label:'Contour Cut', normalizedGroup:'contour-cut', sampleValues:[]},
    ],optionalOptions:[],
    templateMatches:[],redundantFields:[],sourceEvidence:[],draftWarnings:[],missingDecisions:[],
  } satisfies ProductIntakeBrief;
  const [session] = await db.insert(productIntakeSessions).values({organizationId,sourceType:'text_description',status:'needs_answers',sourceText:source,
    createdByUserId:userId,updatedByUserId:userId,aiBriefJson:oldBrief,confidenceJson:{correctedStateContract:buildCorrectedStateContract(oldBrief,null)}}).returning();
  sessionId = session.id;
  const args = {sessionId:session.id};
  const obsolete = ['custom-option-laminate-choices','custom-option-contour-cut-choices'];
  const questions = await db.insert(productIntakeQuestions).values(['confirm-category',...obsolete,'custom-option-laminate-required']
    .map((questionKey): typeof productIntakeQuestions.$inferInsert => ({organizationId,sessionId,questionKey,questionType:questionKey.endsWith('-required') ? 'boolean' : 'text',
      label:questionKey,required:!questionKey.endsWith('-required')}))).returning();
  await db.insert(productIntakeAnswers).values({organizationId,sessionId,questionId:questions[3].id,
    questionKey:questions[3].questionKey,answerJson:true,answeredByUserId:userId});
  const repo = new DrizzleAssistantRepository();
  const scope = {organizationId,userId};
  const owner = {...actor,email:null,ipAddress:null,userAgent:null};
  const {id:conversationId} = await repo.createConversation(scope);
  const context = assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false});
  const send = (message:string) => assistant!.createTurn(scope,conversationId,owner,{message,attachmentIds:[],context});
  const plansUrl = `/api/assistant/conversations/${conversationId}/plans`;
  const reviewTurn = async (turnId:string) => {
    const prepared = (await request(app).post(plansUrl).send({turnId,context}).expect(201)).body.data;
    return (target = app) => request(target).post(`/api/assistant/plans/${prepared.plan.id}/confirmations`)
      .send({expectedPlanVersion:prepared.plan.planVersion,confirmationToken:prepared.confirmationToken,context});
  };
  const other = await staffFixture();
  await expect(db.transaction(tx=>other.registry.runWorkspace('product_intake.answer',other.actor,{
    sessionId,form:{corrections:{removedOptionKeys:['laminate']}},
  },tx))).rejects.toThrow('Product Intake session not found.');
  if (usingTemplate) {
    const input = (answer().arguments.arguments as { sessionId: string; form: { corrections: { formulaTemplate?: { id: string; variables: typeof variables } } } });
    await expect(db.transaction(tx=>registry.runWorkspace('product_intake.answer',actor,{...input,form:{corrections:{...input.form.corrections,
      formulaTemplate:{id:randomUUID(),variables}}}},tx))).rejects.toThrow('Select an active formula template');
  }
  expect(await createDbProductIntakeSessionStore().getSessionDetail(organizationId,sessionId))
    .toMatchObject({readiness:{canCreateDraft:false,unansweredRequiredCount:3,unansweredRequiredQuestions:expect.arrayContaining(
      ['confirm-category',...obsolete].map(questionKey => expect.objectContaining({questionKey})))}});
  await expect(registry.preview('product_intake.create_draft',actor,args)).rejects.toThrow();
  const next = await send(draftRequest);
  expect(decide).toHaveBeenCalledTimes(2);
  expect(await db.select().from(products).where(eq(products.organizationId,organizationId))).toHaveLength(0);
  const reopened = await createDbProductIntakeSessionStore().getSessionDetail(organizationId, sessionId);
  expect(reopened).toMatchObject({readiness:{canCreateDraft:true,unansweredRequiredCount:0},brief:{
    productIdentity:{likelyProductName:{value:name},category:{value:'Roll'}},
    corrections:{primaryMaterialId:materialId,perSqftCents:500},
  }});
  expect(reopened?.questions.map(({questionKey}) => questionKey)).toEqual(['confirm-category']);
  expect(reopened?.answers.map(({questionKey}) => questionKey)).toEqual(['confirm-category']);
  expect(await db.select().from(productIntakeQuestions).where(eq(productIntakeQuestions.sessionId,sessionId))).toHaveLength(4);
  expect(await db.select().from(productIntakeAnswers).where(eq(productIntakeAnswers.sessionId,sessionId))).toHaveLength(2);
  const [preservedSource] = await db.select({sourceText:productIntakeSessions.sourceText}).from(productIntakeSessions).where(eq(productIntakeSessions.id,sessionId));
  expect(preservedSource.sourceText).toBe(source);
  if (usingTemplate) await registry.preview('product_intake.create_draft',actor,args);
  const confirmDraft = await reviewTurn(next.turnId);
  expect(await db.select().from(products).where(eq(products.organizationId,organizationId))).toHaveLength(0);
  await confirmDraft(other.app).expect(409);
  expect(await db.select().from(products).where(eq(products.organizationId,organizationId))).toHaveLength(0);
  const callsBeforeDraft = decide.mock.calls.length;
  await confirmDraft().expect(200);
  await confirmDraft();
  expect(decide).toHaveBeenCalledTimes(callsBeforeDraft);
  const rows = await db.select().from(products).where(eq(products.organizationId,organizationId));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({name,category:'Roll',productTypeId,primaryMaterialId:materialId,pricingFormulaId:usingTemplate ? null : pricingFormulaId,
    requiresProductionJob:true,requiresProofApproval:true,isActive:false,pbv2ActiveTreeVersionId:null});
  expect(await registry.read('products.design_config',actor,{productId:rows[0].id})).toMatchObject({requiresDesign:false});
  const versions = await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,rows[0].id));
  expect(versions).toHaveLength(1);
  expect(versions[0].status).toBe('DRAFT');
  const loadedTree = (await request(app).get(`/api/products/${rows[0].id}/pbv2/tree`).expect(200)).body.data.draft.treeJson;
  expectDraftOpensWithoutRepairs(loadedTree);
  if (usingTemplate) {
    expect(rows[0]).toMatchObject({pricingEngine:'pricingFormula',pricingFormula:'billed_linear_feet * linear_foot_rate',
      pricingProfileConfig:{formulaVariables:variables,allowRotation:true}});
    expect(versions[0].treeJson.meta).toMatchObject({productIntake:{formulaAssignment:{formulaTemplateId}}});
    expect(versions[0].treeJson.meta?.pricingV2?.qtyTiers ?? []).toHaveLength(0);
  }
  expect(JSON.stringify(versions[0].treeJson.nodes)).toContain('Mount to Substance 2755');
  const options = Object.values(versions[0].treeJson.nodes) as Array<{label?:string;input?:{type:string;selectionKey:string}}>;
  expect(options.find(({label})=>label==='Print Layers')?.input).toMatchObject({defaultValue:'single'});
  const optionKey = (label:string) => options.find((option)=>option.label===label && option.input?.selectionKey)!.input!.selectionKey;
  expect(options.find((option)=>option.input?.selectionKey==='finishing')?.input?.type).toBe('select');
  const cases = [
    {label:'4x4 single',width:4,height:4,quantity:1,selections:{print_layer:'single',finishing:'none'},expectedTotalCents:2000},
    {label:'4x4 double',width:4,height:4,quantity:1,selections:{print_layer:'double',finishing:'none'},expectedTotalCents:2500},
    {label:'4x4 laminated',width:4,height:4,quantity:1,selections:{print_layer:'single',finishing:'lamination'},expectedTotalCents:2400},
    {label:'4x4 template adjustments',width:4,height:4,quantity:1,selections:{print_layer:'single',finishing:'none',
      [optionKey('Contour Cutting')]:'yes',[optionKey('Weed and Tape')]:'yes'},expectedTotalCents:2500},
    {label:'Multiple rows',width:4,height:4,quantity:34,selections:{print_layer:'double',finishing:'mount'},expectedTotalCents:5800},
    {label:'Exact length increment',width:47,height:12,quantity:1,selections:{print_layer:'single',finishing:'none'},expectedTotalCents:2000},
    {label:'Over length increment',width:47,height:12.01,quantity:1,selections:{print_layer:'single',finishing:'none'},expectedTotalCents:4000},
    {label:'Rotated to fit',width:60,height:10,quantity:1,selections:{print_layer:'single',finishing:'none'},expectedTotalCents:10000},
  ];
  const price = {productId:rows[0].id,treeVersionId:versions[0].id,cases};
  expect((await registry.readForDispatch('products.preview_draft_pricing',actor,price)).data)
    .toMatchObject({cases:cases.map(({label,expectedTotalCents})=>({label,totalCents:expectedTotalCents,matches:true}))});
  // The full-width vertical panel and the remainder need separate 60-inch rows.
  const tiled = await registry.readForDispatch('products.preview_draft_pricing',actor,{
    ...price,cases:[{...cases[0],label:'Oversized artwork uses automatic tiling',width:60,height:60,expectedTotalCents:24000}],
  });
  expect(tiled.data).toMatchObject({cases:[{totalCents:24000,matches:true}]});
  expect((await db.select().from(materials).where(eq(materials.id,materialId)))[0].costPerRoll).toBe('344.0000');
  expect(await registry.read('product_intake.draft_review',actor,args)).toMatchObject({product:{id:rows[0].id},pbv2Tree:{id:versions[0].id,status:'DRAFT'}});
  const loaded = (await repo.getConversation({...scope,conversationId}))!;
  expect(loaded.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([draftRequest]);
  await expectConfigurationRoundTrips(app,rows[0].id);
});

test('tested unpublished drafts share the production calculator, bind all cells, and leave the live product unchanged until publication',async()=>{
  const {organizationId,userId,app,actor,registry,gateway}=await staffFixture();
  const [material]=await db.insert(materials).values({organizationId,name:'Synthetic vinyl',sku:'SYNTHETIC-VINYL',type:'roll',costPerUnit:'1',materialForm:'roll',inventoryUnit:'square_foot',consumptionUnit:'square_foot'}).returning();
  const [product]=await db.insert(products).values({organizationId,name:'Synthetic cut vinyl',description:'Calculator fixture',
    pricingEngine:'pricingFormula',pricingFormula:originalFormula,primaryMaterialId:material.id,measurementMode:'dimensions_required',pricingProfileKey:'default'}).returning();
  const tree=originalVinylConfiguration(material.id);
  const [version]=await db.insert(pbv2TreeVersions).values({organizationId,productId:product.id,status:'ACTIVE',treeJson:tree,schemaVersion:2}).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:version.id}).where(eq(products.id,product.id));
  await db.update(organizations).set({pbv2ActivationMode:'auto_on_save'}).where(eq(organizations.id,organizationId));
  const caseArgs={productId:product.id,treeVersionId:version.id,cases:[{label:'Unchanged control',width:12,height:12,quantity:1}]};
  const price=await registry.readForDispatch('products.preview_draft_pricing',actor,caseArgs);
  expect(price.data).toMatchObject({cases:[{label:'Unchanged control',totalCents:660}]});
  const browserForm={treeJson:tree,width:12,height:12,quantity:1,formulaSourceMode:'manual',pricingFormulaOverride:originalFormula};
  const normal=await request(app).post('/api/pbv2/pricing-preview').send(browserForm).expect(200);
  expect(normal.body.data.totalPrice).toBe(6.60);
  const invalid=await registry.readForDispatch('products.preview_draft_pricing',{...actor,sourceContext:{conversationId:randomUUID(),activeAttachmentIds:[]}},
    {formJson:JSON.stringify({...browserForm,treeJson:{...tree,schemaVersion:'bad'}})}).catch(error=>error);
  expect(invalid).toMatchObject({status:400,issues:expect.any(Array)});

  const input={...vinylChange(product.id,version.id),createDraft:true};
  await expect(registry.preview('products.edit_draft_configuration',{...actor,organizationRole:'member'},input)).rejects.toMatchObject({status:404});
  const wrong={...input,pricingChecks:[{...input.pricingChecks[0],expectedTotalCents:999}]};
  await expect(registry.preview('products.edit_draft_configuration',actor,wrong)).rejects.toMatchObject({
    issues:[expect.objectContaining({path:'pricingChecks[0].expectedTotalCents',code:'price_mismatch'})],
  });
  const added=await registry.preview('products.edit_draft_configuration',actor,{...input,pricingChecks:allMatrixChecks()});
  expect(added.preview.details.pricingChecks).toMatchObject(allMatrixChecks().map(c=>({totalCents:c.expectedTotalCents,matches:true})));
  const obsolete=await dispatchNativeGoFixture(app,gateway,actor,'products.edit_draft_configuration',input);
  await db.update(products).set({updatedAt:new Date('2026-01-01T17:00:00Z')}).where(eq(products.id,product.id));
  await obsolete.go().expect(409);
  const pending=await dispatchNativeGoFixture(app,gateway,actor,'products.edit_draft_configuration',input);
  const rows=()=>db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
  const live=async()=>(await db.select().from(products).where(eq(products.id,product.id)))[0];
  expect(await rows()).toHaveLength(1);
  expect((await live()).pricingFormula).toBe(originalFormula);
  await pending.go().expect(200);
  await pending.go().expect(200);
  const draft=(await rows()).find(row=>row.status==='DRAFT')!;
  expect(await rows()).toHaveLength(2);
  expect(draft.treeJson.nodes.vinyl.choices[0].inventoryConsumption).toEqual([{materialId:material.id,quantityBasis:'area_sqft',multiplier:1}]);
  expect(draft.treeJson.nodes.laminate.status).toBe('DELETED');
  expect(draft.treeJson.nodes.contour.status).toBe('DELETED');
  expect((await live()).pbv2ActiveTreeVersionId).toBe(version.id);
  expect((await live()).pricingFormula).toBe(originalFormula);
  const preview=await registry.readForDispatch('products.preview_draft_pricing',actor,{...caseArgs,treeVersionId:draft.id,cases:input.pricingChecks});
  expect((preview.data as {cases:{totalCents:number}[]}).cases.map(c=>c.totalCents)).toEqual(input.pricingChecks.map(c=>c.expectedTotalCents));

  const publishArgs={treeVersionId:draft.id,confirmWarnings:true};
  try { await registry.preview('products.publish_configuration',actor,publishArgs); }
  catch(error) {
    const failure=error as {findings?:unknown;message?:string};
    throw new Error("Disposable publication validation: "+failure.message+" "+JSON.stringify(failure.findings));
  }
  const publish=await dispatchNativeGoFixture(app,gateway,actor,'products.publish_configuration',publishArgs);
  await publish.go().expect(200);
  expect((await live()).pricingFormula).toBe(input.candidate.manualFormula?.expression);
  expect((await live()).pbv2ActiveTreeVersionId).toBe(draft.id);
  const priced=await registry.readForDispatch('products.get_pricing',actor,{productId:product.id,width:12,height:24,quantity:5,
    expectedTreeVersionId:draft.id,optionSelectionsJson:{vinyl:{value:'silver'},finishing:{value:'yes'},width_roll:{value:'30'}}});
  expect(priced.data).toMatchObject({linePrice:42.90});
  const oldArgs={formJson:JSON.stringify(browserForm)};
  const bytes=(input:unknown)=>Buffer.byteLength(JSON.stringify(input));
  const oldCandidateBytes=input.pricingChecks.reduce((total,check)=>total+bytes({formJson:JSON.stringify({
    ...browserForm,treeJson:draft.treeJson,width:check.width,height:check.height,quantity:check.quantity,
    optionSelectionsJson:check.selections,pricingFormulaOverride:draft.treeJson.meta?.pricingFormula,
  })}),0);
  const oldRepeatedBytes=bytes(oldArgs)+oldCandidateBytes+bytes({productId:product.id,treeJson:draft.treeJson});
  const newBytes=Buffer.byteLength(JSON.stringify(caseArgs))+Buffer.byteLength(JSON.stringify(input));
  console.log('PRODUCT_PRICING_ARGUMENT_BYTES', {oldRepeatedBytes,newBytes,oldControlBytes:Buffer.byteLength(JSON.stringify(oldArgs)),newControlBytes:Buffer.byteLength(JSON.stringify(caseArgs))});
  expect(newBytes).toBeLessThan(oldRepeatedBytes);
},40000);

test('choice base percentage checks dynamic unit ceiling, preserves other choices, and prices after save and publish', async () => {
  const { organizationId, userId, app, actor, registry, gateway } = await staffFixture();
  const [material] = await db.insert(materials).values({
    organizationId, name: 'Synthetic window film', sku: 'WINDOW-TEST', type: 'roll', costPerUnit: '1',
    materialForm: 'roll', inventoryUnit: 'square_foot', consumptionUnit: 'square_foot',
  }).returning();
  const formula = 'total_sqft * p';
  const [product] = await db.insert(products).values({
    organizationId, name: 'Window film disposable fixture', description: 'Synthetic percent test',
    isActive: true, pricingEngine: 'pricingFormula',
    pricingFormula: formula, primaryMaterialId: material.id, measurementMode: 'dimensions_required', pricingProfileKey: 'default',
  }).returning();
  const tree = originalVinylConfiguration(material.id);
  tree.meta.pricingFormula = formula;
  tree.meta.pricingV2.base = { perSqftCents: 288, minimumChargeCents: 0 };
  tree.nodes.contour.input.defaultValue = 'no';
  tree.nodes.contour.choices = [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }];
  const [source] = await db.insert(pbv2TreeVersions).values({
    organizationId, productId: product.id, status: 'ACTIVE', schemaVersion: 2, treeJson: tree, createdByUserId: userId,
  }).returning();
  await db.update(products).set({ pbv2ActiveTreeVersionId: source.id }).where(eq(products.id, product.id));
  const pricingCase = (contour: string, expectedTotalCents: number, finishing = 'no') => ({
    label: `Contour ${contour} / finishing ${finishing}`, width: 4, height: 4, quantity: 240, selections: { contour, finishing }, expectedTotalCents,
  });
  const pricingChecks = [pricingCase('no', 7680), pricingCase('yes', 8640), pricingCase('no', 9601, 'yes')];
  const operation = 'products.edit_draft_configuration';
  const input = {
    productId: product.id, sourceTreeVersionId: source.id,
    createDraft:true,
    candidate: { options: [{ kind: 'set_choice_base_percentage', input: 'contour', choice: 'yes', percent: 10, rounding: 'unit_cent_up' }] },
    pricingChecks,
  };
  await expect(registry.preview(operation, actor, { ...input, pricingChecks: undefined })).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: 'pricingChecks', reason: expect.stringContaining('calculator case') })],
  });
  await expect(registry.preview(operation, actor, { ...input, builder: { options: input.candidate.options } })).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: 'builder', reason: expect.stringContaining('tested candidate') })],
  });
  const changeBase = (perSqftCents: number, expectedTotalCents: number) => registry.preview(operation, actor, {
    ...input, candidate: { ...input.candidate, base: { perSqftCents } }, pricingChecks: [pricingCase('yes', expectedTotalCents)],
  });
  await expect(changeBase(270, 7920)).resolves.toMatchObject({ preview: { details: { pricingChecks: [expect.objectContaining({ totalCents: 7920 })] } } });
  await expect(changeBase(342, 10080)).resolves.toMatchObject({ preview: { details: { pricingChecks: [expect.objectContaining({ totalCents: 10080 })] } } });
  const preview = await registry.preview(operation, actor, input);
  expect(preview.preview.details).toMatchObject({
    willActivate: false, changes: [expect.objectContaining({ field: 'Contour Cutting → Yes', after: expect.stringContaining('10% of base price') })],
    pricingChecks: pricingChecks.map(check => expect.objectContaining({ totalCents: check.expectedTotalCents })),
  });
  const pending = await dispatchNativeGoFixture(app, gateway, actor, operation, input);
  await pending.go().expect(200);
  await pending.go().expect(200);
  const versions = await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId, product.id));
  const draft = versions.find(version => version.status === 'DRAFT')!;
  expect(versions).toHaveLength(2);
  expect(draft.treeJson.nodes.contour.choices[0]).toEqual(tree.nodes.contour.choices[0]);
  expect(draft.treeJson.nodes.finishing).toEqual(tree.nodes.finishing);
  expect(draft.treeJson.meta.pricingV2.base).toEqual(tree.meta.pricingV2.base);
  const reopen = await request(app).get(`/api/products/${product.id}/pbv2/tree`).expect(200);
  expect(reopen.body.draft ?? reopen.body.data?.draft).toMatchObject({ id: draft.id, treeJson: draft.treeJson });
  const saved = await registry.read('products.preview_draft_pricing', actor, { productId: product.id, treeVersionId: draft.id, cases: pricingChecks });
  expect(saved).toMatchObject({ cases: pricingChecks.map(check => expect.objectContaining({ totalCents: check.expectedTotalCents })) });
  const publish = await dispatchNativeGoFixture(app, gateway, actor, 'products.publish_configuration', { treeVersionId: draft.id, confirmWarnings: true });
  await publish.go().expect(200);
  const [buyer] = await db.insert(customers).values({ organizationId, companyName: 'Synthetic film buyer' }).returning();
  const { pricedOrderEntry } = await import('../operations/orderEntry');
  for (const check of pricingChecks) {
    const args = { productId: product.id, width: check.width, height: check.height, quantity: check.quantity,
      expectedTreeVersionId: draft.id, optionSelectionsJson: Object.fromEntries(Object.entries(check.selections).map(([key, value]) => [key, { value }])) };
    const http = await request(app).post('/api/quotes/calculate').send(args).expect(200);
    const priced = await registry.readForDispatch('products.get_pricing', actor, args);
    expect(priced.data).toMatchObject({ linePrice: check.expectedTotalCents / 100, priceBreakdown: http.body.priceBreakdown });
    const order = await pricedOrderEntry(organizationId, userId, {
      requestId: randomUUID(), header: { customerId: buyer.id, label: 'Disposable pricing check' },
      lines: [{ productId: product.id, width: check.width, height: check.height, quantity: check.quantity,
        selections: Object.entries({ ...check.selections, vinyl: 'white', laminate: 'gloss' }).map(([key, value]) => ({ key, value })) }],
    });
    expect(order.lines[0].detail.totalCents).toBe(check.expectedTotalCents);
  }
}, 40_000);

test('a tested active-product save publishes once, preserves the unrelated draft and saved prices, and rejects a stale review', async () => {
  const {organizationId, userId, actor, app, registry, gateway} = await staffFixture();
  // Mirror the single-draft constraint on the deployed database. It predates the synthetic foundation.
  await db.execute(sql`create unique index if not exists pbv2_tree_versions_one_draft_per_product on pbv2_tree_versions (product_id) where status = 'DRAFT'`);
  const [material] = await db.insert(materials).values({organizationId, name:'Film', sku:'TEST-FILM', type:'roll', costPerUnit:'1'}).returning();
  const [product] = await db.insert(products).values({
    organizationId, name:'Disposable Active Film', description:'Live pricing fixture', isActive:true, pricingEngine:'pricingFormula',
    pricingFormula:'total_sqft * p', pricingProfileKey:'default', primaryMaterialId:material.id, measurementMode:'dimensions_required',
  }).returning();
  const tree = originalVinylConfiguration(material.id);
  tree.meta.pricingFormula = 'total_sqft * p';
  tree.meta.pricingV2.base = {perSqftCents:288, minimumChargeCents:0};
  tree.nodes.contour.choices = [{value:'no',label:'No'}, {value:'yes',label:'Yes'}];
  tree.nodes.contour.input.defaultValue = 'no';
  const [source] = await db.insert(pbv2TreeVersions).values({
    organizationId,productId:product.id,status:'ACTIVE',schemaVersion:2,treeJson:{...tree,status:'ACTIVE'},createdByUserId:userId,
  }).returning();
  await db.update(products).set({
    pbv2ActiveTreeVersionId:source.id, updatedAt:sql`timestamp '2026-12-15 12:00:00.123456'`,
  }).where(eq(products.id,product.id));
  const operation = 'products.edit_live_configuration';
  const draftOperation = 'products.edit_draft_configuration';
  const input = {productId:product.id,sourceTreeVersionId:source.id,
    candidate:{options:[{kind:'set_choice_base_percentage',input:'contour',choice:'yes',percent:10,rounding:'unit_cent_up'}]},
    pricingChecks:['no','yes'].map(choice=>({label:choice,width:4,height:4,quantity:240,selections:{contour:choice},
      expectedTotalCents:choice==='yes'?8640:7680})),
  };
  const draftInput = {...input,createDraft:true};
  await expect(registry.preview(draftOperation,actor,input)).rejects.toThrow(/Use Save Changes/);
  const earlierDraftReview = await dispatchNativeGoFixture(app,gateway,actor,draftOperation,draftInput);
  const draftURL = `/api/products/${product.id}/pbv2/draft`;
  const unrelatedTree = structuredClone(tree);
  unrelatedTree.nodes.contour.input.defaultValue = 'yes';
  const draft = await request(app).put(draftURL)
    .send({treeJson:unrelatedTree,createDraft:true,skipAutoActivation:true}).expect(200);
  const [unrelated] = await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,draft.body.data.id));
  await earlierDraftReview.go().expect(409);
  await expect(registry.preview(draftOperation,actor,draftInput)).rejects.toThrow(/already has an unpublished draft/);
  const collision = await request(app).put(draftURL).send({treeJson:tree,createDraft:true,skipAutoActivation:true}).expect(409);
  expect(collision.body.message).toMatch(/already has an unpublished draft/);
  await request(app).put(draftURL).send({
    treeJson:tree,draftId:unrelated.id,skipAutoActivation:true,expectedDraftUpdatedAt:'2000-01-01T00:00:00.000Z',
  }).expect(409);

  const [customer] = await db.insert(customers).values({organizationId,companyName:'Review fixture'}).returning();
  const [quote] = await db.insert(quotes).values({organizationId,customerId:customer.id,userId,label:'Existing quote',
    subtotal:'76.80',totalPrice:'76.80'}).returning();
  const [quoteLine] = await db.insert(quoteLineItems).values({
    quoteId:quote.id,productId:product.id,productName:product.name,width:'4',height:'4',quantity:240,linePrice:'76.80',
    pbv2SnapshotJson:{},priceBreakdown:{basePrice:76.8,optionsPrice:0,total:76.8,formula:product.pricingFormula ?? ''},
  }).returning();
  const [order] = await db.insert(orders).values({
    organizationId,customerId:customer.id,orderNumber:'TEST-PRINT-1',createdByUserId:userId,subtotal:'76.80',total:'76.80',
  }).returning();
  const [orderLine] = await db.insert(orderLineItems).values({
    orderId:order.id,productId:product.id,description:product.name,quantity:240,unitPrice:'0.32',totalPrice:'76.80',
  }).returning();

  await expect(registry.preview(operation,{...actor,organizationRole:'employee'},input)).rejects.toThrow();
  await expect(registry.preview(operation,actor,{...input,sourceTreeVersionId:unrelated.id})).rejects.toThrow(/current active version/);
  const [before] = await db.select().from(products).where(eq(products.id,product.id));
  expect(before.pbv2ActiveTreeVersionId).toBe(source.id);

  const editorSave = `/api/products/${product.id}/save-live-configuration`;
  const invalid = await request(app).post(editorSave).send({
    expectedProductUpdatedAt: before.updatedAt.toISOString(), expectedActiveTreeVersionId: source.id,
    product:{name:'Must roll back',pricingFormula:'total_sqft * ('},treeJson:tree,confirmWarnings:true,
  }).expect(400);
  expect(invalid.body.message).toMatch(/Manual Formula is invalid/);
  expect((await db.select().from(products).where(eq(products.id,product.id)))[0]).toEqual(before);

  const preview = await registry.preview(operation,actor,input);
  const display = presentNativeReview(operation,preview);
  expect(display?.title).toBe('Save and publish changes to Disposable Active Film');
  expect(display?.lines.map(line=>line.fields.find(field=>field.label==='Calculator total')?.value)).toEqual(['$76.80','$86.40']);
  const stale = await dispatchNativeGoFixture(app,gateway,actor,operation,input);
  const review = await dispatchNativeGoFixture(app,gateway,actor,operation,input);
  const published = await review.go().expect(200);
  expect(published.body.data.plan.preview.title).toBe('Published');
  expect(published.body.data.result.details.productConfigurationChanged).toBe(true);
  await review.go().expect(200);
  await stale.go().expect(409);
  const active = await request(app).get(`/api/products/${product.id}/pbv2/tree`).expect(200);
  const newId = active.body.data.active.id;
  expect(newId).not.toBe(source.id);
  const versions = await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
  expect(versions.filter(version=>version.status==='ACTIVE').map(version=>version.id)).toEqual([newId]);
  expect(versions.filter(version=>version.status==='DRAFT')).toHaveLength(1);
  expect(versions.find(version=>version.id===unrelated.id)).toEqual(unrelated);
  const price = await request(app).post('/api/quotes/calculate').send({
    productId:product.id,width:4,height:4,quantity:240,expectedTreeVersionId:newId,optionSelectionsJson:{contour:{value:'yes'}},
  }).expect(200);
  expect(price.body.linePrice).toBe(86.4);
  expect((await db.select().from(quoteLineItems).where(eq(quoteLineItems.id,quoteLine.id)))[0]).toEqual(quoteLine);
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id,orderLine.id)))[0]).toEqual(orderLine);

  const { ExistingProductEditService } = await import('../services/assistant/existingProductEditService');
  const legacy = new ExistingProductEditService();
  const legacyEdit = {organizationId,productId:product.id,operations:{operations:[
    {op:'update_pbv2_option_configuration',mutations:[
      {kind:'set_choice_base_percentage',input:'contour',choice:'yes',percent:15,rounding:'line_total'},
    ]},
  ]}};
  const legacyProposal = await legacy.buildProposal(legacyEdit);
  expect(legacyProposal).toMatchObject({treeId:newId,sourceLifecycle:'ACTIVE',canonicalOperationReference:'products.save_live_editor_configuration.v1'});
  const savedLegacy = await legacy.execute({...legacyEdit,expectedFingerprint:legacyProposal.fingerprint,userId});
  const legacyPrice = await request(app).post('/api/quotes/calculate').send({
    productId:product.id,width:4,height:4,quantity:240,expectedTreeVersionId:savedLegacy.treeId,
    optionSelectionsJson:{contour:{value:'yes'}},
  }).expect(200);
  expect(legacyPrice.body.linePrice).toBe(88.32);
  expect((await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id,unrelated.id)))[0]).toEqual(unrelated);
  await expect(legacy.execute({...legacyEdit,expectedFingerprint:legacyProposal.fingerprint,userId}))
    .rejects.toMatchObject({code:'EXISTING_PRODUCT_EDIT_STALE'});
});

test('a tested review can update an explicitly selected saved draft without activating the product', async () => {
  const { organizationId, userId, app, actor, registry, gateway } = await staffFixture();
  const [material] = await db.insert(materials).values({
    organizationId, name: 'Draft source vinyl', sku: 'DRAFT-SOURCE-VINYL', type: 'roll', costPerUnit: '1',
    materialForm: 'roll', inventoryUnit: 'square_foot', consumptionUnit: 'square_foot',
  }).returning();
  const [product] = await db.insert(products).values({
    organizationId, name: 'Draft-only product', description: 'Draft source fixture', isActive: false,
    pricingEngine: 'pricingFormula', pricingFormula: originalFormula, primaryMaterialId: material.id,
    measurementMode: 'dimensions_required', pricingProfileKey: 'default',
  }).returning();
  const [source] = await db.insert(pbv2TreeVersions).values({
    organizationId, productId: product.id, status: 'DRAFT', schemaVersion: 2,
    treeJson: originalVinylConfiguration(material.id), createdByUserId: userId,
  }).returning();
  const candidate = vinylChange(product.id, source.id);
  // The provider can send these named selections in any key order. PostgreSQL
  // JSONB normalizes that order between saving a proposal and preparing GO.
  const input = {
    ...candidate,
    draftId: source.id,
    pricingChecks: candidate.pricingChecks.map(check => ({
      ...check, selections: Object.fromEntries(Object.entries(check.selections ?? {}).reverse()),
    })),
  };
  const operation = 'products.edit_draft_configuration';
  const drafts = () => db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId, product.id));
  await expect(registry.preview(operation, actor, { ...input, draftId:undefined, sourceTreeVersionId: randomUUID() }))
    .rejects.toMatchObject({ status: 409 });
  await expect(registry.preview(operation, actor, { ...input, draftId:undefined })).rejects.toThrow(/already has an unpublished draft/);
  const stale = await dispatchNativeGoFixture(app, gateway, actor, operation, input);
  await db.update(pbv2TreeVersions).set({ updatedAt: new Date('2026-01-01T17:00:00Z') }).where(eq(pbv2TreeVersions.id, source.id));
  await stale.go().expect(409);
  expect(await drafts()).toHaveLength(1);

  const preview = await registry.preview(operation, actor, input);
  expect(preview.preview.details).toMatchObject({
    sourceDraftVersion: source.id, previousActiveVersion: null, willActivate: false,
    updatesSavedDraft: true,
    pricingChecks: input.pricingChecks.map(check => expect.objectContaining({ totalCents: check.expectedTotalCents })),
  });
  const checked = await dispatchNativeGoFixture(app, gateway, actor, operation, input);
  const savedDraft = await checked.go().expect(200);
  expect(savedDraft.body.data.plan.preview.title).toBe('Draft saved');
  await checked.go().expect(200);
  const versions = await drafts();
  expect(versions).toHaveLength(1);
  expect(versions[0]).toMatchObject({id:source.id,status:'DRAFT'});
  expect(versions[0].treeJson).not.toEqual(source.treeJson);
  expect((await db.select().from(products).where(eq(products.id, product.id)))[0])
    .toMatchObject({ isActive: false, pbv2ActiveTreeVersionId: null, pricingFormula: originalFormula });
}, 40000);
