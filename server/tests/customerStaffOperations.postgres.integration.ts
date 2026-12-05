import { randomUUID } from 'node:crypto';
import express from 'express';
import { and, eq,sql } from 'drizzle-orm';
import { expect, test } from '@jest/globals';
import { customers, customerNotes, organizations, users, userOrganizations, organizationAiSettings, auditLogs,invoices,payments,customerAccountCreditApplications,customerAccountCredits } from '@shared/schema';
import {applyCustomerCredit,recordCustomerAdvance} from '../services/billing/customerAccountCreditOperations';
import { registerCustomerRelationsRoutes } from '../routes/customerRelations.routes';
import request from 'supertest';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerCustomerRoutes } from '../routes/customers.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

test('commercial review rejects stale and foreign targets; valid GO changes credit and audits it exactly once', async () => {
  const org = randomUUID(), other = randomUUID(), user = randomUUID();
  await db.insert(organizations).values([org, other].map(id => ({ id, name: 'Synthetic credit review', slug: id })));
  await db.insert(users).values({ id: user, role: 'admin' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const [local, foreign] = await db.insert(customers).values([org, other].map(organizationId => ({ organizationId, companyName: 'Synthetic customer' }))).returning();
  const app = express(); app.use(express.json());
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER', role: 'admin' }, organizationId: org, orgRole: 'admin' }); next(); };
  const middleware = { isAuthenticated: identity, tenantContext: identity, isAdmin: identity };
  registerCustomerRoutes(app, middleware); registerAssistantExecutionRoutes(app, middleware);
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const actor = { organizationId: org, userId: user, organizationRole: 'admin', permissions: ['assistant.internal_staff'] };
  const op = 'customers.configure_commercial';
  const args = (customerId: string) => ({ update: { operation: 'set_credit_limit', customerIds: [customerId], creditLimit: 120 } });
  const logs = () => db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, org), eq(auditLogs.entityId, local.id), eq(auditLogs.actionType, 'customer_credit_limit_updated')));
  await expect(registry.preview(op, actor, args(foreign.id))).rejects.toMatchObject({ status: 404 });
  const stale = await dispatchNativeGoFixture(app, gateway, actor, op, args(local.id));
  await db.update(customers).set({ creditLimit: '15.00', updatedAt: new Date() }).where(eq(customers.id, local.id));
  expect((await stale.go()).status).not.toEqual(200);
  const valid = await dispatchNativeGoFixture(app, gateway, actor, op, args(local.id));
  expect(await logs()).toHaveLength(0);
  await valid.go().expect(200); await valid.go();
  expect(await logs()).toHaveLength(1);
  const [saved] = await db.select().from(customers).where(eq(customers.id, local.id));
  expect(Number(saved.creditLimit)).toBe(120);
});

