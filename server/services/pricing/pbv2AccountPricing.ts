import { and, eq } from 'drizzle-orm';
import { customers } from '@shared/schema';
import { db } from '../../db';
import { applyCustomerModifiers } from '../../pricingService';

type AccountPricingSettings = Pick<typeof customers.$inferSelect,
  'pricingTier' | 'defaultDiscountPercent' | 'defaultMarkupPercent' | 'defaultMarginPercent'>;

export function unsupportedPbv2AccountPricingFields(customer: AccountPricingSettings): string[] {
  const fields: string[] = [];
  if (customer.pricingTier && customer.pricingTier !== 'default') fields.push('pricingTier');
  // Published PBV2 does not establish the job cost needed for target margin.
  if (Number(customer.defaultMarginPercent ?? 0) !== 0) fields.push('defaultMarginPercent');
  const discount = Number(customer.defaultDiscountPercent ?? 0);
  if (!Number.isFinite(discount) || discount < 0 || discount >= 100) fields.push('defaultDiscountPercent');
  const markup = Number(customer.defaultMarkupPercent ?? 0);
  if (!Number.isFinite(markup) || markup < 0 || markup > 500) fields.push('defaultMarkupPercent');
  return fields;
}

export function resolvePbv2AccountAdjustment(
  customer: AccountPricingSettings | undefined,
  publishedTotalCents: number,
  minimumChargeCents: number,
) {
  if (!customer || unsupportedPbv2AccountPricingFields(customer).length) return undefined;
  const result = applyCustomerModifiers({
    basePrice: publishedTotalCents / 100,
    // Preserve configurations whose options legitimately reduce the PBV2 total
    // below the base minimum. The adjustment must not raise that floor.
    minCharge: Math.min(publishedTotalCents, minimumChargeCents) / 100,
    customer,
  });
  if (result.effectiveRule === 'none') return undefined;
  return {
    rule: result.effectiveRule,
    percent: result.appliedValue,
    publishedTotalCents,
    sellingTotalCents: Math.round(result.finalPrice * 100),
  };
}

export async function loadPbv2AccountPricingSettings(
  organizationId: string,
  customerId: string | null | undefined,
  runner: Pick<typeof db, 'select'> = db,
) {
  if (!customerId) return undefined;
  const [customer] = await runner.select({
    pricingTier: customers.pricingTier,
    defaultDiscountPercent: customers.defaultDiscountPercent,
    defaultMarkupPercent: customers.defaultMarkupPercent,
    defaultMarginPercent: customers.defaultMarginPercent,
  }).from(customers).where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId))).limit(1);
  return customer;
}
