import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { customerContacts, customers, products } from '@shared/schema';
import { db } from '../db';
import { storage } from '../storage';
import { inspectProductPricing } from '../services/pricing/PricingService';
import { defineStaffRead, StaffOperationError } from './index';
import { customLineTitle } from '@shared/lineItemTitle';
import { fingerprint } from './readEvidence';

const staff = (actor: { organizationRole: string | null }) => ['owner', 'admin', 'manager', 'employee'].includes(actor.organizationRole ?? '');
const id = z.string().min(1);
const configInput = z.object({ customerId: id.optional(), productId: id.optional() }).strict().refine(q => !!(q.customerId || q.productId));
async function configurationView(organizationId:string, input:z.output<typeof configInput>) {
    const [customer] = input.customerId ? await db.select({ id: customers.id, companyName: customers.companyName }).from(customers).where(and(eq(customers.organizationId, organizationId), eq(customers.id, input.customerId))).limit(1) : [];
    const [product] = input.productId ? await db.select({ id: products.id, name: products.name, measurementMode: products.measurementMode }).from(products).where(and(eq(products.organizationId, organizationId), eq(products.id, input.productId), eq(products.isActive, true))).limit(1) : [];
    if ((input.customerId && !customer) || (input.productId && !product)) throw new StaffOperationError(404, 'The customer or active product was not found in this organization.');
    const contacts = customer ? await db.select({ id: customerContacts.id, firstName: customerContacts.firstName, lastName: customerContacts.lastName }).from(customerContacts).where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.customerId, customer.id))).orderBy(customerContacts.id) : [];
    return { customer: customer ?? null, contacts, product: product ? { ...product, pricing: await inspectProductPricing({ organizationId, productId: product.id }) } : null };
}
export const quoteConfiguration = defineStaffRead({ id: 'quotes.inspect_configuration', description: 'Read quote customer contact choices and active product pricing configuration.',
  input: configInput, transports: [{ method: 'GET', path: '/api/quotes/configuration' }], available: staff, authorize: () => {},
  read: (actor,input) => configurationView(actor.organizationId,input),
  evidence:{version:1,capture(data){const {customer,contacts,product}=data as Awaited<ReturnType<typeof configurationView>>;
    return {view:(customer?1:0)+(product?2:0),rows:[...(customer?[{ref:customer.id,fingerprint:fingerprint({customer,contacts})}]:[]),...(product?[{ref:product.id,fingerprint:fingerprint(product)}]:[])]};
  },async reauthorize(actor,{view,rows}){
    if(view<1 || view>3 || rows.length!==(view===3?2:1))return false;
    const customerId=view&1?rows[0].ref:undefined,productId=view&2?rows[rows.length-1].ref:undefined;
    const {customer,contacts,product}=await configurationView(actor.organizationId,{customerId,productId});
    return (!customerId || fingerprint({customer,contacts})===rows[0].fingerprint) && (!productId || fingerprint(product)===rows[rows.length-1].fingerprint);
  }},
});

async function editorView(organizationId:string, quoteId:string) {
    const quote = await storage.getQuoteById(organizationId, quoteId);
    if (!quote) throw new StaffOperationError(404, 'Quote not found in this organization.');
    return { id: quote.id, displayNumber: quote.displayNumber ?? String(quote.quoteNumber), revision: quote.revision, status: quote.status,
      customerId: quote.customerId, customerName: quote.customerName, contactId: quote.contactId, label: quote.label,
      requestedDueDate: quote.requestedDueDate, validUntil: quote.validUntil, customerNotes: quote.customerNotes,
      shippingMethod: quote.shippingMethod, shippingCents: quote.shippingCents, shippingInstructions: quote.shippingInstructions,
      discountAmount: quote.discountAmount, taxRate: quote.taxRate, subtotal: quote.subtotal, taxAmount: quote.taxAmount, totalPrice: quote.totalPrice,
      lines: quote.lineItems.map(line => ({ id: line.id, productId: line.productId, productName: line.productName, heading: customLineTitle(line.specsJson) || line.productName, variantId: line.variantId,
        width: line.width, height: line.height, quantity: line.quantity, optionSelectionsJson: line.optionSelectionsJson, description: line.description,
        productionNotes: line.productionNotes, linePrice: line.linePrice, overridePriceCents: line.overridePriceCents, overrideReason: line.overrideReason,
        status: line.status, displayOrder: line.displayOrder, requiresDesign: line.requiresDesign, requiresPrepress: line.requiresPrepress,
        requiresProofApproval: line.requiresProofApproval, isTaxableSnapshot: line.isTaxableSnapshot })), sourceLink: `/quotes/${quote.id}` };
}
export const quoteEditorState = defineStaffRead({ id: 'quotes.inspect_editor', description: 'Read quote revision, editable header, line IDs, current headings, descriptions, prices and product selections for editing.',
  recordLink: raw => {const data=raw as Awaited<ReturnType<typeof editorView>>;return {label:`Open Quote ${data.displayNumber}`,href:data.sourceLink,entityId:data.id,entityType:'quote' as const};},
  input: z.object({ quoteId: id }).strict(), transports: [{ method: 'GET', path: '/api/quotes/:id/editor' }], available: staff, authorize: () => {},
  evidence: { version:1, capture(data) {return {view:0, rows:[{ref:id.parse((data as {id:unknown}).id),fingerprint:fingerprint(data)}]};},
    async reauthorize(actor, proof) {return proof.view===0 && proof.rows.length===1 && fingerprint(await editorView(actor.organizationId,proof.rows[0].ref))===proof.rows[0].fingerprint;} },
  read: (actor, {quoteId}) => editorView(actor.organizationId,quoteId),
});
