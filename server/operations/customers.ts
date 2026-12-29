import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import { bulkCustomerCommercialConfigurationSchema } from '@shared/customerCommercialConfiguration';
import { CUSTOMER_CREDIT_LIMIT_FILTERS, CUSTOMER_TERMS_FILTERS } from '@shared/customerListCommercialFilters';
import { auditLogs, customerContactLinks, customerContacts, customerNotes, customers, quotes, orders, userOrganizations, updateCustomerSchema, updateCustomerContactSchema } from '@shared/schema';
import {hasUsableInvoiceRecipientEmail} from '@shared/invoiceRecipientContact';
import { parseCustomerListCommercialFilters } from '../routes/customerListCommercialFilters';
import { getCustomerAccountCreditSummary } from '../services/billing/customerAccountCreditOperations';
import { customerProductionFolderReferenceRepository } from '../storage/customerProductionFolderReference.repo';
import { db } from '../db';
import { storage } from '../storage';
import { CustomersRepository } from '../storage/customers.repo';
import { getCustomerCreditExposure, getListCustomerCreditExposures } from '../services/customerCreditExposureService';
import { getOrganizationTimezone } from '../services/orderDueDateService';
import { organizationBusinessToday } from '../lib/orderDueDate';
import { canManageCustomerCommercialConfiguration } from '../services/customerCommercialConfigurationAccess';
import { updateCustomersCommercialConfigurationInTransaction } from '../services/customerBulkCommercialConfiguration.service';
import { canonicalCustomerContactOperations } from '../services/customers/canonicalCustomerContactOperations';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint, parentScopedReadEvidence, sealedReadEvidence, type ReadEvidencePolicy } from './readEvidence';

const text = z.string();
const id = text.trim().min(1);
const target = z.object({ customerId: id }).strict();
const staff = () => true; // Authentication and membership are enforced by the shared registry.
const scoped = () => {}; // Reads query by actor organization and identifier together.
const revision = (rows: unknown) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
async function requireCustomer(actor: StaffOperationActor, customerId: string, tx?: StaffOperationTransaction) {
  const query=(tx??db).select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,actor.organizationId),eq(customers.id,customerId)));
  if (!(await (tx ? query.for('share') : query)).length) throw new StaffOperationError(404,'Customer not found');
}
const customerParent = <T>(children: (data:T)=>readonly string[], visible: (actor:StaffOperationActor,id:string,refs:string[])=>Promise<readonly string[]>) =>
  parentScopedReadEvidence((input:{customerId:string})=>input.customerId,children,async (a,id,refs)=>{await requireCustomer(a,id);return visible(a,id,refs);});