test('mounted customer create, statement, notes, import and reviewed note cascade on disposable records', async()=>{
  const organizationId=randomUUID(),userId=randomUUID();await db.insert(organizations).values({id:organizationId,name:'Synthetic maintenance',slug:organizationId});
  await db.insert(users).values({id:userId,role:'admin'});await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin',accountType:'INTERNAL_USER'}});next()};
  const app=express();app.use(express.json());const middleware={isAuthenticated:identity,tenantContext:identity,isAdmin:identity};
  registerCustomerRoutes(app,middleware);registerCustomerRelationsRoutes(app,middleware);registerAssistantExecutionRoutes(app,middleware);
  const reg=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:reg});
  const {body:customer}=await request(app).post('/api/customers').send({companyName:'Disposable customer'}).expect(200);
  const customerId=customer.id,path=`/api/customers/${customerId}`;
  const {body:statement}=await request(app).get(`${path}/statement?includeInvoices=false`).expect(200);
  expect(statement.sections.invoices).toBeNull();expect(statement).toEqual(await reg.read('customers.statement',actor,{customerId,includeInvoices:false}));
  await request(app).get(`${path}/activity`).expect(200);await request(app).get(`${path}/transactions`).expect(200);
  const {body:note}=await request(app).post(`${path}/notes`).send({note:'first note'}).expect(200);
  const stale=await dispatchNativeGoFixture(app,gateway,actor,'customers.delete',{customerId});
  await request(app).patch(`/api/customer-notes/${note.id}`).send({note:'changed note'}).expect(200);
  expect((await stale.go()).status).toBe(409);
  const fresh=await dispatchNativeGoFixture(app,gateway,actor,'customers.delete',{customerId});await fresh.go().expect(200);
  expect(await db.select().from(customerNotes).where(eq(customerNotes.id,note.id))).toHaveLength(0);
  const csvData='Company Name,Phone\nCSV synthetic,123';
  const preview=await request(app).post('/api/customers/import').send({csvData,dryRun:true}).expect(200);expect(preview.body.imported.created).toBe(1);
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.import_csv',{csvData})).go().expect(200);
  const [imported]=await db.select().from(customers).where(eq(customers.organizationId,organizationId));expect(imported.phone).toBe('123');
  const {body:c}=await request(app).post(`/api/customers/${imported.id}/contacts`).send({firstName:'Linked',lastName:'Person',email:'person@example.invalid'}).expect(200);
  const deletion=await reg.preview('customers.delete',actor,{customerId:imported.id});
  expect(deletion.preview.details.effects).toEqual(expect.arrayContaining([expect.objectContaining({table:'customer_contacts',id:c.id,action:'clear'}),expect.objectContaining({table:'customer_contact_links',action:'delete'})]));
  const pair={customerId:imported.id,contactId:c.id};
  await (await dispatchNativeGoFixture(app,gateway,actor,'contacts.relationship_status',{...pair,status:'former'})).go().expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'contacts.unlink_customer',pair)).go().expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'contacts.link_customer',{...pair,setPrimary:false})).go().expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'contacts.set_primary',pair)).go().expect(200);
  const [duplicate]=await db.insert(customers).values({organizationId,companyName:'Duplicate fixture'}).returning();
  const [moved]=await db.insert(customerNotes).values({customerId:duplicate.id,userId,note:'move, do not delete'}).returning();
  const merge={survivorCustomerId:imported.id,duplicateCustomerId:duplicate.id};
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.merge_duplicate',merge)).go().expect(200);
  const [savedNote]=await db.select().from(customerNotes).where(eq(customerNotes.id,moved.id));expect(savedNote.customerId).toBe(imported.id);
  const {body:entry}=await request(app).post(`/api/customers/${imported.id}/credit-transactions`).send({transactionType:'adjustment',amount:'5.00',description:'History only'}).expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.edit_credit_transaction',{transactionId:entry.id,patch:{description:'Reviewed history'}})).go().expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.adjust_balance',{customerId:imported.id,amount:2.50,type:'credit',reason:'fixture'})).go().expect(200);
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.set_production_folder',{customerId:imported.id,pathOrUri:'/synthetic/folder'})).go().expect(200);
  await request(app).get('/api/customers/export').expect(200).expect('Content-Type',/csv/);
  const advance=await dispatchNativeGoFixture(app,gateway,actor,'customers.record_advance',{customerId:imported.id,amountCents:1200});await advance.go().expect(200);await advance.go().expect(200);
  const pathCredit=`/api/customers/${imported.id}/account-credit`;
  await request(app).post(`${pathCredit}/issue`).send({amountCents:300,reason:'fixture'}).expect(400);
  await request(app).post(`${pathCredit}/issue`).set('Idempotency-Key','fixture').send({amountCents:300,reason:'fixture'}).expect(200);
  expect((await request(app).get(pathCredit).expect(200)).body.availableCents).toBe(1500);
  const form={customerId:imported.id,profile:{displayName:'Reviewed form',blindShipping:true},creditLimit:75,paymentTerms:'net_15',localCompanyFolderPath:'/synthetic/revised'};
  await expect(reg.preview('customers.edit_form',{...actor,organizationRole:'member'},form)).rejects.toMatchObject({status:403});
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.edit_form',form)).go().expect(200);
  const [edited]=await db.select().from(customers).where(eq(customers.id,imported.id));expect(edited).toMatchObject({displayName:'Reviewed form',blindShipping:true,creditLimit:'75.00',paymentTerms:'net_15'});
  const [source]=await db.insert(customers).values({organizationId,companyName:'Merge source'}).returning();
  const {body:chosen}=await request(app).post(`/api/customers/${source.id}/contacts`).send({firstName:'Merge',lastName:'Primary',isPrimary:true}).expect(200);
  const selection=await reg.read('customers.merge_preview',actor,{customerIds:[imported.id,source.id]}) as {conflicts:Record<string,unknown>};
  const selected={survivorCustomerId:imported.id,sourceCustomerIds:[source.id],fieldChoices:Object.fromEntries(Object.keys(selection.conflicts).map(k=>[k,imported.id])),primaryContactId:chosen.id};
  const selectedReview=await reg.preview('customers.merge_selected',actor,selected);expect(selectedReview.preview.details.primaryUpdates).toEqual(expect.arrayContaining([expect.objectContaining({contactId:chosen.id,after:true}),expect.objectContaining({contactId:c.id,after:false})]));
  await (await dispatchNativeGoFixture(app,gateway,actor,'customers.merge_selected',selected)).go().expect(200);
},60000);

