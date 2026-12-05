import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "@jest/globals";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { optionTreeV2Schema } from "@shared/optionTreeV2";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { organizations, organizationAiSettings, users, userOrganizations, products, materials, pbv2TreeVersions, productOptions, aiExecutionPlans } from "@shared/schema";
import {staffOperationsFor} from '../operations';
import { db } from "../db";

import { createDrizzleCloneInactiveProductDraftStore } from "../services/assistant/cloneInactiveProductDraftPersistence";
import { CloneInactiveProductDraftService } from "../services/assistant/cloneInactiveProductDraftService";
import { createProductCloneApplicationTool } from "../services/assistant/productCloneApplicationTool";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";

// Only native image processing is unrelated to this synthetic Product test.
jest.unstable_mockModule("sharp", () => ({ default: jest.fn() }));
let DrizzleAssistantRepository: typeof import("../storage/assistant.repo").DrizzleAssistantRepository;
let AssistantService: typeof import("../services/assistant/assistantService").AssistantService;
const previousSecret=process.env.SESSION_SECRET;
afterAll(()=>{if(previousSecret===undefined)delete process.env.SESSION_SECRET;else process.env.SESSION_SECRET=previousSecret;});
let registerAssistantExecutionRoutes: typeof import("../routes/assistantExecution.routes").registerAssistantExecutionRoutes;
beforeAll(async () => {
  ({ DrizzleAssistantRepository } = await import("../storage/assistant.repo"));
  ({ AssistantService } = await import("../services/assistant/assistantService"));
  process.env.SESSION_SECRET=randomUUID();
  ({ registerAssistantExecutionRoutes } = await import("../routes/assistantExecution.routes"));
}, 120000);

const created: Array<{ orgId: string; userId: string }> = [];
const newName = "Transparent PET Film (non-adhesive)";
const permission = "assistant.products.clone_to_inactive_draft";
const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/products", pageTitle: "Products", selectedRecordIds: [], activeFilters: [], capturedAt: new Date().toISOString(), unsavedChanges: false });