const linkedContacts = (a:StaffOperationActor,id:string) => storage.getCustomerContacts(id).then(rows=>rows.filter(row=>row.organizationId===a.organizationId));
const contactRefs = (rows:Awaited<ReturnType<typeof linkedContacts>>) => rows.flatMap(row=>[row.id,...(row.linkId?[row.linkId]:[])]);
type SearchScope = Parameters<NonNullable<Parameters<typeof storage.getCustomersPaged>[2]>>[0];
const searchScopes = new WeakMap<object,SearchScope>();
const searchCustomer = (ref:string) => ({ref,fingerprint:fingerprint(['customer-search', 'customer', ref])});
const searchLink = ({linkId,customerId,contactId}:SearchScope['links'][number]) => ({ref:linkId,fingerprint:fingerprint(['customer-search','link',linkId,customerId,contactId])});
const customerListEvidence:ReadEvidencePolicy = {version:1,capture(result,input,actor) {
  const i=customerList.input.parse(input);
  const view=i.terms || i.creditLimit || (!i.view && canManageCustomerCommercialConfiguration(actor?.organizationRole)) ? 2 : 1;
  const rows=(Array.isArray(result)?result:i.view?(result as {customers:unknown[]}).customers:(result as {data:{customers:unknown[]}}).data.customers) as {id:string;contacts?:unknown[]}[];
  // Search can disclose a match through a contact even if only the company is returned.
  // Full financial views can disclose balances from records not present in the result.
  if (i.search && i.view && view===1 && result && typeof result==='object') {
    const scope=searchScopes.get(result);
    if (scope && rows.every(row=>scope.customers.includes(row.id))) return {view:3,rows:[...scope.customers.map(searchCustomer),...scope.links.map(searchLink)]};
  }
  if (i.search || view===2 || rows.some(row=>row.contacts?.length)) throw new Error('Customer list requires additional linked disclosure evidence');
  return {view,rows:rows.map(row=>({ref:row.id,fingerprint:fingerprint(['customer-list',view,row.id])}))};
},async reauthorize(actor,{view,rows}) {
  if (view===3) {
    const customersInSearch=rows.filter(row=>row.fingerprint===searchCustomer(row.ref).fingerprint).map(row=>row.ref);
    const linked=rows.filter(row=>row.fingerprint!==searchCustomer(row.ref).fingerprint);
    const [current,links]=await Promise.all([
      customersInSearch.length?db.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,actor.organizationId),inArray(customers.id,customersInSearch))):[],
      linked.length?db.select({linkId:customerContactLinks.id,customerId:customerContactLinks.customerId,contactId:customerContacts.id}).from(customerContactLinks)
        .innerJoin(customerContacts,and(eq(customerContacts.id,customerContactLinks.contactId),eq(customerContacts.organizationId,customerContactLinks.organizationId)))
        .where(and(eq(customerContactLinks.organizationId,actor.organizationId),eq(customerContactLinks.status,'active'),eq(customerContacts.status,'active'),inArray(customerContactLinks.id,linked.map(row=>row.ref)),inArray(customerContactLinks.customerId,customersInSearch))):[],
    ]);
    const allowed=new Set(links.flatMap(row=>row.customerId?[searchLink({...row,customerId:row.customerId}).fingerprint]:[]));
    return current.length===customersInSearch.length && linked.every(row=>allowed.has(row.fingerprint));
  }
  if (view!==1 && (view!==2 || !canManageCustomerCommercialConfiguration(actor.organizationRole))) return false;
  const ids=rows.map(row=>row.ref);
  const current=ids.length?await db.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,actor.organizationId),inArray(customers.id,ids))):[];
  const visible=new Set(current.map(row=>row.id));
  return rows.every(row=>visible.has(row.ref)&&row.fingerprint===fingerprint(['customer-list',view,row.ref]));
}};

export function projectCustomerForList(customer: Record<string, unknown>, commercial: boolean) {
  if (commercial) return customer;
  const { paymentTerms, creditLimit, creditLimitConfiguredAt, creditLimitConfigured, creditLimitCents,
    outstandingAr, outstandingArCents, pendingBilling, pendingBillingCents, unbilledOpenOrders,
    unbilledOpenOrdersCents, creditExposure, creditExposureCents, availableCredit, availableCreditCents,
    overLimitCents, currentBalance, ...permitted } = customer;
  return permitted;
}

const customerListInput = z.object({ view:z.literal('summary').optional(), search: text.optional(), status: text.optional(), customerType: text.optional(), assignedTo: text.optional(),
    terms: z.enum(CUSTOMER_TERMS_FILTERS).optional(), creditLimit: z.enum(CUSTOMER_CREDIT_LIMIT_FILTERS).optional(),
    page: z.number().int().optional(), pageSize: z.number().int().max(200).optional(), sortBy: text.optional(), sortDir: text.optional() }).strict();
