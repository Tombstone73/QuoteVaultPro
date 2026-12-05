import {createHash} from 'node:crypto';
import {and, eq, inArray, sql} from 'drizzle-orm';
import {z} from 'zod';
import {customerContacts, customerContactLinks, customerNotes, customerCreditTransactions, customers, externalIdentityMappings, insertCustomerSchema, insertCustomerContactSchema} from '@shared/schema';
import {CUSTOMER_PAYMENT_TERM_VALUES} from '@shared/customerCommercialConfiguration';
import {PORTAL_ROLES} from '@shared/portalPermissions';
import {db} from '../db';
import {CustomersRepository} from '../storage/customers.repo';
import {canManageCustomerCommercialConfiguration} from '../services/customerCommercialConfigurationAccess';
import {canonicalCustomerContactOperations} from '../services/customers/canonicalCustomerContactOperations';
import {getCustomerMergePreview,mergeDuplicateCustomers,mergeCustomers,mergeSelectableFields} from '../services/customerCanonicalIdentityService';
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
export const basicCustomerCreate = z.object({companyName:text.min(1), customerType:z.enum(['business','individual']).optional(), email:text.optional(), phone:text.optional(), website:text.optional(),
  paymentTerms:z.enum(CUSTOMER_PAYMENT_TERM_VALUES).optional(), notes:text.optional(), primaryContact:primary.optional()}).strict();
export const createCustomer = defineStaffProtected({ id:'customers.create_profile',version:'1',description:'Create a customer and optional primary contact.',
  transports:[{method:'POST',path:'/api/customers'}],available,input:basicCustomerCreate,effects:['Create customer, optional contact and primary relationship, and customer audit.'],
  authorize(actor,input) {
    if ((input.paymentTerms !== undefined || input.primaryContact?.portalAccessRole !== undefined) && !canManageCustomerCommercialConfiguration(actor.organizationRole)) throw new StaffOperationError(403,'Owner or Admin required for terms or portal role.');
    insertCustomerSchema.parse(input);
  },
  preview(_a,input){return {summary:`Create ${input.companyName}`,details:{customer:input},revision:'new'};},
  execute(a,{primaryContact,...customer},tx){return canonicalCustomerContactOperations.createCustomer({organizationId:a.organizationId,actorUserId:a.userId,customer,primaryContact,portalAccessRole:primaryContact?.portalAccessRole},tx);}
});

const person = z.object({firstName:text,lastName:text,email:text.nullable().optional(),phone:text.nullable().optional(),mobile:text.nullable().optional(),title:text.nullable().optional(),isPrimary:z.boolean().optional(),
  flags:z.array(text).nullable().optional(),street1:text.max(255).optional(),street2:text.max(255).optional(),city:text.max(100).optional(),state:text.max(100).optional(),postalCode:text.max(20).optional(),country:text.max(100).optional(),internalNotes:text.max(10000).nullable().optional()}).strict();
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

const ledgerFields=z.object({transactionType:z.enum(['charge','payment','adjustment']),amount:text.regex(/^-?\d{1,8}(?:\.\d{1,2})?$/),description:text,referenceNumber:text.max(100).nullable().optional()}).strict();
export const addLedger=defineStaffProtected({id:'customers.add_credit_transaction',description:'Record a legacy customer credit transaction; does not change the customer balance.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/credit-transactions'}],available,authorize:scoped,input:z.object({customerId:id,transaction:ledgerFields}).strict(),effects:['Add the reviewed transaction to the customer credit history.'],
  async preview(a,i,tx){const {customer}=await companyState(a,i.customerId,tx,false);return {summary:`Record ${i.transaction.transactionType} for ${customer.companyName}`,revision:revision(customer),details:i};},
  async execute(a,i,tx){const r=await repository(tx).createCustomerCreditTransactionForOrganization(a.organizationId,i.customerId,{customerId:i.customerId,userId:a.userId,...i.transaction});if(!r)throw new StaffOperationError(404,'Customer not found');return r;} });

