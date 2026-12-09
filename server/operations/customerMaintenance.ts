import {createHash} from 'node:crypto';
import {and, eq, inArray, sql} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,customerContacts, customerContactLinks, customerNotes, customerCreditTransactions, customers, externalIdentityMappings, invoices, customerPortalCompanySettings, customerVisibleProducts, insertCustomerContactSchema} from '@shared/schema';
import {createFields,nativeFormFields} from './customerFormFields';
import {authorizeProfileReferences} from './customers';
import {CUSTOMER_PAYMENT_TERM_VALUES} from '@shared/customerCommercialConfiguration';
import {PORTAL_ROLES} from '@shared/portalPermissions';
import {db} from '../db';
import {CustomersRepository} from '../storage/customers.repo';
import {canManageCustomerCommercialConfiguration} from '../services/customerCommercialConfigurationAccess';
import {canonicalCustomerContactOperations} from '../services/customers/canonicalCustomerContactOperations';
import {decideCustomerMerge,getCustomerMergePreview,mergeDuplicateCustomers,mergeCustomers,mergeSelectableFields} from '../services/customerCanonicalIdentityService';
import {retireInvoicePaymentSessions} from '../services/invoicePaymentSession.service';
import {selectRetainedQuickBooksCustomerId} from '@shared/quickBooksCustomerIdSelection';
import {customerDeleteEffects} from './customerCascade';
import {defineStaffRead,defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';

const id = z.string().trim().min(1);
const text = z.string();
const available = () => true;
const scoped = () => {};
const revision = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const repository = (tx: StaffOperationTransaction) => new CustomersRepository(tx as any);

export const mergePreview = defineStaffRead({ id:'customers.merge_preview',description:'Compare customer identities, field conflicts and related records before merging.',
  transports:[{method:'POST',path:'/api/customers/merge/preview'}], available:a=>canManageCustomerCommercialConfiguration(a.organizationRole), authorize:scoped,
  input:z.object({customerIds:z.array(id).min(2).max(20)}).strict(),read:(a,i)=>getCustomerMergePreview({organizationId:a.organizationId,...i}) });

const primary = z.object({firstName:text.min(1), lastName:text.min(1), email:text.email(), phone:text.optional(), title:text.optional(), isPrimary:z.boolean().optional(), portalAccessRole:z.enum(PORTAL_ROLES).optional()}).strict();
export const basicCustomerCreate = createFields.extend({paymentTerms:z.enum(CUSTOMER_PAYMENT_TERM_VALUES).optional(),creditLimit:z.coerce.number().finite().min(0).optional(),primaryContact:primary.optional()}).strict();
export const createCustomer = defineStaffProtected({ id:'customers.create_profile',version:'2',description:'Create a customer with the native form, including optional contact and credit configuration.',
  transports:[{method:'POST',path:'/api/customers'}],available,input:basicCustomerCreate,effects:['Create customer, optional contact and primary relationship, and customer audit. If configured, set credit limit and audit the change.'],
  async authorize(actor,input,tx) {
    if ((input.paymentTerms !== undefined || input.creditLimit!==undefined || input.primaryContact?.portalAccessRole !== undefined) && !canManageCustomerCommercialConfiguration(actor.organizationRole)) throw new StaffOperationError(403,'Owner or Admin required for terms, credit limit or portal role.');
    await authorizeProfileReferences(actor,input,tx);
  },
  preview(_a,input){return {summary:`Create ${input.companyName}`,details:{customer:input},revision:'new'};},
  async execute(a,{primaryContact,creditLimit,...fields},tx){
    const result=await canonicalCustomerContactOperations.createCustomer({organizationId:a.organizationId,actorUserId:a.userId,customer:nativeFormFields(fields),primaryContact,portalAccessRole:primaryContact?.portalAccessRole},tx);
    if(creditLimit!==undefined){const now=new Date();const [updated]=await tx.update(customers).set({creditLimit:creditLimit.toFixed(2),creditLimitConfiguredAt:now,updatedAt:now}).where(and(eq(customers.id,result.customer.id),eq(customers.organizationId,a.organizationId))).returning();
      await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'customer_credit_limit_updated',entityType:'customer',entityId:updated.id,entityName:updated.companyName,description:'Set customer credit limit during customer creation.',oldValues:{creditLimit:null,creditLimitConfiguredAt:null},newValues:{creditLimit:updated.creditLimit,creditLimitConfiguredAt:now}});
      return {...result,customer:updated};}
    return result;
  }
});