export const customerList = defineStaffRead({
  transports: [{ method: 'GET', path: '/api/customers' }],
  id: 'customers.list', description: 'List or search customers using the staff customer list filters and field visibility.',
  input: customerListInput,
  mcpRead: { input: customerListInput.extend({ view: z.literal('summary').default('summary') }) },
  available: staff,
  evidence:customerListEvidence,
  authorize(actor, input) {
    const parsed = parseCustomerListCommercialFilters(actor.organizationRole, input);
    if (!parsed.ok) throw new StaffOperationError(parsed.status, parsed.message);
  },
  async read(actor, input) {
    const org = actor.organizationId;
    let searchScope:SearchScope|undefined;
    const pagedInput = input.view ? {...input,page:Math.max(1,input.page??1),pageSize:Math.min(20,Math.max(1,input.pageSize??20))}:input;
    const page = input.view && input.search && (!input.sortBy || ['name','companyName','status'].includes(input.sortBy))
      ? await db.transaction(tx=>new CustomersRepository(tx).getCustomersPaged(org,pagedInput,scope=>{searchScope=scope;}),{isolationLevel:'repeatable read',accessMode:'read only'})
      : input.view || input.page !== undefined || input.pageSize !== undefined ? await storage.getCustomersPaged(org,pagedInput) : undefined;
    const rows = page?.items ?? (await storage.getAllCustomers(org, input)).slice(0, 500);
    const commercial = canManageCustomerCommercialConfiguration(actor.organizationRole);
    if (input.view && page) {
      const result={page:page.page,pageSize:page.pageSize,total:page.total,totalPages:page.totalPages,customers:rows.map(({id,companyName,status,customerType,email,phone})=>({id,companyName,status,customerType,email,phone,sourceLink:{entityType:'customer',entityId:id,label:companyName,href:`/customers/${encodeURIComponent(id)}`}}))};
      if(searchScope) searchScopes.set(result,searchScope);
      return result;
    }
    const exposures = commercial ? await getListCustomerCreditExposures(org, rows) : new Map();
    const items = rows.map(row => projectCustomerForList({ ...row, ...exposures.get(row.id) }, commercial));
    return page ? { success: true, data: { customers: items, pagination: { page: page.page, pageSize: page.pageSize, total: page.total, totalPages: page.totalPages } } } : items;
  },
  sourceLinks:(data,input)=>input.view?(data as {customers:{sourceLink:{entityId:string;label:string;href:string}}[]}).customers.map(r=>r.sourceLink):[],
});

const customerDetailInput=target.extend({view:z.literal('summary').optional()});
export const customerDetail = defineStaffRead({ id: 'customers.detail', description: 'Open a customer detail including credit exposure, or use view summary for the company profile and linked contacts without account balances.', input: customerDetailInput,
  mcpRead: { input: customerDetailInput.extend({ view: z.literal('summary').default('summary') }) },
  transports: [{ method: 'GET', path: '/api/customers/:id' }],
  evidence: customerDetailEvidence(),
  available: staff, authorize: scoped, async read(actor, { customerId,view }) {
    const row = await storage.getCustomerById(actor.organizationId, customerId);
    if (!row) throw new StaffOperationError(404, 'Customer not found');
    if(view) {
      const contacts=await storage.getContactsPaged(actor.organizationId,{customerId,page:1,pageSize:10});
      return {id:row.id,companyName:row.companyName,status:row.status,customerType:row.customerType,email:row.email,phone:row.phone,website:row.website,contactCount:contacts.total,
        contacts:contacts.items.map(({id,firstName,lastName,email,phone})=>({id,firstName,lastName,email,phone})),sourceLink:{entityType:'customer',entityId:row.id,label:row.companyName,href:`/customers/${encodeURIComponent(row.id)}`}};
    }
    const timezone = await getOrganizationTimezone(actor.organizationId);
    const businessDate = organizationBusinessToday(new Date(), timezone);
    return { ...row, ...await getCustomerCreditExposure(actor.organizationId, row, db, { businessDate, timezone }) };
  },sourceLinks:(data,i)=>i.view?[(data as {sourceLink:{entityId:string;label:string;href:string}}).sourceLink]:[] });

