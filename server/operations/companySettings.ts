import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assets, companySettings, fileRecords } from '@shared/schema';
import { db } from '../db';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';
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
const fullForm = companyInfoInvoiceBrandingSchema.partial().strict();
const forms = settingsCapture<{ id?: string; fields:z.output<typeof fullForm> }>();
export function captureCompanyForm(a:StaffOperationActor,id:string|undefined,raw:unknown) {
  const {invoiceLogoUrl, invoiceLogoAssetId, ...fields} = fullForm.parse(raw);
  return forms.capture(a,{id,fields});
}
const logos = settingsCapture<{ assetId:string; fileRecordId:string; checksum:string|null; logoUrl:string }>();
export const captureLogo = logos.capture;
async function selectedLogo(a:StaffOperationActor, handle:string, tx?:StaffOperationTransaction, consume=false) {
  const source=logos.resolve(a,handle,consume);
  const query=(tx??db).select({fileRecordId:assets.fileRecordId,checksum:assets.sha256}).from(assets)
    .innerJoin(fileRecords,eq(fileRecords.id,assets.fileRecordId)).where(and(eq(assets.id,source.assetId),eq(assets.organizationId,a.organizationId),
      eq(fileRecords.organizationId,a.organizationId),eq(fileRecords.createdByUserId,a.userId))).limit(1);
  const [r]=await (tx?query.for('share'):query);
  if (!r || r.fileRecordId!==source.fileRecordId || r.checksum!==source.checksum) throw new StaffOperationError(404,'Selected invoice logo unavailable');
  return source;
}
const path = '/api/company-settings';
// Only the native form adapter consumes this private view. Neither JSON nor the
// generic operation gateway can enumerate it, and both views use one DB snapshot.
const staffView = new WeakMap<object, unknown>();
export function takeCompanyStaffView(result: object) {
  const row = staffView.get(result);
  staffView.delete(result);
  return row;
}
type EditableCompanyFields = z.output<typeof branding> & Pick<z.output<typeof fullForm>,'taxId'|'website'|'invoicePaymentInstructions'>;
async function saveCompanyFields(a:StaffOperationActor,tx:StaffOperationTransaction,fields:EditableCompanyFields,id?:string) {
  const current=await load(a,tx);
  const {taxId,website,invoicePaymentInstructions,...publicFields}=fields;
  const values={...nextValues(current,{...publicFields,id}),...Object.fromEntries(Object.entries({taxId,website,invoicePaymentInstructions}).filter(([,v])=>v!==undefined))};
  let row=current;
  if (!current) {
    [row]=await tx.insert(companySettings).values({...values,organizationId:a.organizationId,companyName:values.companyName??'Company'}).returning();
  } else if (Object.keys(values).length) {
    [row]=await tx.update(companySettings).set(values).where(and(eq(companySettings.organizationId,a.organizationId),eq(companySettings.id,current.id))).returning();
  }
  const result=companyProjection(row);
  staffView.set(result,row);
  return result;
}
const common = { ...policy, version: '1', effects: ['Save company identity and invoice branding; do not change logo or private billing fields'],
  preview: async (a: StaffOperationActor, i: Changes, tx?: StaffOperationTransaction) => {
    const current = await load(a, tx);
    const before = companyProjection(current);
    const after = companyProjection({ ...current, ...nextValues(current, i) });
    return { summary: 'Save company and invoice branding settings', revision: settingsRevision(before), details: { before, after } };
  },
  execute: (a: StaffOperationActor, {id,...fields}: Changes, tx: StaffOperationTransaction) => saveCompanyFields(a,tx,fields,id),
};
export const companyOperations = {
  form:defineStaffProtected({ ...policy,id:'company.apply_branding_form',version:'1',input:capturedSettingsInput,authorizeReceipt:settingsReceiptOwner,
    description:'Apply the authenticated company form, including private billing fields, by its captured handle.',effects:['Save the exact captured company fields without changing logo selection'],transports:[{method:'POST',path},{method:'PATCH',path:path+'/:id'}],
    async preview(a,i,tx){const f=forms.resolve(a,i.handle), current=await load(a,tx); nextValues(current,{...f.fields,id:f.id}); return { summary:'Save captured company settings', revision:privateRevision([i.handle,current??null]),details:{targetId:current?.id??null,fields:Object.keys(f.fields).sort(),ownerId:a.userId,organizationId:a.organizationId} };},
    execute(a,i,tx){const f=forms.resolve(a,i.handle,true);return saveCompanyFields(a,tx,f.fields,f.id);} }),
  replaceLogo:defineStaffProtected({ ...policy,id:'company.replace_invoice_logo',version:'1',input:capturedSettingsInput,authorizeReceipt:settingsReceiptOwner,
    description:'Use a logo already uploaded and validated in the native company form. Supply the capture handle only.',effects:['Replace the invoice logo reference; retain prior stored artwork'],transports:[{method:'POST',path:path+'/invoice-logo'}],
    async preview(a,i,tx){const source=await selectedLogo(a,i.handle,tx),row=await load(a,tx);return {summary:'Replace the invoice logo with the captured image',revision:privateRevision([i.handle,row?.id,row?.invoiceLogoAssetId,row?.invoiceLogoUrl,row?.logoUrl]),details:{targetId:row?.id??null,selectedAssetId:source.assetId,ownerId:a.userId,organizationId:a.organizationId}};},
    async execute(a,i,tx){const source=await selectedLogo(a,i.handle,tx,true),row=await load(a,tx);
      const values={invoiceLogoAssetId:source.assetId,invoiceLogoUrl:source.logoUrl,logoUrl:source.logoUrl};
      const [saved]=row?await tx.update(companySettings).set(values).where(and(eq(companySettings.organizationId,a.organizationId),eq(companySettings.id,row.id))).returning():await tx.insert(companySettings).values({...values,organizationId:a.organizationId,companyName:'Company'}).returning();
      const result={logoConfigured:true,assetId:source.assetId}; staffView.set(result,saved);return result;
    } }),
  get: defineStaffRead({ ...policy, id: 'company.branding', mcpRead: true, description: 'Inspect company identity and public invoice branding. Private billing fields and logo locations are not exposed.', transports: [{ method: 'GET', path }], input: z.object({}).strict(), read: async a => {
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