const person = insertCustomerContactSchema.omit({organizationId:true,customerId:true}).strict();
export const basicContactCreate = z.object({customerId:id.nullable().optional(),contact:person,isBilling:z.boolean().optional(),portalAccessRole:z.enum(PORTAL_ROLES).optional()}).strict();
export const createContact = defineStaffProtected({id:'contacts.create_profile',version:'1',description:'Create a contact, optionally linked to a company.',
  transports:[{method:'POST',path:'/api/contacts'},{method:'POST',path:'/api/customers/:customerId/contacts'}],available,input:basicContactCreate,
  effects:['Create contact and audit; when linked, create the relationship and apply selected billing, portal and primary settings.'],
  authorize(a,i){if (i.portalAccessRole && (!i.customerId || !canManageCustomerCommercialConfiguration(a.organizationRole))) throw new StaffOperationError(403,'Customer and Owner or Admin required to select a portal role.');
    insertCustomerContactSchema.parse(i.contact);
    if (!i.customerId && (i.isBilling || i.contact.isPrimary)) throw new StaffOperationError(400,'Company required for billing or primary contact.');},
  async preview(a,i,tx){const state=i.customerId ? await companyState(a,i.customerId,tx,i.contact.isPrimary===true) : undefined;
    return {summary:`Create ${i.contact.firstName} ${i.contact.lastName}`, details:{contact:i,company:state?.customer.companyName??null,displacedPrimary:state?.links.filter(l=>l.isPrimary && l.status==='active').map(l=>l.contactId)??[]},revision:revision(state??null)};},
  execute:(a,i,tx)=>canonicalCustomerContactOperations.createContact({organizationId:a.organizationId,actorUserId:a.userId,...i},tx) });

async function companyState(a: StaffOperationActor,customerId:string,tx?:StaffOperationTransaction,includeLinks=true) {
  const runner=tx??db;
  const q=runner.select({id:customers.id,companyName:customers.companyName,status:customers.status,updatedAt:customers.updatedAt}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,customerId)));
  const [customer]=await(tx?q.for('update'):q); if(!customer)throw new StaffOperationError(404,'Customer not found');
  const lq=runner.select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,a.organizationId),eq(customerContactLinks.customerId,customerId))).orderBy(customerContactLinks.id);
  return {customer,links:includeLinks?await(tx?lq.for('update'):lq):[]};
}

const pair=z.object({customerId:id,contactId:id}).strict();
async function relationState(a:StaffOperationActor,i:z.infer<typeof pair>,tx?:StaffOperationTransaction){
  const state=await companyState(a,i.customerId,tx);const q=(tx??db).select({id:customerContacts.id,customerId:customerContacts.customerId,updatedAt:customerContacts.updatedAt}).from(customerContacts).where(and(eq(customerContacts.organizationId,a.organizationId),eq(customerContacts.id,i.contactId)));
  const [contact]=await(tx?q.for('update'):q);if(!contact)throw new StaffOperationError(404,'Contact not found');return {...state,contact};
}

export const unlinkContact=defineStaffProtected({id:'contacts.unlink_customer',description:'Remove the selected company relationship, without deleting the person.',version:'1',
  transports:[{method:'DELETE',path:'/api/customers/:customerId/contacts/:contactId'}],available,authorize:scoped,input:pair,effects:['Mark the matching relationship removed, clear its primary flag and clear a matching legacy company reference.'],
  async preview(a,i,tx){const state=await relationState(a,i,tx);return {summary:`Unlink contact from ${state.customer.companyName}`,revision:revision(state),details:{...i,before:state.links.filter(l=>l.contactId===i.contactId),clearLegacyCompany:state.contact.customerId===i.customerId}};},
  async execute(a,i,tx){await repository(tx).unlinkCustomerContactForOrganization(a.organizationId,i.customerId,i.contactId);return {success:true};} });