async function fixture() {
  const suffix = randomUUID();
  const [org] = await db.insert(organizations).values({ name: `Clone acceptance ${suffix}`, slug: `clone-${suffix}` }).returning();
  await db.insert(organizationAiSettings).values({ orgId: org.id, mode: "printershero_managed", isEnabled: true, assistantEnabled: true });
  const [user] = await db.insert(users).values({ email: `clone-${suffix}@example.test`, firstName: "Clone", lastName: "Acceptance", role: "admin" }).returning();
  created.push({ orgId: org.id, userId: user.id });
  await db.insert(userOrganizations).values({organizationId:org.id,userId:user.id,role:'admin'});
  const [material] = await db.insert(materials).values({ organizationId: org.id, name: "Synthetic PET", sku: suffix, type: "roll", costPerUnit: "0.3712" }).returning();
  const [source] = await db.insert(products).values({ organizationId: org.id, name: "Translucent", description: "Synthetic configurable source", category: "Films", primaryMaterialId: material.id, requiresProductionJob: true, requiresProofApproval: true, artworkPolicy: "required", isTaxable: true, pricingMode: "area", measurementMode: "dimensions_required", sheetWidth: "54.00", sheetHeight: "120.00", pricingProfileConfig: { allowRotation: true, productionRoute: "synthetic-roll-print" }, optionsJson: [], priceBreaks: { enabled: true, type: "quantity", tiers: [{ minValue: 10, discountType: "percentage", discountValue: 7.5 }] } }).returning();
  const treeJson = {
    schemaVersion: 2, status: "ACTIVE", rootNodeIds: ["finish", "contour", "weed"], edges: [],
    nodes: {
      finish: { id: "finish", kind: "question", type: "INPUT", status: "ENABLED", key: "finish", label: "Finish", input: { type: "select", required: true, selectionKey: "finish", defaultValue: "gloss" }, choices: [{ value: "gloss", label: "Gloss", isDefault: true, pricingImpact: [] }, { value: "matte", label: "Matte", pricingImpact: [{ mode: "addPerSqft", amountCents: 75 }] }] },
      contour: { id: "contour", kind: "question", type: "INPUT", status: "ENABLED", key: "contour", label: "Contour", input: { type: "select", required: false, selectionKey: "contour", defaultValue: "no" }, choices: [{ value: "no", label: "No", pricingImpact: [] }, { value: "yes", label: "Yes", pricingImpact: [{ mode: "addPercent", basis: "base", percent: 10 }] }] },
      weed: { id: "weed", kind: "question", type: "INPUT", status: "ENABLED", key: "weed", label: "Weed and tape", input: { type: "select", required: false, selectionKey: "weed", defaultValue: "no" }, visibility: { rules: [{ type: "equals", selectionKey: "contour", value: "yes" }] }, choices: [{ value: "no", label: "No", pricingImpact: [] }, { value: "yes", label: "Yes", pricingImpact: [{ mode: "addPercent", basis: "base", percent: 20 }] }] },
    },
    meta: { pricingV2: { base: { perSqftCents: 437, perPieceCents: 0, minimumChargeCents: 1925 } }, materialId: material.id, productionRoute: "synthetic-roll-print", requiresProofApproval: true },
    pricingMatrix: { dimensions: ["finish"], rows: [{ id: "gloss", when: { finish: "gloss" }, variables: { base_price: 437 }, qtyTiers: [{ minQty: 1, maxQty: 9, perSqftCents: 437 }, { minQty: 10, perSqftCents: 391 }] }, { id: "matte", when: { finish: "matte" }, variables: { base_price: 512 } }] },
  };
  expect(optionTreeV2Schema.safeParse(treeJson).success).toBe(true);
  const [tree] = await db.insert(pbv2TreeVersions).values({ organizationId: org.id, productId: source.id, status: "ACTIVE", schemaVersion: 2, treeJson }).returning();
  await db.update(products).set({ pbv2ActiveTreeVersionId: tree.id }).where(eq(products.id, source.id));
  const repo = new DrizzleAssistantRepository();
  const scope = { organizationId: org.id, userId: user.id };
  const conversation = await repo.createConversation({ ...scope, operatorMode: "model_driven_v1" });
  const authority = resolveAssistantActorAuthority({ actorUserId: user.id, organizationId: org.id, organizationRole: "admin", authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
  expect(authority.grants).toContain(permission);
  const actor = { userId: user.id, organizationRole:'admin', email: user.email, permissions: authority.grants, ipAddress: null, userAgent: null };
  const trusted = { scope, actor, permissions: authority.grants, conversationId: conversation.id, context: { ...context, entityType: "product" as const, entityId: source.id }, correlationId: randomUUID(), goal: "Duplicate this Product" };
  const app = express(); app.use(express.json());
  let currentRole = "admin";
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:user.id,role:'admin',accountType:'INTERNAL_USER'},organizationId:org.id,orgRole:currentRole});next();};
  const middleware={isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth,requireOrgOwnerAdmin:auth};
  (await import('../routes/products.routes')).registerProductRoutes(app,middleware);
  registerAssistantExecutionRoutes(app,middleware);
  return { org, user, source, tree, treeJson, repo, scope, actor, trusted, app, middleware, conversation, changeRole: (role: string) => { currentRole = role; } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

// Seed the exact historical card format without restoring its old gateway binding.
async function historicalTurn(f: Fixture, message: string, args: Record<string, unknown>, retainedId?: string) {
  const context=retainedId?{...f.trusted.context,entityId:retainedId}:f.trusted.context;
  const result=await createProductCloneApplicationTool().execute({arguments:args,context:{...f.trusted,goal:message,context}});
  const turn=await f.repo.createFoundationTurn({...f.scope,conversationId:f.conversation.id,actor:f.actor,message,context,correlationId:randomUUID(),response:'Historical product review',structuredCards:result.presentation?.cards??[]});
  if(!turn)throw new Error('Historical turn not saved');return turn;
}

async function prepareGo(f: Fixture, turnId: string) {
  const response = await request(f.app).post(`/api/assistant/conversations/${f.conversation.id}/plans`).send({ turnId, context: f.trusted.context });
  expect(response.status).toBe(201);
  expect(response.body.data.plan.status).toBe("awaiting_confirmation");
  return response.body.data;
}
async function go(f: Fixture, prepared: any) {
  return request(f.app).post(`/api/assistant/plans/${prepared.plan.id}/confirmations`).send({ expectedPlanVersion: prepared.plan.planVersion, confirmationToken: prepared.confirmationToken, context: f.trusted.context });
}
async function rows(f: Fixture) { return db.select().from(products).where(eq(products.organizationId, f.org.id)); }
async function sourceReadback(f: Fixture) { return { product: (await rows(f)).find((row) => row.id === f.source.id), tree: (await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.id, f.tree.id)))[0] }; }