function customerDetailEvidence():ReadEvidencePolicy {
  const summary=customerParent((data:{contacts:{id:string}[]})=>data.contacts.map(contact=>contact.id),
    async (a,id)=>(await linkedContacts(a,id)).filter(row=>row.status==='active' && row.linkStatus==='active').map(row=>row.id));
  const full=sealedReadEvidence('customers.detail',customerDetailInput,async (actor,input)=>customerDetail.read(actor,input));
  return {version:1,capture(data,input,actor) {
    return (customerDetailInput.parse(input).view ? summary : full).capture(data,input,actor);
  },reauthorize(actor,projection) {
    return (projection.view===4 ? full : summary).reauthorize(actor,projection);
  }};
}

export const customerContactsList = defineStaffRead({ id: 'customers.contacts', mcpRead: true, description: 'Read contacts linked to one customer.', input: target,
  transports: [{ method: 'GET', path: '/api/customers/:customerId/contacts' }],
  evidence:customerParent(contactRefs,async (a,id)=>contactRefs(await linkedContacts(a,id))),
  available: staff, authorize: scoped, async read(actor, { customerId }) {
    if (!await storage.getCustomerById(actor.organizationId, customerId)) throw new StaffOperationError(404, 'Customer not found');
    return linkedContacts(actor,customerId);
  } });

export const customerCommercial = defineStaffProtected({ id: 'customers.configure_commercial', version: '1',
  transports: [{ method: 'POST', path: '/api/customers/bulk-commercial-configuration' }],
  description: 'Set payment terms, credit limit or tax status for selected customers.', effects: ['Update the selected customer records and write their audit entries.'],
  input: z.object({ update: bulkCustomerCommercialConfigurationSchema }).strict(),
  available: actor => canManageCustomerCommercialConfiguration(actor.organizationRole), authorize: scoped,
  async preview(actor, { update }, tx) {
    const query = (tx ?? db).select({ id: customers.id, name: customers.companyName, updatedAt: customers.updatedAt,
      creditLimit: customers.creditLimit, configuredAt: customers.creditLimitConfiguredAt, terms: customers.paymentTerms, taxExempt: customers.isTaxExempt })
      .from(customers).where(and(eq(customers.organizationId, actor.organizationId), inArray(customers.id, update.customerIds))).orderBy(customers.id);
    const rows = await (tx ? query.for('update') : query);
    if (rows.length !== update.customerIds.length) throw new StaffOperationError(404, 'One or more selected customers are unavailable in this organization.');
    const before = rows.map(({ updatedAt, configuredAt, ...fields }) => ({ ...fields, updatedAt: updatedAt.toISOString(), configuredAt: configuredAt?.toISOString() ?? null }));
    return { summary: `Change commercial configuration for ${rows.length} customer(s)`, revision: revision(rows), details: { before, update } };
  },
  execute: (actor, { update }, tx) => updateCustomersCommercialConfigurationInTransaction(tx, { organizationId: actor.organizationId, actorUserId: actor.userId, update }),
});

export const customerAccountCredit = defineStaffRead({ id: 'customers.account_credit', description: 'Read customer account-credit balance and ledger.', input: target,
  transports: [{ method: 'GET', path: '/api/customers/:customerId/account-credit' }], available: staff, authorize: scoped,
  read: (actor, { customerId }) => getCustomerAccountCreditSummary({ organizationId: actor.organizationId, customerId }),
});

export const customerNotesList = defineStaffRead({ id: 'customers.notes', description: 'Read notes on one customer.',
  transports: [{ method: 'GET', path: '/api/customers/:customerId/notes' }], available: staff, authorize: scoped,
  input: target.extend({ noteType: text.optional(), assignedTo: text.optional() }).strict(),
  evidence:customerParent((rows:{id:string}[])=>rows.map(row=>row.id),async (a,id)=>(await storage.getCustomerNotesForOrganization(a.organizationId,id)??[]).map(row=>row.id)),
  async read(actor, { customerId, ...filters }) {
    const notes = await storage.getCustomerNotesForOrganization(actor.organizationId, customerId, filters);
    if (!notes) throw new StaffOperationError(404, 'Customer not found');
    return notes;
  } });