const linkInput=pair.extend({setPrimary:z.boolean().default(false)}).strict();
export const linkContact=defineStaffProtected({id:'contacts.link_customer',description:'Link an existing person to an active customer without moving them away from another company.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/contacts/:contactId/link'}],available,input:linkInput,
  async authorize(a,i,tx){const {customer}=await companyState(a,i.customerId,tx,false);if(['archived','superseded'].includes(String(customer.status).toLowerCase()))throw new StaffOperationError(409,`Cannot link contacts to ${customer.status} customer ${customer.companyName}. Use the canonical active company record.`);},
  effects:['Activate or create the relationship, replace its primary, billing and portal flags, and assign legacy company if unset.'],
  async preview(a,i,tx){const state=await relationState(a,i,tx);return {summary:`Link contact to ${state.customer.companyName}`,revision:revision(state),details:{...i,before:state.links.filter(l=>l.contactId===i.contactId),after:{isPrimary:i.setPrimary,isPortal:false,isBilling:false,status:'active'},displacedPrimary:i.setPrimary?state.links.filter(l=>l.isPrimary&&l.status==='active').map(l=>l.contactId):[],assignLegacyCompany:!state.contact.customerId}};},
  execute:(a,i,tx)=>repository(tx).createCustomerContactLinkForOrganization(a.organizationId,i.customerId,i.contactId,{isPrimary:i.setPrimary}) });

export const setPrimaryContact=defineStaffProtected({...linkContact,id:'contacts.set_primary',description:'Set the primary contact for a customer.',input:pair,
  transports:[{method:'POST',path:'/api/customers/:customerId/contacts/:contactId/set-primary'}],authorize:scoped,
  preview:(a,i,tx)=>linkContact.preview(a,{...i,setPrimary:true},tx),execute:(a,i,tx)=>linkContact.execute(a,{...i,setPrimary:true},tx)});

export const legacyPrimary=defineStaffProtected({id:'contacts.set_home_primary',description:'Make this contact primary in their recorded company.',version:'1',
  transports:[{method:'POST',path:'/api/customer-contacts/:id/set-primary'}],available,authorize:scoped,input:z.object({contactId:id}).strict(),
  effects:['Set contact primary flag, clear other active primary relationships at its recorded company, and activate or create its relationship.'],
  async preview(a,{contactId},tx){const q=(tx??db).select().from(customerContacts).where(and(eq(customerContacts.organizationId,a.organizationId),eq(customerContacts.id,contactId)));
    const [row]=await(tx?q.for('update'):q);if(!row)throw new StaffOperationError(404,'Contact not found');const state=row.customerId?await relationState(a,{customerId:row.customerId,contactId},tx):null;
    return {summary:`Set ${row.firstName} ${row.lastName} primary`,revision:revision([row,state]),details:{contactId,customerId:row.customerId,beforePrimary:row.isPrimary,affectedLinks:state?.links.filter(l=>l.contactId===contactId||(l.isPrimary&&l.status==='active'))??[]}};},
  execute:(a,i,tx)=>repository(tx).updateCustomerContactForOrganization(a.organizationId,i.contactId,{isPrimary:true}) });

const ledgerFields=z.object({transactionType:text.max(50),amount:text,description:text,referenceNumber:text.max(100).nullable().optional()}).strict();
export const addLedger=defineStaffProtected({id:'customers.add_credit_transaction',description:'Record a legacy customer credit transaction; does not change the customer balance.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/credit-transactions'}],available,authorize:scoped,input:z.object({customerId:id,transaction:ledgerFields}).strict(),effects:['Add the reviewed transaction to the customer credit history.'],
  async preview(a,i,tx){const {customer}=await companyState(a,i.customerId,tx,false);return {summary:`Record ${i.transaction.transactionType} for ${customer.companyName}`,revision:revision(customer),details:i};},
  async execute(a,i,tx){const r=await repository(tx).createCustomerCreditTransactionForOrganization(a.organizationId,i.customerId,{customerId:i.customerId,userId:a.userId,...i.transaction});if(!r)throw new StaffOperationError(404,'Customer not found');return r;} });