export const editLedger=defineStaffProtected({id:'customers.edit_credit_transaction',description:'Edit the selected legacy customer credit history record.',version:'1',
  transports:[{method:'PATCH',path:'/api/customer-credit-transactions/:id'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({transactionId:id,patch:ledgerFields.partial().strict().refine(p=>Object.keys(p).length>0)}).strict(),effects:['Edit the selected transaction; do not reassign its customer or author.'],
  async preview(a,i,tx){const q=(tx??db).select({row:customerCreditTransactions}).from(customerCreditTransactions).innerJoin(customers,eq(customerCreditTransactions.customerId,customers.id)).where(and(eq(customers.organizationId,a.organizationId),eq(customerCreditTransactions.id,i.transactionId)));
    const [r]=await(tx?q.for('update'):q);if(!r)throw new StaffOperationError(404,'Customer credit transaction not found');return {summary:'Edit customer credit transaction',revision:revision(r),details:{before:r.row,...i}};},
  execute:(a,i,tx)=>repository(tx).updateCustomerCreditTransactionForOrganization(a.organizationId,i.transactionId,i.patch) });

export const adjustBalance=defineStaffProtected({id:'customers.adjust_balance',description:'Apply a credit or debit adjustment to the legacy customer balance.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:customerId/apply-credit'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({customerId:id,amount:z.number().finite().positive().max(99999999.99).multipleOf(0.01),type:z.enum(['credit','debit']),reason:text.min(1)}).strict(),effects:['Insert adjustment history and update the customer balance.'],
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

export const deleteCustomer=defineStaffProtected({id:'customers.delete',description:'Delete a customer and review all affected foreign-key relationships.',version:'2',
  transports:[{method:'DELETE',path:'/api/customers/:id'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,input:z.object({customerId:id}).strict(),
  effects:['Permanently delete the customer and listed cascading records; clear exactly the listed foreign-key references.'],
  async preview(a,{customerId},tx){
    const runner=tx??db;
    const {customer}=await companyState(a,customerId,tx,false);
    const nq=runner.select().from(customerNotes).where(eq(customerNotes.customerId,customerId)).orderBy(customerNotes.id).limit(51);
    const notes=await(tx?nq.for('update'):nq);
    if(notes.length>50)throw new StaffOperationError(409,'Too many dependent notes for one review.');
    const {effects,stamps}=await customerDeleteEffects(a.organizationId,customerId,tx);
    return {summary:`Delete ${customer.companyName}; ${effects.length} dependent change(s)`,revision:revision({customer,notes,effects,stamps}),details:{customer,effects,deletedNotes:notes.map(n=>({id:n.id,note:n.note,isInternal:n.isInternal}))}};
  },
  async execute(a,{customerId},tx){await repository(tx).deleteCustomer(a.organizationId,customerId);return {message:'Customer deleted successfully'};}
});

export const mergeDuplicate = defineStaffProtected({id:'customers.merge_duplicate',description:'Merge an unlinked duplicate customer and move its reviewed notes to the survivor.',version:'1',
  transports:[{method:'POST',path:'/api/customers/:survivorId/merge-duplicate'}],available:a=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:scoped,
  input:z.object({survivorCustomerId:id,duplicateCustomerId:id,reason:text.trim().max(500).nullable().optional()}).strict(),
  effects:['Keep the survivor; move the listed notes, archive and mark the duplicate superseded, and create the native merge audit.'],
  async preview(a,i,tx){const ids=[i.survivorCustomerId,i.duplicateCustomerId].sort();if(ids[0]===ids[1])throw new StaffOperationError(400,'Choose two different customers');
    const runner=tx??db;const q=runner.select().from(customers).where(and(eq(customers.organizationId,a.organizationId),inArray(customers.id,ids))).orderBy(customers.id);
    const rows=await(tx?q.for('update'):q);if(rows.length!==2)throw new StaffOperationError(404,'Customer not found');
    if(rows.some(r=>r.externalAccountingId||r.mergedIntoCustomerId))throw new StaffOperationError(409,'Linked or previously merged identities require the native merge workflow.');
    const mappings=await runner.select({id:externalIdentityMappings.id}).from(externalIdentityMappings).where(and(eq(externalIdentityMappings.organizationId,a.organizationId),eq(externalIdentityMappings.entityType,'customer'),inArray(externalIdentityMappings.entityId,ids))).limit(1);
    if(mappings.length)throw new StaffOperationError(409,'External identity reconciliation requires the native merge workflow.');
    const impact=await customerDeleteEffects(a.organizationId,i.duplicateCustomerId,tx,true);
    const movedTables=new Set(['customer_notes','customer_contacts','customer_contact_links','quotes','orders','customer_credit_transactions','customer_account_credits','customer_account_credit_applications','customer_account_credit_application_batches','customer_production_folder_references','customer_portal_access','customer_portal_onboarding_batch_items','inbound_attachment_classification_rules','inbound_order_records','customer_contact_import_company_records','customer_contact_import_contact_records','customer_contact_import_relationship_records']);
    const moved=impact.effects;
    if(moved.some(e=>!movedTables.has(e.table)))throw new StaffOperationError(409,'This merge requires additional native reconciliation.');
    const linkQuery=(tx??db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,a.organizationId),inArray(customerContactLinks.customerId,ids))).orderBy(customerContactLinks.id);
    const links=await(tx?linkQuery.for('update'):linkQuery);const replaced=links.filter(l=>l.customerId===i.duplicateCustomerId&&links.some(s=>s.customerId===i.survivorCustomerId&&s.contactId===l.contactId&&s.status!=='removed')).map(l=>l.id);
    const moves=moved.map(e=>({table:e.table,id:e.id,field:e.column,before:e.previous,after:i.survivorCustomerId})).filter(e=>e.table!=='customer_contact_links'||!replaced.includes(e.id));
    return {summary:`Merge ${rows.find(r=>r.id===i.duplicateCustomerId)!.companyName} into ${rows.find(r=>r.id===i.survivorCustomerId)!.companyName}`,revision:revision([rows,impact,links]),details:{...i,moves,removedDuplicateLinks:replaced,survivorUnchanged:true,duplicateAfter:{status:'archived',isActive:false,mergedIntoCustomerId:i.survivorCustomerId,mergedByUserId:a.userId,notes:[rows.find(r=>r.id===i.duplicateCustomerId)!.notes,`Superseded by customer ${i.survivorCustomerId} during reviewed canonical customer merge${i.reason?`: ${i.reason}`:'.'}`].filter(Boolean).join('\n')}}};},
  execute:(a,i,tx)=>mergeDuplicateCustomers({...i,reviewed:true,organizationId:a.organizationId,actorUserId:a.userId,dbClient:tx as unknown as typeof db}) });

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
    const impacts=[];for(const duplicateCustomerId of i.sourceCustomerIds){const impact=await mergeDuplicate.preview(a,{survivorCustomerId:i.survivorCustomerId,duplicateCustomerId,reason:i.reason},tx);
      for(const l of links.filter(l=>l.customerId===duplicateCustomerId)){if(survivorLinks.some(s=>s.contactId===l.contactId&&s.status!=='removed'))removed.add(l.id);else survivorLinks.push(l);}
      const moves=z.array(z.object({table:text,id,field:text,before:id,after:id})).parse(impact.details.moves);
      impacts.push({...impact.details,moves:moves.filter(m=>m.table!=='customer_contact_links'||!removed.has(m.id)),removedDuplicateLinks:links.filter(l=>l.customerId===duplicateCustomerId&&removed.has(l.id)).map(l=>l.id),revision:impact.revision});}
    const active=links.filter(l=>!removed.has(l.id)&&l.status==='active');const primary=i.primaryContactId??active.find(l=>l.isPrimary)?.contactId??null;
    if(primary&&!active.some(l=>l.contactId===primary))throw new StaffOperationError(409,'Selected primary is not an active surviving relationship.');
    return {summary:`Merge ${impacts.length} source customer(s)`,revision:revision([impacts,fields,links]),details:{...i,selectedValues:fields,sources:impacts,primaryUpdates:primary?active.map(l=>({id:l.id,contactId:l.contactId,before:l.isPrimary,after:l.contactId===primary})):[]}};},
  execute:(a,i,tx)=>mergeCustomers({...i,reviewed:true,organizationId:a.organizationId,actorUserId:a.userId},tx)});