export const customerCreditHistory = defineStaffRead({ id: 'customers.credit_transactions', description: 'Read customer credit transaction history.',
  transports: [{ method: 'GET', path: '/api/customers/:customerId/credit-transactions' }], available: staff, authorize: scoped, input: target,
  async read(actor, { customerId }) {
    const rows = await storage.getCustomerCreditTransactionsForOrganization(actor.organizationId, customerId);
    if (!rows) throw new StaffOperationError(404, 'Customer not found');
    return rows;
  } });

export const customerNoteDelete = defineStaffProtected({ id: 'customers.delete_note', description: 'Permanently delete one customer note.',
  transports: [{ method: 'DELETE', path: '/api/customer-notes/:id' }], available: staff, authorize: scoped, version: '1',
  input: z.object({ noteId: id }).strict(), effects: ['Permanently remove the reviewed customer note.'],
  completedReceipt:'Customer note deleted.',
  async authorizeReceipt(actor,{noteId},tx,details) {
    if (details.noteId!==noteId) throw new StaffOperationError(404,'Receipt unavailable');
    await requireCustomer(actor,id.parse(details.customerId),tx);
  },
  async preview(actor, { noteId }, tx) {
    const query = (tx ?? db).select({ note: customerNotes, company: customers.companyName }).from(customerNotes)
      .innerJoin(customers, eq(customerNotes.customerId, customers.id)).where(and(eq(customers.organizationId, actor.organizationId), eq(customerNotes.id, noteId)));
    const [row] = await (tx ? query.for('update') : query);
    if (!row) throw new StaffOperationError(404, 'Customer note not found');
    return { summary: `Delete note from ${row.company}`, revision: revision(row), details: { customerId: row.note.customerId, noteId, note: row.note.note } };
  },
  async execute(actor, { noteId }, tx) {
    const [deleted] = await tx.delete(customerNotes).where(and(eq(customerNotes.id, noteId),
      inArray(customerNotes.customerId, tx.select({ id: customers.id }).from(customers).where(eq(customers.organizationId, actor.organizationId))))).returning({ id: customerNotes.id });
    if (!deleted) throw new StaffOperationError(404, 'Customer note not found');
    return { message: 'Customer note deleted successfully' };
  } });

export const contactsDirectory = defineStaffRead({ id: 'contacts.list', mcpRead: true, description: 'Search the staff contact directory and linked companies.',
  transports: [{ method: 'GET', path: '/api/contacts' }], available: staff, authorize: scoped,
  input: z.object({ customerId: id.optional(), search: text.optional(), page: z.number().int().optional(), pageSize: z.number().int().max(200).optional(),
    sortBy: text.optional(), sortDir: text.optional(), filter: text.optional() }).strict(),
  async read(actor, input) {
    const { items: contacts, ...pagination } = await storage.getContactsPaged(actor.organizationId, input);
    return { contacts, ...pagination };
  } });

// This is the native contact detail's recent activity, not the ordinary Quote list or approval queue.
export const contactDetail = defineStaffRead({ id: 'contacts.detail', mcpRead: true, description: 'Open a contact with linked customer and recent activity.',
  transports: [{ method: 'GET', path: '/api/contacts/:id' }], available: staff, authorize: scoped, input: z.object({ contactId: id }).strict(),
  async read(actor, { contactId }) {
    const row = await storage.getContactWithRelations(contactId, actor.organizationId);
    if (!row) throw new StaffOperationError(404, 'Contact not found');
    const { customer, ...contact } = row;
    const [recentOrders, recentQuotes] = await Promise.all([
      db.select({ id: orders.id, displayNumber: orders.displayNumber, numberCore: orders.numberCore, orderNumber: orders.orderNumber,
        status: orders.status, createdAt: orders.createdAt, total: orders.total }).from(orders)
        .where(and(eq(orders.organizationId, actor.organizationId), eq(orders.contactId, contactId))).orderBy(desc(orders.createdAt)).limit(10),
      db.select({ id: quotes.id, displayNumber: quotes.displayNumber, numberCore: quotes.numberCore, quoteNumber: quotes.quoteNumber,
        status: quotes.status, createdAt: quotes.createdAt, totalPrice: quotes.totalPrice }).from(quotes)
        .where(and(eq(quotes.organizationId, actor.organizationId), eq(quotes.contactId, contactId))).orderBy(desc(quotes.createdAt)).limit(10),
    ]);
    return { contact, customer: customer ? {id:customer.id,companyName:customer.companyName,email:customer.email,phone:customer.phone,website:customer.website} : null, recentOrders, recentQuotes };
  } });