export const editLedger=defineStaffProtected({id:'customers.edit_credit_transaction',description:'Edit the selected legacy customer credit history record.',version:'1',
  transports:[{method:'PATCH',path:'/api/customer-credit-transactions/:id'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({transactionId:id,patch:ledgerFields.partial().strict(),recordedAuthorId:id.optional()}).strict(),effects:['Edit the selected transaction and its recorded author if requested; keep its customer unchanged.'],
  async preview(a,i,tx){const q=(tx??db).select({row:customerCreditTransactions}).from(customerCreditTransactions).innerJoin(customers,eq(customerCreditTransactions.customerId,customers.id)).where(and(eq(customers.organizationId,a.organizationId),eq(customerCreditTransactions.id,i.transactionId)));
    const [r]=await(tx?q.for('update'):q);if(!r)throw new StaffOperationError(404,'Customer credit transaction not found');return {summary:'Edit customer credit transaction',revision:revision(r),details:{before:r.row,...i}};},
  execute:(a,i,tx)=>repository(tx).updateCustomerCreditTransactionForOrganization(a.organizationId,i.transactionId,{...i.patch,...(i.recordedAuthorId?{userId:i.recordedAuthorId}:{})}) });

export const adjustBalance=defineStaffProtected({id:'customers.adjust_balance',description:'Apply a credit or debit adjustment to the legacy customer balance.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/apply-credit'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({customerId:id,amount:z.number().finite(),type:z.enum(['credit','debit']),reason:text.min(1)}).strict(),effects:['Insert adjustment history and update the customer balance.'],
  async preview(a,i,tx){const q=(tx??db).select({current:customers.currentBalance,name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId)));const [r]=await(tx?q.for('update'):q);if(!r)throw new StaffOperationError(404,'Customer not found');
    return {summary:`Adjust balance for ${r.name}`,revision:revision(r),details:{...i,before:r.current,after:r.current===null?null:(Number(r.current)+(i.type==='credit'?i.amount:-i.amount)).toFixed(2)}};},
  execute:(a,i,tx)=>repository(tx).updateCustomerBalance(a.organizationId,i.customerId,i.amount,i.type,i.reason,a.userId) });

export const relationshipStatus=defineStaffProtected({id:'contacts.relationship_status',description:'Change the status of an existing contact relationship.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/contacts/:contactId/status'}],available,authorize:scoped,input:pair.extend({status:z.enum(['active','former','removed'])}).strict(),effects:['Set relationship status and clear primary status for inactive relationships.'],
  async preview(a,i,tx){const state=await relationState(a,i,tx);const matching=state.links.filter(l=>l.contactId===i.contactId);if(matching.length!==1)throw new StaffOperationError(409,'A unique relationship is required.'); return {summary:`Set relationship to ${i.status}`,revision:revision(state),details:{...i,before:matching[0],afterPrimary:i.status==='active'&&matching[0].isPrimary}};},
  execute:(a,i,tx)=>repository(tx).setCustomerContactLinkStatusForOrganization(a.organizationId,i.customerId,i.contactId,i.status) });

export const addNote=defineStaffProtected({id:'customers.add_note',description:'Add a customer note.',version:'1',transports:[{method:'POST',path:'/api/customers/:customerId/notes'}],
  available,authorize:scoped,input:z.object({customerId:id,note:text,isInternal:z.boolean().optional()}).strict(),effects:['Create a customer note attributed to the active user.'],
  async preview(a,i,tx){const {customer}=await companyState(a,i.customerId,tx,false);return {summary:`Add note to ${customer.companyName}`,revision:revision(customer),details:{...i,isInternal:i.isInternal??true}};},
  async execute(a,i,tx){const record=await repository(tx).createCustomerNoteForOrganization(a.organizationId,i.customerId,{...i,userId:a.userId});if(!record)throw new StaffOperationError(404,'Customer not found');return record;} });

