import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { companySettings } from '@shared/schema';
import { companyInfoInvoiceBrandingSchema, normalizeCompanySettingsDto, toCompanySettingsDbPayload } from '@shared/companyInfoInvoiceBranding';
import { storage } from '../storage';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { settingsManager, settingsRevision } from './catalogSettings';

const text = (max: number) => z.string().trim().max(max).nullish();
const address = z.object({ line1: text(255), line2: text(255), city: text(100), state: text(100), postalCode: text(40), country: text(100) }).strict();
const branding = z.object({ companyDisplayName: text(255), legalCompanyName: text(255), phone: text(50), email: text(255),
  physicalAddress: address.optional(), remittanceAddress: address.extend({ enabled: z.boolean().optional() }).optional(), invoiceFooterNote: text(2000), checksPayableTo: text(255), upsShippingHandlingFeeCents: z.number().int().min(0).max(2147483647).optional() }).strict();
const id = z.string().min(1).max(128);
type Changes = z.infer<typeof branding> & { id?: string };

export function companyProjection(raw: unknown) {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const dto = normalizeCompanySettingsDto({ id: r.id, companyName: r.companyName,
    ...Object.fromEntries(Object.keys(branding.shape).map(key => [key, r[key]])) });
  const { companyDisplayName, legalCompanyName, phone, email, physicalAddress, remittanceAddress, invoiceFooterNote, checksPayableTo, upsShippingHandlingFeeCents } = dto;
  return { id: dto.id, companyDisplayName, legalCompanyName, phone, email, physicalAddress, remittanceAddress, invoiceFooterNote, checksPayableTo, upsShippingHandlingFeeCents,
    logoConfigured: Boolean(r.invoiceLogoAssetId || r.invoiceLogoUrl || r.logoUrl) };
}
async function load(a: StaffOperationActor, tx?: StaffOperationTransaction) {
  if (!tx) return storage.getCompanySettings(a.organizationId);
  // The human asset linker holds this same lock. Also serializes first-row creation.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${a.organizationId}), hashtext('company-logo'))`);
  return (await tx.select().from(companySettings).where(eq(companySettings.organizationId, a.organizationId)).limit(1))[0];
}
function nextValues(raw: unknown, changes: Changes) {
  const dto = companyProjection(raw);
  if (changes.id && dto.id !== changes.id) throw new StaffOperationError(404, 'Company settings not found');
  const next = companyInfoInvoiceBrandingSchema.parse({ ...dto, ...changes });
  const { logoUrl, invoiceLogoAssetId, invoiceLogoUrl, taxId, website, invoicePaymentInstructions, ...payload } = toCompanySettingsDbPayload({ ...next, upsShippingHandlingFeeCents: changes.upsShippingHandlingFeeCents });
  if (!dto.id) return payload;
  // Leave unedited legacy JSON/fields untouched, including data outside the public projection.
  const keys = new Set(Object.keys(changes));
  if (keys.has('companyDisplayName') || keys.has('legalCompanyName')) keys.add('companyName');
  if (keys.has('physicalAddress')) keys.add('address');
  return Object.fromEntries(Object.entries(payload).filter(([key]) => keys.has(key))) as Partial<typeof payload>;
}
const policy = { available: settingsManager, authorize: () => {} };
const path = '/api/company-settings';
// Only the native form adapter consumes this private view. Neither JSON nor the
// generic operation gateway can enumerate it, and both views use one DB snapshot.
const staffView = new WeakMap<object, unknown>();
export function takeCompanyStaffView(result: object) {
  const row = staffView.get(result);
  staffView.delete(result);
  return row;
}
const common = { ...policy, version: '1', effects: ['Save company identity and invoice branding; do not change logo or private billing fields'],
  preview: async (a: StaffOperationActor, i: Changes, tx?: StaffOperationTransaction) => {
    const current = await load(a, tx);
    const before = companyProjection(current);
    const after = companyProjection({ ...current, ...nextValues(current, i) });
    return { summary: 'Save company and invoice branding settings', revision: settingsRevision(before), details: { before, after } };
  },
  execute: async (a: StaffOperationActor, i: Changes, tx: StaffOperationTransaction) => {
    const current = await load(a, tx);
    const values = nextValues(current, i);
    if (current && !Object.keys(values).length) return companyProjection(current);
    const [row] = current ? await tx.update(companySettings).set(values).where(and(eq(companySettings.id, current.id), eq(companySettings.organizationId, a.organizationId))).returning()
      : await tx.insert(companySettings).values({ ...values, companyName: values.companyName ?? 'Company', organizationId: a.organizationId }).returning();
    return companyProjection(row);
  },
};
export const companyOperations = {
  get: defineStaffRead({ ...policy, id: 'company.branding', description: 'Inspect company identity and public invoice branding. Private billing fields and logo locations are not exposed.', transports: [{ method: 'GET', path }], input: z.object({}).strict(), read: async a => {
    const row = await load(a);
    const projected = companyProjection(row);
    staffView.set(projected, row);
    return projected;
  } }),
  save: defineStaffProtected({ ...common, id: 'company.save_branding', description: 'Create or update company branding fields.', transports: [{ method: 'POST', path }], input: branding }),
  update: defineStaffProtected({ ...common, id: 'company.update_branding', description: 'Update branding for a specific company settings record.', transports: [{ method: 'PATCH', path: path + '/:id' }], input: branding.extend({ id }) }),
  removeLogo: defineStaffProtected({ ...policy, id: 'company.remove_invoice_logo', version: '1', description: 'Clear the active invoice logo reference. Select or upload a replacement in the human company settings form.',
    transports: [{ method: 'DELETE', path: path + '/invoice-logo' }], input: z.object({}).strict(), effects: ['Clear the invoice logo reference without deleting the stored asset'],
    preview: async (a, _i, tx) => { const row = await load(a, tx); return { summary: 'Clear the invoice logo', details: { hadLogo: companyProjection(row).logoConfigured }, revision: settingsRevision([row?.id, row?.invoiceLogoAssetId, row?.invoiceLogoUrl, row?.logoUrl]) }; },
    execute: async (a, _i, tx) => { const row = await load(a, tx); if (row) await tx.update(companySettings).set({ invoiceLogoAssetId: null, invoiceLogoUrl: null, logoUrl: null }).where(and(eq(companySettings.id, row.id), eq(companySettings.organizationId, a.organizationId))).returning({ id: companySettings.id }); return { logoConfigured: false }; } }),
};
