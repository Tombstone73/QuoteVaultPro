import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { invoices } from '@shared/schema';
import { db } from '../db';
import { invoiceBulkGrantsForActor } from '../lib/invoiceBulkActionAuthority';
import { prepareFullBalanceStripePayment } from '../services/billing/groupedStripePaymentOperations';
import { prepareStripeRuntimeConfig } from '../services/stripeRuntimeConfig.service';
import { defineStaffRead, StaffOperationError } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';

const browser = new WeakMap<object, Awaited<ReturnType<typeof prepareStripeRuntimeConfig>>['finish']>();
async function inspectConfiguration(org: string) {
  const {local, finish} = await prepareStripeRuntimeConfig(org);
  browser.set(local, finish);
  return local;
}

// Only the authenticated runtime-config HTTP transports consume the provider lookup.
export async function browserCheckoutConfiguration(local: unknown) {
  const finish = browser.get(local as object);
  browser.delete(local as object);
  if (!finish) throw new Error('Missing authorized checkout configuration');
  const result = await finish();
  if (!result.ok) throw Object.assign(new StaffOperationError(409, result.error), {code: result.code});
  return result.data;
}

export async function findCheckoutInvoice(org: string, invoiceId: string) {
  const [row] = await db.select({id: invoices.id}).from(invoices)
    .where(and(eq(invoices.organizationId, org), eq(invoices.id, invoiceId))).limit(1);
  return row;
}

const id = z.string().trim().min(1);
const description = 'Inspect local Stripe checkout configuration for the authorized invoice selection. Does not verify the provider account or create a checkout.';
export const invoiceCheckoutConfiguration = defineStaffRead({
  id: 'payments.stripe.runtime_config', description,
  transports: [{method: 'GET', path: '/api/invoices/:id/payments/stripe/runtime-config'}],
  input: z.object({invoiceId: id}).strict(),
  available: async a => ['owner','admin'].includes(a.organizationRole ?? '') && await hasCurrentStaffMembership(a),
  authorize: async (a,i) => { if (!await findCheckoutInvoice(a.organizationId,i.invoiceId)) throw new StaffOperationError(404,'Invoice not found'); },
  read: a => inspectConfiguration(a.organizationId),
});
export const groupedCheckoutConfiguration = defineStaffRead({
  id: 'payments.grouped_stripe.configuration', description,
  transports: [{method: 'POST', path: '/api/invoices/customer-payment/stripe/runtime-config'}],
  input: z.object({invoiceIds: z.array(id).min(1).max(50)}).strict(),
  available: async a => await hasCurrentStaffMembership(a) && (await invoiceBulkGrantsForActor(a.organizationId,a.userId,a.organizationRole)).payment,
  authorize: async (a,i) => { await prepareFullBalanceStripePayment(a.organizationId,i.invoiceIds); },
  read: a => inspectConfiguration(a.organizationId),
});