export const customerFolder = defineStaffRead({ id: 'customers.production_folder', description: 'Read customer production folder reference.', input: target,
  transports: [{ method: 'GET', path: '/api/customers/:id/production-folder-reference' }], available: staff, authorize: scoped,
  evidence:customerParent(()=>[],async()=>[]),
  async read(actor, { customerId }) {
    if (!await storage.getCustomerById(actor.organizationId, customerId)) throw new StaffOperationError(404, 'Customer not found');
    return { success: true, data: await customerProductionFolderReferenceRepository.getForCustomer(actor.organizationId, customerId) ?? {
      customerId, folderType: 'production_destination', pathOrUri: null, status: 'missing', validationError: null } };
  },
});

export const contactFields = updateCustomerContactSchema.omit({organizationId:true,customerId:true}).strict();
export const contactProfile = defineStaffProtected({ id: 'contacts.edit_profile', description: 'Edit contact identity or contact details.',
  transports: [{ method: 'PATCH', path: '/api/customer-contacts/:id' }], input: z.object({ contactId: id, patch: contactFields,relationshipCustomerId:id.optional(),isBilling:z.boolean().optional() }).strict(),
  version: '2', effects: ['Update the contact, its selected billing or primary relationship, and the native contact audit.'], available: staff, authorize: scoped,
  async preview(actor, { contactId, patch,relationshipCustomerId,isBilling }, tx) {
    const query = (tx ?? db).select().from(customerContacts).where(and(eq(customerContacts.organizationId, actor.organizationId), eq(customerContacts.id, contactId)));
    const [row] = await (tx ? query.for('update') : query);
    if (!row) throw new StaffOperationError(404, 'Contact not found');
    updateCustomerContactSchema.parse(patch);
    const linkQuery = row.customerId ? (tx ?? db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId, actor.organizationId),
      eq(customerContactLinks.contactId, contactId), eq(customerContactLinks.customerId, row.customerId), ne(customerContactLinks.status, 'removed'))) : null;
    const links = linkQuery ? await (tx ? linkQuery.for('update') : linkQuery) : [];
    if (links.length > 1) throw new StaffOperationError(409, 'Reconcile duplicate company relationships before editing this profile.');
    if (row.customerId && !(await (tx??db).select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,actor.organizationId),eq(customers.id,row.customerId)))).length)throw new StaffOperationError(409,'The legacy company reference must be reconciled first.');
    const {isPrimary,...person}=patch;const hasPerson=Object.keys(person).length>0;
    const aq=(tx??db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,actor.organizationId),eq(customerContactLinks.contactId,contactId),eq(customerContactLinks.status,'active'))).orderBy(customerContactLinks.id);
    const active=await(tx?aq.for('update'):aq);const candidates=active.map(l=>l.customerId);if(hasPerson&&row.customerId&&!links.length)candidates.push(row.customerId);
    const company=relationshipCustomerId??(candidates.length===1?candidates[0]:null);
    const changes=isPrimary!==undefined||isBilling!==undefined;
    if(!changes&&!hasPerson)throw new StaffOperationError(400,'Provide at least one contact field to update.');
    if(isBilling&&!hasUsableInvoiceRecipientEmail(patch.email===undefined?row.email:patch.email))throw new StaffOperationError(400,'Add a valid email address before enabling Receives Invoices.');
    if(changes&&(!company||!candidates.includes(company)))throw new StaffOperationError(company?404:409,company?'Contact relationship not found.':'Select the customer relationship to update.');
    const pq=company&&isPrimary?(tx??db).select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId,actor.organizationId),eq(customerContactLinks.customerId,company),eq(customerContactLinks.status,'active'))).orderBy(customerContactLinks.id):null;
    const displaced=pq?await(tx?pq.for('update'):pq):[];
    return { summary: `Edit ${row.firstName} ${row.lastName}`, revision: revision([row,links,active,displaced]),
      details: { contactId,before:Object.fromEntries(Object.keys(person).map(k=>[k,row[k as keyof typeof person]])),patch:person,relationship:changes?{customerId:company,before:active.find(l=>l.customerId===company)??null,isBilling,isPrimary,clearedPrimaryIds:displaced.filter(l=>l.isPrimary&&l.contactId!==contactId).map(l=>l.id)}:null,legacyLink:hasPerson&&row.customerId?{customerId:row.customerId,action:links.length?'refresh_timestamp':'create_active_non_primary',linkId:links[0]?.id??null}:null } };
  },
  execute: (actor, { contactId, patch,relationshipCustomerId,isBilling }, tx) => canonicalCustomerContactOperations.updateContactInTransaction(tx, {
    organizationId: actor.organizationId, actorUserId: actor.userId, contactId, patch,customerId:relationshipCustomerId,isBilling }),
});