export const editNote=defineStaffProtected({id:'customers.edit_note',description:'Edit a customer note or its internal visibility.',version:'1',transports:[{method:'PATCH',path:'/api/customer-notes/:id'}],
  available,authorize:scoped,input:z.object({noteId:id,patch:z.object({note:text.optional(),isInternal:z.boolean().optional()}).strict().refine(x=>Object.keys(x).length>0)}).strict(),effects:['Update note content or internal visibility.'],
  async preview(a,i,tx){const q=(tx??db).select({note:customerNotes}).from(customerNotes).innerJoin(customers,eq(customerNotes.customerId,customers.id)).where(and(eq(customers.organizationId,a.organizationId),eq(customerNotes.id,i.noteId)));
    const [row]=await(tx?q.for('update'):q);if(!row)throw new StaffOperationError(404,'Customer note not found');return {summary:'Edit customer note',revision:revision(row),details:{noteId:i.noteId,before:row.note,patch:i.patch}};},
  async execute(a,i,tx){const record=await repository(tx).updateCustomerNoteForOrganization(a.organizationId,i.noteId,i.patch);if(!record)throw new StaffOperationError(404,'Customer note not found');return record;} });

async function deletionManifest(a:StaffOperationActor,customerId:string,tx?:StaffOperationTransaction){
  const runner=tx??db;const q=runner.select().from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,customerId)));
  const [customer]=await(tx?q.for('update'):q);if(!customer)throw new StaffOperationError(404,'Customer not found');
  const {effects,stamps}=await customerDeleteEffects(a.organizationId,customerId,tx);
  return {customer:{id:customer.id,companyName:customer.companyName,status:customer.status},effects,manifest:revision({customer,effects,stamps})};
}
export const deleteImpact=defineStaffRead({id:'customers.delete_impact',description:'Page through the complete customer deletion manifest. A changed digest requires starting review again.',
  transports:[{method:'GET',path:'/api/customers/:id/delete-impact'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,
  input:z.object({customerId:id,page:z.number().int().positive().default(1),manifest:text.optional()}).strict(),async read(a,i){const m=await db.transaction(tx=>deletionManifest(a,i.customerId,tx));
    if(i.manifest&&i.manifest!==m.manifest)throw new StaffOperationError(409,'Deletion manifest changed.');
    return {customer:m.customer,manifest:m.manifest,page:i.page,total:m.effects.length,pages:Math.max(1,Math.ceil(m.effects.length/50)),effects:m.effects.slice((i.page-1)*50,i.page*50)};}});
export const deleteCustomer=defineStaffProtected({id:'customers.delete',description:'Delete a customer after reviewing all dependent changes.',version:'3',
  transports:[{method:'DELETE',path:'/api/customers/:id'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({customerId:id,manifest:text.optional()}).strict(),
  effects:['Permanently delete the customer and listed cascading records; clear exactly the listed foreign-key references.'],
  async preview(a,{customerId,manifest},tx){
    const m=await deletionManifest(a,customerId,tx);
    if((manifest || m.effects.length>50)&&manifest!==m.manifest)throw new StaffOperationError(409,'Review all pages of customers.delete_impact and supply the current manifest digest.');
    const counts=m.effects.reduce((acc,e)=>{const key=`${e.action}:${e.table}`;acc[key]=(acc[key]??0)+1;return acc;},{} as Record<string,number>);
    return {summary:`Delete ${m.customer.companyName}; ${m.effects.length} dependent change(s)`,revision:m.manifest,details:{customer:m.customer,manifest:m.manifest,counts,effects:m.effects.length<=50?m.effects:undefined,reviewPages:Math.max(1,Math.ceil(m.effects.length/50)),reviewPath:`/api/customers/${encodeURIComponent(customerId)}/delete-impact?manifest=${m.manifest}`}};
  },
  async execute(a,{customerId,manifest},tx){if(manifest && (await deletionManifest(a,customerId,tx)).manifest!==manifest)throw new StaffOperationError(409,'Deletion manifest changed.');await repository(tx).deleteCustomer(a.organizationId,customerId);return {message:'Customer deleted successfully'};}
});

export const mergeDuplicate = defineStaffProtected({id:'customers.merge_duplicate',description:'Merge an unlinked duplicate customer and move its reviewed notes to the survivor.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:survivorId/merge-duplicate'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,
  input:z.object({survivorCustomerId:id,duplicateCustomerId:id,reviewed:z.boolean().default(true),reason:text.trim().max(500).nullable().optional()}).strict(),
  effects:['Keep the survivor; move the listed notes, archive and mark the duplicate superseded, and create the native merge audit.'],
  async preview(a,i,tx){const ids=[i.survivorCustomerId,i.duplicateCustomerId].sort();if(ids[0]===ids[1])throw new StaffOperationError(400,'Choose two different customers');
    const runner=tx??db;const q=runner.select().from(customers).where(and(eq(customers.organizationId,a.organizationId),inArray(customers.id,ids))).orderBy(customers.id);
    const rows=await(tx?q.for('update'):q);if(rows.length!==2)throw new StaffOperationError(404,'Customer not found');
    if(rows.some(r=>r.mergedIntoCustomerId))throw new StaffOperationError(409,'Choose customers that have not already been merged.');
    const survivor=rows.find(r=>r.id===i.survivorCustomerId)!, source=rows.find(r=>r.id===i.duplicateCustomerId)!;
    const identityQuery=runner.select().from(externalIdentityMappings).where(and(eq(externalIdentityMappings.organizationId,a.organizationId),eq(externalIdentityMappings.entityType,'customer'),inArray(externalIdentityMappings.entityId,ids))).orderBy(externalIdentityMappings.id);
    const mappings=await(tx?identityQuery.for('update'):identityQuery);
    const decision=decideCustomerMerge({left:survivor,right:source,leftIdentities:mappings.filter(m=>m.entityId===survivor.id),rightIdentities:mappings.filter(m=>m.entityId===source.id),reviewed:i.reviewed,preferredSurvivorId:survivor.id});
    if(decision.action==='block')throw new StaffOperationError(409,decision.message);
    if(decision.requiresReviewedAction&&!i.reviewed)throw new StaffOperationError(409,'Explicit merge review required.');
    const identities=mappings.map(m=>({id:m.id,source:m.sourceSystem,type:m.sourceEntityType,sourceId:m.sourceRecordId,before:m.entityId,after:m.sourceSystem==='quickbooks'&&m.sourceEntityType==='customer'&&m.sourceRecordId.trim()!==decision.quickBooksCustomerId?null:survivor.id}));
    const iq=runner.select().from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.customerId,source.id))).orderBy(invoices.id);
    const billing=await(tx?iq.for('update'):iq);const invoiceChanges=[];
    for(const invoice of billing){
      // With internalOnly and no ownerChange this validator cannot write or contact a provider.
      const check=(t:StaffOperationTransaction)=>retireInvoicePaymentSessions(t,{organizationId:a.organizationId,invoiceId:invoice.id,expectedVersion:invoice.invoiceVersion,internalOnly:true});
      await(tx?check(tx):db.transaction(check));
      const unsynced=(invoice.qbInvoiceId??invoice.externalAccountingId??'')==='';
      invoiceChanges.push({id:invoice.id,number:invoice.invoiceNumber,from:source.id,to:survivor.id,status:invoice.status,versionBefore:invoice.invoiceVersion,versionAfter:invoice.invoiceVersion+(unsynced?1:0),
        approval:unsynced?'clear':'preserve',approvedAt:invoice.accountingApprovedAt?.toISOString()??null,approvedBy:invoice.accountingApprovedByUserId,accountingTimestamp:unsynced?'refresh':'preserve',stageTimestampChange:true});
    }
    const impact=await customerDeleteEffects(a.organizationId,i.duplicateCustomerId,tx,true);
    const movedTables=new Set(['invoices','customer_notes','customer_contacts','customer_contact_links','quotes','orders','customer_credit_transactions','customer_account_credits','customer_account_credit_applications','customer_account_credit_application_batches','customer_production_folder_references','customer_portal_access','customer_portal_onboarding_batch_items','inbound_attachment_classification_rules','inbound_order_records','customer_contact_import_company_records','customer_contact_import_contact_records','customer_contact_import_relationship_records']);
    const moved=impact.effects;
    const settings=await runner.select().from(customerPortalCompanySettings).where(and(eq(customerPortalCompanySettings.organizationId,a.organizationId),inArray(customerPortalCompanySettings.customerId,ids))).orderBy(customerPortalCompanySettings.id);
    const products=await runner.select().from(customerVisibleProducts).where(inArray(customerVisibleProducts.customerId,ids)).orderBy(customerVisibleProducts.customerId,customerVisibleProducts.productId);
    const portal=settings.filter(s=>s.customerId===source.id).map(s=>({id:s.id,after:settings.some(r=>r.customerId===survivor.id)?source.id:survivor.id}));
    const visibility=products.filter(s=>s.customerId===source.id).map(s=>({productId:s.productId,deleteSource:true,addToSurvivor:!products.some(p=>p.customerId===survivor.id&&p.productId===s.productId)}));
    const linkQuery=(tx??db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,a.organizationId),inArray(customerContactLinks.customerId,ids))).orderBy(customerContactLinks.id);
    const links=await(tx?linkQuery.for('update'):linkQuery);const replaced=links.filter(l=>l.customerId===i.duplicateCustomerId&&links.some(s=>s.customerId===i.survivorCustomerId&&s.contactId===l.contactId&&s.status!=='removed')).map(l=>l.id);
    const moves=moved.filter(e=>movedTables.has(e.table)).map(e=>({table:e.table,id:e.id,field:e.column,before:e.previous,after:i.survivorCustomerId})).filter(e=>e.table!=='customer_contact_links'||!replaced.includes(e.id));
    return {summary:`Merge ${source.companyName} into ${survivor.companyName}`,revision:revision([rows,impact,links,mappings,billing,settings,products]),details:{...i,moves,removedDuplicateLinks:replaced,identities,invoiceChanges,portal,visibility,retainedAccountingId:decision.quickBooksCustomerId,retiredAccountingIds:decision.retiredQuickBooksCustomerIds,unchangedReferences:moved.filter(e=>!movedTables.has(e.table)&&!['customer_visible_products','customer_portal_company_settings'].includes(e.table)).map(e=>({table:e.table,id:e.id,column:e.column})),duplicateAfter:{status:'archived',isActive:false,mergedIntoCustomerId:i.survivorCustomerId,mergedByUserId:a.userId,notes:[source.notes,`Superseded by customer ${survivor.id} during reviewed canonical customer merge${i.reason?`: ${i.reason}`:'.'}`].filter(Boolean).join('\n')}}};},
  execute:(a,i,tx)=>mergeDuplicateCustomers({...i,organizationId:a.organizationId,actorUserId:a.userId,dbClient:tx as unknown as typeof db}) });