test('native and GO reverse equivalent allocations/lots; stale plans, replay and a failed audit cannot duplicate or partially settle',async()=>{
  const organizationId=randomUUID(),userId=randomUUID();await db.insert(organizations).values({id:organizationId,name:'Reversal fixture',slug:organizationId});
  await db.insert(users).values({id:userId,role:'admin'});await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin',accountType:'INTERNAL_USER'}});next()};
  const app=express();app.use(express.json());const mw={isAuthenticated:identity,tenantContext:identity,isAdmin:identity};registerCustomerRelationsRoutes(app,mw);registerAssistantExecutionRoutes(app,mw);
  const reg=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:reg});
  const result=[];
  for(const mode of ['native','GO']){
    const [customer]=await db.insert(customers).values({organizationId,companyName:mode}).returning();const customerId=customer.id;
    const [inv]=await db.insert(invoices).values({organizationId,customerId,createdByUserId:userId,invoiceNumber:mode==='GO'?2:1,status:'billed',subtotal:'10.00',tax:'0.00',total:'10.00',subtotalCents:1000,taxCents:0,totalCents:1000,amountPaid:'0.00',balanceDue:'10.00'}).returning();
    const input={organizationId,customerId,actorUserId:userId,amountCents:1000,idempotencyKey:randomUUID()};const {credit}=await recordCustomerAdvance(input);
    const batch=await applyCustomerCredit({...input,invoiceIds:[inv.id],allocationMode:'oldest_first',appliedAt:new Date()});const applicationId=batch.applications![0].id;
    const reason='staff correction',args={customerId,applicationId,reason},lot={customerId,creditId:credit.id,reason};
    const allocationOp='customers.reverse_credit_application',lotOp='customers.reverse_account_credit';
    await expect(reg.preview(lotOp,actor,lot)).rejects.toMatchObject({code:'CREDIT_HAS_APPLICATIONS'});
    const p=await reg.preview(allocationOp,actor,args);expect(p.preview.details).toMatchObject({amountCents:1000,after:{availableCents:1000,invoice:{amountPaid:'0.00',balanceDue:'10.00',status:'billed'}}});
    const root=`/api/customers/${customerId}`,reverseApp=`${root}/account-credit-applications/${applicationId}/reverse`,reverseLot=`${root}/account-credit/${credit.id}/reverse`;
    if(mode==='native'){await request(app).post(reverseApp).send({reason}).expect(200);await request(app).post(reverseLot).send({reason}).expect(200);}
    else {
      const stale=await dispatchNativeGoFixture(app,gateway,actor,allocationOp,args);await db.update(invoices).set({invoiceVersion:sql`${invoices.invoiceVersion}+1`}).where(eq(invoices.id,inv.id));await stale.go().expect(409);
      const action=await dispatchNativeGoFixture(app,gateway,actor,allocationOp,args);
      // Inject failure at the last durable step, after all four business row writes.
      const constraint=sql.identifier(`fail_${userId.replace(/-/g,'')}`);
      await db.execute(sql`alter table audit_logs add constraint ${constraint} check (action_type <> 'customer_account_credit_application_reversed' or entity_id <> ${sql.raw(`'${applicationId}'`)}) not valid`);
      try {expect((await action.go()).status).not.toBe(200);
        const [payment]=await db.select().from(payments).where(eq(payments.invoiceId,inv.id));expect(payment.status).toBe('succeeded');
        expect((await db.select().from(invoices).where(eq(invoices.id,inv.id)))[0].status).toBe('paid');
        expect((await db.select().from(customerAccountCreditApplications).where(eq(customerAccountCreditApplications.id,applicationId)))[0].status).toBe('active');
        expect((await db.select().from(customerAccountCredits).where(eq(customerAccountCredits.id,credit.id)))[0].status).toBe('fully_applied');
      }finally{await db.execute(sql`alter table audit_logs drop constraint ${constraint}`);}
      const retry=await dispatchNativeGoFixture(app,gateway,actor,allocationOp,args);await retry.go().expect(200);await retry.go().expect(200);
      const cancel=await dispatchNativeGoFixture(app,gateway,actor,lotOp,lot);await cancel.go().expect(200);await cancel.go().expect(200);
    }
    await request(app).post(reverseLot).send({reason}).expect(409);
    const [i]=await db.select().from(invoices).where(eq(invoices.id,inv.id));const [pay]=await db.select().from(payments).where(eq(payments.invoiceId,inv.id));const [c]=await db.select().from(customerAccountCredits).where(eq(customerAccountCredits.id,credit.id));
    const logs=await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId,organizationId),eq(auditLogs.entityName,customerId)));const reversals=logs.filter(l=>l.actionType.endsWith('_reversed'));expect(reversals).toHaveLength(2);expect(reversals.every(l=>l.userId===userId)).toBe(true);
    result.push([i.amountPaid,i.balanceDue,i.status,pay.status,c.status,c.reversalReason,c.reversedByUserId]);
  }
  expect(result[0]).toEqual(['0.00','10.00','billed','canceled','reversed','staff correction',userId]);expect(result[1]).toEqual(result[0]);
},60000);