// Only staff-editable profile fields; commercial, relationship, sync, and ledger fields are not profile edits.
export const profileFields = updateCustomerSchema.pick({companyName:true,email:true,phone:true,website:true,notes:true,displayName:true,customerType:true,status:true,pricingTier:true,individualFirstName:true,individualLastName:true,sourceContactId:true,assignedTo:true,isActive:true,accountCreationSource:true,
  defaultDiscountPercent:true,defaultMarkupPercent:true,defaultMarginPercent:true,productVisibilityMode:true,isTaxExempt:true,alwaysRequireProof:true,blindShipping:true,taxRateOverride:true,taxExemptReason:true,
  taxExemptCertificateRef:true,taxId:true,billingAddress:true,shippingAddress:true}).extend({ taxRateOverride:z.number().min(0).max(0.30).nullable().optional(),companyName: text.min(1).optional(), email: text.email().nullable().optional(), phone: text.nullable().optional(),
  website: text.nullable().optional(), notes: text.nullable().optional(), billingStreet1: text.max(255).optional(), billingStreet2: text.max(255).optional(),
  billingCity: text.max(255).optional(), billingState: text.max(255).optional(), billingPostalCode: text.max(64).optional(), billingCountry: text.max(255).optional(),
  shippingStreet1: text.max(255).optional(), shippingStreet2: text.max(255).optional(), shippingCity: text.max(255).optional(), shippingState: text.max(255).optional(),
  shippingPostalCode: text.max(64).optional(), shippingCountry: text.max(255).optional() }).strict().refine(p => Object.keys(p).length > 0);