const choices=z.object(Object.fromEntries(mergeSelectableFields.map(k=>[k,id.optional()]))).strict();
export const mergeSelected=defineStaffProtected({id:'customers.merge_selected',description:'Merge reviewed source customers, selecting the surviving field values.',version:'1',
  transports:[{method:'POST',path:'/api/customers/merge'}],available:mergeDuplicate.available,authorize:scoped,
  input:z.object({survivorCustomerId:id,sourceCustomerIds:z.array(id).min(1).max(19),fieldChoices:choices,primaryContactId:id.nullable().optional(),reason:text.trim().max(500).nullable().optional()}).strict(),
  effects:['Apply the reviewed field choices, move listed notes, archive the source customers and record the merge and audit entries.'],
  async preview(a,i,tx){const ids=[i.survivorCustomerId,...i.sourceCustomerIds];if(new Set(ids).size!==ids.length)throw new StaffOperationError(400,'Choose distinct customers');
    const p=await getCustomerMergePreview({organizationId:a.organizationId,customerIds:ids},tx??db);
    if(p.primaryContacts.length>1&&!i.primaryContactId)throw new StaffOperationError(409,'Choose the surviving primary contact.');
    for(const field of Object.keys(p.conflicts))if(!i.fieldChoices[field])throw new StaffOperationError(409,`Choose a source value for ${field}`);
    const fields:Record<string,unknown>={};for(const [k,v] of Object.entries(i.fieldChoices)){const source=p.customers.find(c=>c.id===v);if(!source)throw new StaffOperationError(400,'Invalid field source');fields[k]=source[k as keyof typeof source];}
    const linksQuery=(tx??db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,a.organizationId),inArray(customerContactLinks.customerId,ids))).orderBy(customerContactLinks.createdAt,customerContactLinks.id);
    const links=await(tx?linksQuery.for('update'):linksQuery);const survivorLinks=links.filter(l=>l.customerId===i.survivorCustomerId);const removed=new Set<string>();
    const impacts=[];for(const duplicateCustomerId of i.sourceCustomerIds){const impact=await mergeDuplicate.preview(a,{survivorCustomerId:i.survivorCustomerId,duplicateCustomerId,reviewed:true,reason:i.reason},tx);
      for(const l of links.filter(l=>l.customerId===duplicateCustomerId)){if(survivorLinks.some(s=>s.contactId===l.contactId&&s.status!=='removed'))removed.add(l.id);else survivorLinks.push(l);}
      const moves=z.array(z.object({table:text,id,field:text,before:id,after:id})).parse(impact.details.moves);
      impacts.push({duplicateCustomerId,retainedAccountingId:impact.details.retainedAccountingId,retiredAccountingIds:impact.details.retiredAccountingIds,identities:impact.details.identities,invoiceChanges:impact.details.invoiceChanges,portal:impact.details.portal,visibility:impact.details.visibility,duplicateAfter:impact.details.duplicateAfter,moves:moves.filter(m=>m.table!=='customer_contact_links'||!removed.has(m.id)),removedDuplicateLinks:links.filter(l=>l.customerId===duplicateCustomerId&&removed.has(l.id)).map(l=>l.id),revision:impact.revision});}
    const accounting=selectRetainedQuickBooksCustomerId(impacts.flatMap(s=>[s.retainedAccountingId,...(s.retiredAccountingIds as string[])]));
    const allIdentities=impacts.flatMap(s=>s.identities as Array<{id:string,source:string,type:string,sourceId:string,before:string,after:string|null}>);
    const finalIdentities=Array.from(new Map(allIdentities.map(m=>[m.id,{...m,after:m.source==='quickbooks'&&m.type==='customer'&&m.sourceId.trim()!==accounting.retainedQuickBooksCustomerId?null:i.survivorCustomerId}])).values());
    const active=links.filter(l=>!removed.has(l.id)&&l.status==='active');const primary=i.primaryContactId??active.find(l=>l.isPrimary)?.contactId??null;
    if(primary&&!active.some(l=>l.contactId===primary))throw new StaffOperationError(409,'Selected primary is not an active surviving relationship.');
    return {summary:`Merge ${impacts.length} source customer(s)`,revision:revision([impacts,fields,links]),details:{...i,selectedValues:fields,accounting,finalIdentities,sources:impacts.map(s=>({customerId:s.duplicateCustomerId,moves:s.moves,invoiceChanges:s.invoiceChanges,removedDuplicateLinks:s.removedDuplicateLinks,portal:s.portal,visibility:s.visibility,archive:s.duplicateAfter})),primaryUpdates:primary?active.map(l=>({id:l.id,contactId:l.contactId,before:l.isPrimary,after:l.contactId===primary})):[]}};},
  execute:(a,i,tx)=>mergeCustomers({...i,reviewed:true,organizationId:a.organizationId,actorUserId:a.userId},tx)});
