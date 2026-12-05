import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { customerContacts, customers, products } from '@shared/schema';
import { db } from '../db';
import { storage } from '../storage';
import { inspectProductPricing } from '../services/pricing/PricingService';
import { defineStaffRead, StaffOperationError } from './index';

const staff = (actor: { organizationRole: string | null }) => ['owner', 'admin', 'manager', 'employee'].includes(actor.organizationRole ?? '');
const id = z.string().min(1);
export const quoteConfiguration = defineStaffRead({ id: 'quotes.inspect_configuration', description: 'Read quote customer contact choices and active product pricing configuration.',
  input: z.object({ customerId: id.optional(), productId: id.optional() }).strict().refine(q => !!(q.customerId || q.productId)),
  transports: [{ method: 'GET', path: '/api/quotes/configuration' }], available: staff, authorize: () => {},
  async read({ organizationId }, input) {
    const [customer] = input.customerId ? await db.select({ id: customers.id, companyName: customers.companyName }).from(customers).where(and(eq(customers.organizationId, organizationId), eq(customers.id, input.customerId))).limit(1) : [];
    const [product] = input.productId ? await db.select({ id: products.id, name: products.name, measurementMode: products.measurementMode }).from(products).where(and(eq(products.organizationId, organizationId), eq(products.id, input.productId), eq(products.isActive, true))).limit(1) : [];
    if ((input.customerId && !customer) || (input.productId && !product)) throw new StaffOperationError(404, 'The customer or active product was not found in this organization.');
    const contacts = customer ? await db.select({ id: customerContacts.id, firstName: customerContacts.firstName, lastName: customerContacts.lastName }).from(customerContacts).where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.customerId, customer.id))) : [];
    return { customer: customer ?? null, contacts, product: product ? { ...product, pricing: await inspectProductPricing({ organizationId, productId: product.id }) } : null };
  },
});

export const quoteEditorState = defineStaffRead({ id: 'quotes.inspect_editor', description: 'Read quote revision, editable header, line IDs, prices and product selections.',
  input: z.object({ quoteId: id }).strict(), transports: [{ method: 'GET', path: '/api/quotes/:id/editor' }], available: staff, authorize: () => {},
  async read({ organizationId }, { quoteId }) {
    const quote = await storage.getQuoteById(organizationId, quoteId);
    if (!quote) throw new StaffOperationError(404, 'Quote not found in this organization.');
    return { id: quote.id, displayNumber: quote.displayNumber ?? String(quote.quoteNumber), revision: quote.revision, status: quote.status,
      customerId: quote.customerId, customerName: quote.customerName, contactId: quote.contactId, label: quote.label,
      requestedDueDate: quote.requestedDueDate, validUntil: quote.validUntil, customerNotes: quote.customerNotes,
      shippingMethod: quote.shippingMethod, shippingCents: quote.shippingCents, shippingInstructions: quote.shippingInstructions,
      discountAmount: quote.discountAmount, taxRate: quote.taxRate, subtotal: quote.subtotal, taxAmount: quote.taxAmount, totalPrice: quote.totalPrice,
      lines: quote.lineItems.map(line => ({ id: line.id, productId: line.productId, productName: line.productName, variantId: line.variantId,
        width: line.width, height: line.height, quantity: line.quantity, optionSelectionsJson: line.optionSelectionsJson, description: line.description,
        productionNotes: line.productionNotes, linePrice: line.linePrice, overridePriceCents: line.overridePriceCents, overrideReason: line.overrideReason,
        status: line.status, displayOrder: line.displayOrder, requiresDesign: line.requiresDesign, requiresPrepress: line.requiresPrepress,
        requiresProofApproval: line.requiresProofApproval, isTaxableSnapshot: line.isTaxableSnapshot })), sourceLink: `/quotes/${quote.id}` };
  },
});