export async function authorizeProfileReferences(actor:{organizationId:string},patch:{sourceContactId?:string|null;assignedTo?:string|null;linkedAccountId?:string|null;mergedIntoCustomerId?:string|null;mergedByUserId?:string|null},tx?:StaffOperationTransaction){
  const runner=tx??db;
  if(patch.sourceContactId){const q=runner.select({id:customerContacts.id}).from(customerContacts).where(and(eq(customerContacts.id,patch.sourceContactId),eq(customerContacts.organizationId,actor.organizationId)));if(!(await(tx?q.for('share'):q)).length)throw new StaffOperationError(404,'Source contact unavailable in this organization.');}
  for(const userId of Array.from(new Set([patch.assignedTo,patch.linkedAccountId,patch.mergedByUserId].filter((s):s is string=>!!s)))){const q=runner.select({id:userOrganizations.userId}).from(userOrganizations).where(and(eq(userOrganizations.userId,userId),eq(userOrganizations.organizationId,actor.organizationId)));if(!(await(tx?q.for('share'):q)).length)throw new StaffOperationError(404,'Referenced user unavailable in this organization.');}
  if(patch.mergedIntoCustomerId){const q=runner.select({id:customers.id}).from(customers).where(and(eq(customers.id,patch.mergedIntoCustomerId),eq(customers.organizationId,actor.organizationId)));if(!(await(tx?q.for('share'):q)).length)throw new StaffOperationError(404,'Referenced customer unavailable in this organization.');}
}
export const customerProfile = defineStaffProtected({ id: 'customers.edit_profile', version: '2', description: 'Edit selected customer identity, address, assignment or notes fields.',
  transports: [{ method: 'PATCH', path: '/api/customers/:id' }],
  effects: ['Update customer profile and create its audit entry.'], input: target.extend({ patch: profileFields }).strict(), available: staff, authorize:(a,i,tx)=>authorizeProfileReferences(a,i.patch,tx),
  completedReceipt:'Customer profile updated.',
  authorizeReceipt:(a,i,tx)=>requireCustomer(a,i.customerId,tx),
  async preview(actor, { customerId, patch }, tx) {
    const query = (tx ?? db).select().from(customers).where(and(eq(customers.organizationId, actor.organizationId), eq(customers.id, customerId)));
    const [row] = await (tx ? query.for('update') : query);
    if (!row) throw new StaffOperationError(404, 'Customer not found');
    updateCustomerSchema.parse(patch);
    const before = Object.fromEntries(Object.keys(patch).map(key => [key, row[key as keyof typeof patch]]));
    return { summary: `Edit ${row.companyName}`, revision: revision(row), details: { customerId, before, patch } };
  },
  execute: (actor, { customerId, patch }, tx) => canonicalCustomerContactOperations.updateCustomerInTransaction(tx, {
    organizationId: actor.organizationId, actorUserId: actor.userId, customerId, patch }),
});

export const contactArchive = defineStaffProtected({ id: 'contacts.archive', version: '1', description: 'Archive a customer contact (the staff Delete Contact action).',
  transports: [{ method: 'DELETE', path: '/api/customer-contacts/:id' }],
  effects: ['Mark the contact archived and record the deletion audit entry.'], input: z.object({ contactId: id }).strict(), available: staff, authorize: scoped,
  async preview(actor, { contactId }, tx) {
    const query = (tx ?? db).select().from(customerContacts).where(and(eq(customerContacts.organizationId, actor.organizationId), eq(customerContacts.id, contactId)));
    const [row] = await (tx ? query.for('update') : query);
    if (!row) throw new StaffOperationError(404, 'Contact not found');
    return { summary: `Archive ${row.firstName} ${row.lastName}`, revision: revision(row), details: { contactId, status: row.status, nextStatus: 'archived' } };
  },
  async execute(actor, { contactId }, tx: StaffOperationTransaction) {
    const where = and(eq(customerContacts.organizationId, actor.organizationId), eq(customerContacts.id, contactId));
    const [contact] = await tx.select().from(customerContacts).where(where).for('update');
    if (!contact) throw new StaffOperationError(404, 'Contact not found');
    await tx.update(customerContacts).set({ status: 'archived', updatedAt: new Date() }).where(where);
    await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, userName: actor.email ?? 'Unknown', actionType: 'delete', entityType: 'contact',
      entityId: contactId, entityName: `${contact.firstName} ${contact.lastName}`, description: `Deleted contact ${contact.firstName} ${contact.lastName} (${contact.email || 'no email'})`,
      oldValues: contact, newValues: null, ipAddress: actor.ipAddress, userAgent: actor.userAgent });
    return { message: 'Customer contact deleted successfully' };
  } });