afterEach(async () => {
  for (const row of created.splice(0)) {
    await db.delete(organizations).where(eq(organizations.id, row.orgId));
    await db.delete(users).where(eq(users.id, row.userId));
  }
});

describe("Operator clone integration on disposable PostgreSQL 16", () => {
  test('ordinary chat retains scoped source choices across turns; native HTTP and GO copy the selected draft', async()=>{
    const f=await fixture(),foreign=await fixture(),registry=staffOperationsFor(f.app);
    const nativeTree={schemaVersion:2,nodes:{},edges:[],rootNodeIds:[],meta:f.treeJson.meta};
    await db.update(pbv2TreeVersions).set({treeJson:{...nativeTree,status:'ACTIVE'}}).where(eq(pbv2TreeVersions.id,f.tree.id));
    const [draft]=await db.insert(pbv2TreeVersions).values({organizationId:f.org.id,productId:f.source.id,status:'DRAFT',schemaVersion:2,treeJson:{...nativeTree,status:'DRAFT',draftMarker:'native-draft'}}).returning();
    await db.insert(products).values({organizationId:f.org.id,name:'Translucent Matte',description:'another candidate'});
    const requestedChanges={newName,basePricing:{perSqftCents:390}};
    const query={query:'Translucent',requestedChanges};
    const nativeChoices=(await request(f.app).post('/api/products/clone-candidates').send(query).expect(200)).body;
    expect(nativeChoices.candidates).toHaveLength(2);
    expect(nativeChoices.candidates.map((c:any)=>c.productId)).not.toContain(foreign.source.id);
    await request(f.app).post(`/api/products/${foreign.source.id}/duplicate`).send({}).expect(404);
    const decide=jest.fn<import('../services/assistant/operatorRuntime').AssistantOperatorDecisionProvider['decide']>(async({goal,observations,trustedObservations})=>{
      const call=(operation:string,args:Record<string,unknown>)=>({kind:'call_tools' as const,calls:[{toolName:'application.dispatch',arguments:{operation,arguments:args}}]});
      if(goal==='Find source choices') return observations.length?{kind:'ask_user',question:'Which source should be copied?',missingInformation:['Product selection']}:call('products.clone_candidates',query);
      const prior=trustedObservations?.find(o=>o.toolName==='products.clone_candidates')?.data as typeof nativeChoices;
      const candidate=prior.candidates.find((c:any)=>c.productId===f.source.id);
      return call('products.duplicate',{productId:candidate.productId,candidateRevision:candidate.candidateRevision,requestedChanges:prior.requestedChanges});
    });
    const service=new AssistantService(f.repo,{getCapabilities:async()=>({enabled:true,toolsEnabled:true,providerConfigured:true})},()=>({decide}),{resolveProvider:async()=>({enabled:true,provider:'openai',model:'synthetic'})} as never,registry);
    (await import('../routes/assistant.routes')).registerAssistantRoutes(f.app,f.middleware,{repository:f.repo,service});
    const turn=(message:string)=>request(f.app).post(`/api/assistant/conversations/${f.conversation.id}/turns`).send({context:f.trusted.context,message,clientRequestId:randomUUID()});
    await turn('Find source choices').expect(201);
    const result=(await turn('Select the original Translucent').expect(201)).body.data;
    const card=result.message.structuredCards.find((c:any)=>c.kind==='action_proposal');
    expect(card.plan).toMatchObject({action:'native.reviewed_operation',operation:'products.duplicate',snapshot:{preview:{details:{sourceTreeId:draft.id,requestedChanges}}}});
    const prepared=await prepareGo(f,result.turnId);
    expect(await rows(f)).toHaveLength(2);
    expect((await go(f,prepared)).status).toBe(200);
    expect((await go(f,prepared)).status).toBe(200);
    const chat=(await rows(f)).find(p=>p.name===newName)!;
    const native=(await request(f.app).post(`/api/products/${f.source.id}/clone`).send({requestedChanges:{...requestedChanges,newName:'Native copy'}}).expect(200)).body;
    for(const id of [chat.id,native.id]){const [tree]=await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,id));expect(tree).toMatchObject({status:'DRAFT',treeJson:{draftMarker:'native-draft',meta:{pricingV2:{base:{perSqftCents:390}}}}});}
    expect(await rows(f)).toHaveLength(4);
  });

  test('candidate proof rejects altered instructions, conversation and same-ID source revisions before mutation',async()=>{
    const f=await fixture(),registry=staffOperationsFor(f.app),a={...f.scope,organizationRole:'admin',permissions:['assistant.internal_staff'],sourceContext:{conversationId:f.conversation.id,activeAttachmentIds:[]}};
    const requestedChanges={newName},result=await registry.read('products.clone_candidates',a,{query:'Translucent',requestedChanges}) as any;
    const args={productId:f.source.id,requestedChanges,candidateRevision:result.candidates[0].candidateRevision};
    await registry.preview('products.duplicate',a,args);
    await expect(registry.preview('products.duplicate',a,{...args,requestedChanges:{newName:'other'}})).rejects.toMatchObject({status:409});
    await expect(registry.preview('products.duplicate',{...a,sourceContext:{...a.sourceContext,conversationId:randomUUID()}},args)).rejects.toMatchObject({status:409});
    await expect(registry.preview('products.duplicate',{...a,organizationRole:'employee'},args)).rejects.toMatchObject({status:404});
    await db.update(pbv2TreeVersions).set({treeJson:{...f.treeJson,versionMarker:'changed'}}).where(eq(pbv2TreeVersions.id,f.tree.id));
    await expect(registry.preview('products.duplicate',a,args)).rejects.toMatchObject({status:409});expect(await rows(f)).toHaveLength(1);
  });
  test.each([
    "Duplicate this Product and name it Transparent PET Film (non-adhesive). Keep everything else the same.",
    "Clone Translucent and name the copy Transparent PET Film (non-adhesive).",
    "Copy Translucent and rename it Transparent PET Film (non-adhesive). Keep all existing pricing and options.",
    "Make another Product identical to Translucent called Transparent PET Film (non-adhesive).",
    "Use Translucent as the starting point for Transparent PET Film (non-adhesive).",
  ])("saved historical clone card -> HTTP GO -> persisted readback: %s", async (message) => {
    const f = await fixture(); const original = await sourceReadback(f);
    const result = await historicalTurn(f, message, { ...(message.includes("this Product") ? {} : { sourceQuery: "Translucent" }), requestedChanges: { newName } });
    const card: any = result.assistantMessage.structuredCards?.find((item: any) => item.kind === "action_proposal");
    expect(card.plan.action).toBe("products.clone_to_inactive_draft");
    expect(card.summary).toContain("Source unchanged");
    const store = createDrizzleCloneInactiveProductDraftStore();
    const proposal = await store.getProposal({ organizationId: f.org.id, proposalId: card.plan.proposalId });
    expect(proposal?.sourceProductId).toBe(f.source.id);
    expect(proposal?.preview.requestedChanges).toEqual({ newName });
    expect(proposal?.preview.source.pbv2Tree.treeJson).toEqual(f.treeJson);
    expect(await rows(f)).toHaveLength(1);
    const prepared = await prepareGo(f, result.turnId);
    expect(await rows(f)).toHaveLength(1); // even plan issuance cannot clone
    const executed = await go(f, prepared);
    expect(executed.status).toBe(200);
    expect(executed.body.data.result.status).toBe("succeeded");
    const details = executed.body.data.result.details.cloneInactiveDraft;
    expect(details).toMatchObject({ productName: newName, inactive: true, pbv2Status: "DRAFT", readbackVerified: true, sourceUnchanged: true });
    expect(details.editorLink).toBe(`/products/${details.productId}/edit?draftTreeVersionId=${details.pbv2TreeVersionId}`);
    const clone = (await rows(f)).find((row) => row.id === details.productId)!;
    expect(clone).toBeDefined(); expect(clone.isActive).toBe(false); expect(clone.pbv2ActiveTreeVersionId).toBeNull();
    for (const [key, value] of Object.entries(original.product!)) if (!["id", "name", "isActive", "pbv2ActiveTreeVersionId", "createdAt", "updatedAt"].includes(key)) expect((clone as any)[key]).toEqual(value);
    const [tree] = await db.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.productId, clone.id), eq(pbv2TreeVersions.id, details.pbv2TreeVersionId)));
    expect(tree.status).toBe("DRAFT"); expect(tree.treeJson).toEqual({ ...f.treeJson, status: "DRAFT" });
    expect(await sourceReadback(f)).toEqual(original);
    expect((await go(f, prepared)).body.data.result.details.cloneInactiveDraft.productId).toBe(clone.id);
    expect(await rows(f)).toHaveLength(2);
  });

  test("explicit current source wins over retained Product context", async () => {
    const f = await fixture();
    const [retained] = await db.insert(products).values({ organizationId: f.org.id, name: "Old unrelated context", description: "Must not clone" }).returning();
    const result = await historicalTurn(f, "Duplicate Translucent, name it Transparent PET Film (non-adhesive).", { sourceQuery: "Translucent", requestedChanges: { newName } }, retained.id);
    const card: any = result.assistantMessage.structuredCards?.find((item: any) => item.kind === "action_proposal");
    expect((await createDrizzleCloneInactiveProductDraftStore().getProposal({ organizationId: f.org.id, proposalId: card.plan.proposalId }))?.sourceProductId).toBe(f.source.id);
  });

  test("ambiguous sources use saved candidates and retain exact requested changes", async () => {
    const f = await fixture();
    await db.update(products).set({ name: "Translucent Gloss" }).where(eq(products.id, f.source.id));
    const [other] = await db.insert(products).values({ organizationId: f.org.id, name: "Translucent Matte", description: "Second candidate" }).returning();
    await db.insert(pbv2TreeVersions).values({ organizationId: f.org.id, productId: other.id, status: "DRAFT", schemaVersion: 2, treeJson: { ...f.treeJson, status: "DRAFT" } });
    const result = await historicalTurn(f, "Copy Translucent as Transparent PET Film (non-adhesive) at $4 per square foot.", { sourceQuery: "Translucent", requestedChanges: { newName, basePricing: { perSqftCents: 400 } } });
    const selection: any = result.assistantMessage.structuredCards?.find((item: any) => item.kind === "product_candidate_selection");
    expect(selection.details.candidates).toHaveLength(2);
    expect(await rows(f)).toHaveLength(2);
    const continued = await historicalTurn(f, `Select ${f.source.id}`, { candidateId: f.source.id });
    const card: any = continued.assistantMessage.structuredCards?.find((item: any) => item.kind === "action_proposal");
    const proposal = await createDrizzleCloneInactiveProductDraftStore().getProposal({ organizationId: f.org.id, proposalId: card.plan.proposalId });
    expect(proposal?.preview.requestedChanges).toEqual({ newName, basePricing: { perSqftCents: 400 } });
    const executed = await go(f, await prepareGo(f, continued.turnId));
    expect(executed.body.data.result.status).toBe("succeeded");
    const readback = await createDrizzleCloneInactiveProductDraftStore().loadSource({ organizationId: f.org.id, productId: executed.body.data.result.details.cloneInactiveDraft.productId });
    expect(readback?.pbv2Tree.treeJson).toEqual({ ...f.treeJson, status: "DRAFT", meta: { ...f.treeJson.meta, pricingV2: { base: { ...f.treeJson.meta.pricingV2.base, perSqftCents: 400 } } } });
  });

  test.each(["tree", "proof", "name_collision", "expired"])("GO blocks %s changes without creating a clone", async (failure) => {
    const f = await fixture();
    const result = await historicalTurn(f, "Duplicate this Product and rename the copy.", { requestedChanges: { newName } });
    const prepared = await prepareGo(f, result.turnId);
    if (failure === "tree") await db.update(pbv2TreeVersions).set({ treeJson: { ...f.treeJson, nodes: {} }, updatedAt: new Date() }).where(eq(pbv2TreeVersions.id, f.tree.id));
    if (failure === "proof") await db.update(products).set({ requiresProofApproval: false }).where(eq(products.id, f.source.id));
    if (failure === "name_collision") await db.insert(products).values({ organizationId: f.org.id, name: newName, description: "Conflicting name" });
    if (failure === "expired") await db.update(aiExecutionPlans).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(aiExecutionPlans.id, prepared.plan.id));
    const response = await go(f, prepared);
    expect(response.status).toBe(409);
    expect(await rows(f)).toHaveLength(failure === "name_collision" ? 2 : 1);
  });

  test("unsupported related configuration is explicit and cannot produce partial success", async () => {
    const f = await fixture();
    await db.insert(productOptions).values({ productId: f.source.id, name: "Legacy option", type: "select" });
    const result = await createProductCloneApplicationTool().execute({ arguments: { requestedChanges: { newName } }, context: f.trusted });
    expect(result).toMatchObject({ status: "rejected", failureCode: "CLONE_CONFIGURATION_UNSUPPORTED", warning: expect.stringContaining("options") });
    expect(await rows(f)).toHaveLength(1);
  });

  test("missing source, cross-tenant source, invalid changes and unauthorized preparation fail closed", async () => {
    const f = await fixture(); const foreign = await fixture(); const tool = createProductCloneApplicationTool();
    const invoke = (args: Record<string, unknown>, trusted = f.trusted) => tool.execute({ arguments: args, context: trusted });
    expect(await invoke({ sourceQuery: "No such source", requestedChanges: { newName } })).toMatchObject({ status: "rejected", failureCode: "CLONE_SOURCE_NOT_FOUND" });
    expect(await invoke({ requestedChanges: { newName } }, { ...f.trusted, context: { ...f.trusted.context, entityId: foreign.source.id } })).toMatchObject({ status: "rejected", failureCode: "CLONE_SOURCE_NOT_FOUND" });
    expect(await invoke({ requestedChanges: { newName, inventedOptions: [] } })).toMatchObject({ status: "rejected", failureCode: "CLONE_ARGUMENTS_INVALID" });
    expect(await invoke({ requestedChanges: { newName } }, { ...f.trusted, permissions: [] })).toMatchObject({ status: "permission_denied" });
    expect(await rows(f)).toHaveLength(1);
  });

  test("permission loss before GO prevents execution", async () => {
    const f = await fixture();
    const turn = await historicalTurn(f, "Clone this Product and rename it.", { requestedChanges: { newName } });
    const prepared = await prepareGo(f, turn.turnId);
    f.changeRole("employee");
    expect((await go(f, prepared)).status).toBe(409);
    expect(await rows(f)).toHaveLength(1);
  });

  test("concurrent canonical clone transactions create only one Product", async () => {
    const f = await fixture();
    const result = await historicalTurn(f, "Duplicate this Product and rename it.", { requestedChanges: { newName } });
    // Exercise the canonical transaction race itself; UI GO gating is verified above.
    const card: any = result.assistantMessage.structuredCards?.find((item: any) => item.kind === "action_proposal");
    const clones = new CloneInactiveProductDraftService(createDrizzleCloneInactiveProductDraftStore());
    const replay = () => clones.execute({ organizationId: f.org.id, actorUserId: f.user.id, proposalId: card.plan.proposalId, proposalFingerprint: card.plan.proposalFingerprint, idempotencyKey: randomUUID() });
    const [first, second] = await Promise.all([replay(), replay()]);
    expect(first.productId).toBe(second.productId); expect([first.reused, second.reused].sort()).toEqual([false, true]); expect(await rows(f)).toHaveLength(2);
  });
});
