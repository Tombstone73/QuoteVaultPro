import { randomUUID } from 'node:crypto';
import express from 'express';
import { eq } from 'drizzle-orm';
import { expect, test } from '@jest/globals';
import { organizations, organizationAiSettings, pbv2TreeVersions, productIntakeSessions, products, users, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerProductRoutes } from '../routes/products.routes';
import { registerCatalogMigrationLabRoutes } from '../routes/catalogMigrationLab.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

async function staffFixture() {
  const organizationId = randomUUID(), userId = randomUUID();
  await db.insert(organizations).values({id:organizationId,name:'Synthetic product review',slug:organizationId});
  await db.insert(users).values({id:userId,role:'admin'});
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const app = express(); app.use(express.json());
  const auth:express.RequestHandler = (req,_res,next) => {Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin',accountType:'INTERNAL_USER'}}); next();};
  const middleware = {isAuthenticated:auth,isAdmin:auth,tenantContext:auth,isAdminOrOwner:auth,requireOrgOwnerAdmin:auth};
  registerProductRoutes(app,middleware); registerAssistantExecutionRoutes(app,middleware);
  registerCatalogMigrationLabRoutes(app,{...middleware,assertInternalUser:()=>true});
  const actor = {organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({vision:false,staffOperations:registry});
  return {organizationId,userId,app,actor,registry,gateway};
}

test('reviewing a priced option does not modify catalog data; one GO publishes its reviewed area rate and preserves the draft', async () => {
  const {organizationId,userId,app,actor,gateway} = await staffFixture();
  const [product] = await db.insert(products).values({organizationId,name:'Synthetic banner',description:'Price by area',isActive:true,updatedAt:new Date()}).returning();
  const tree = {schemaVersion:2,status:'ACTIVE',rootNodeIds:['weight'],edges:[],meta:{pricingV2:{base:{perSqftCents:100}}},nodes:{weight:{id:'weight',kind:'question',type:'INPUT',status:'ENABLED',key:'weight',label:'Weight',input:{type:'select',valueType:'ENUM',selectionKey:'weight',defaultValue:'13oz'},pricingImpact:[],weightImpact:[],choices:[{value:'13oz',label:'13oz Banner',sortOrder:0,pricingOverride:{mode:'set_base_rate',unit:'perSqft',appliesTo:'area',amount:150,label:'13oz Banner'}}]}}};
  const [active, draft] = await db.insert(pbv2TreeVersions).values((['ACTIVE','DRAFT'] as const).map(status => ({organizationId,productId:product.id,status,schemaVersion:2,treeJson:{...tree,status},createdByUserId:userId,updatedByUserId:userId}))).returning();
  await db.update(products).set({pbv2ActiveTreeVersionId:active.id,optionTreeJson:tree}).where(eq(products.id,product.id));
  const versions = () => db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,product.id));
  const args = {productId:product.id,confirmWarnings:true,mutations:[{kind:'update_choice_selling_rate',input:'Weight',choice:'13oz Banner',priceCents:275,basis:'per_square_foot'}]};
  const staged = await dispatchNativeGoFixture(app,gateway,actor,'products.edit_live_configuration',args);
  expect(await versions()).toHaveLength(2);
  expect((await versions()).find(v=>v.id===active.id)?.treeJson).toEqual(tree);
  await staged.go().expect(200);
  await staged.go();
  const saved = await versions();
  expect(saved).toHaveLength(3);
  expect(saved.find(v=>v.id === draft.id)).toEqual(draft);
  expect(saved.find(v=>v.id === active.id)?.status).toBe('DEPRECATED');
  const live = saved.find(v=>v.status==='ACTIVE');
  expect(live?.treeJson.nodes.weight.choices[0].pricingOverride.amount).toBe(275);
  const [fresh] = await db.select().from(products).where(eq(products.id,product.id));
  expect(fresh.pbv2ActiveTreeVersionId).toBe(live?.id);
});

test('ready wizard session creates the reviewed inactive product and configured PBV2 draft only on GO', async () => {
  const {organizationId,userId,app,actor,gateway,registry} = await staffFixture();
  const fact = (value:string) => ({value,confidence:95,evidence:[]});
  const [session] = await db.insert(productIntakeSessions).values({organizationId,sourceType:'text_description',status:'ready_for_draft',sourceText:'Custom banner. Price $2 per square foot.',createdByUserId:userId,updatedByUserId:userId,aiBriefJson:{
    workflowState:'REVIEW_READY', source:'live_ai', fallbackReason:null, overallConfidence:95,
    productIdentity:{likelyProductName:fact('Configured banner'),category:fact('Banner'),productType:fact('Roll')},
    materialAnalysis:{detectedMaterialReferences:[],likelyMaterialMatches:[],confidence:90,evidence:[]},
    sizeBehavior:{behavior:'custom_dimensions',confidence:90,evidence:[]}, quantityBehavior:{behavior:'quantity_based',confidence:90,evidence:[]},pricingAnalysis:{behavior:'area_based',confidence:90,evidence:[]},
    requiredOptions:[],optionalOptions:[{label:'Grommets',normalizedGroup:'grommets',required:false,confidence:90,sampleValues:['None','Corners'],sourcePaths:[],templateMatches:[],evidence:[]}],
    templateMatches:[],redundantFields:[],sourceEvidence:[],draftWarnings:[],missingDecisions:[],
  }}).returning();
  const args = {sessionId:session.id};
  const staged = await dispatchNativeGoFixture(app,gateway,actor,'product_intake.create_draft',args);
  expect(await db.select().from(products).where(eq(products.organizationId,organizationId))).toHaveLength(0);
  await staged.go().expect(200);
  await staged.go();
  const rows = await db.select().from(products).where(eq(products.organizationId,organizationId));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({name:'Configured banner',isActive:false,pbv2ActiveTreeVersionId:null});
  const versions = await db.select().from(pbv2TreeVersions).where(eq(pbv2TreeVersions.productId,rows[0].id));
  expect(versions).toHaveLength(1);
  expect(versions[0].status).toBe('DRAFT');
  expect(JSON.stringify(versions[0].treeJson.nodes)).toContain('Corners');
  expect(await registry.read('product_intake.draft_review',actor,args)).toMatchObject({product:{id:rows[0].id},pbv2Tree:{id:versions[0].id,status:'DRAFT'}});
});
