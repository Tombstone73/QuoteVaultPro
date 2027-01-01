import { eq } from 'drizzle-orm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { organizations } from '@shared/schema';
import { ORDER_IDENTIFIER_POLICIES } from '@shared/orderIntakePolicy';
import { BILLING_INVOICE_TRIGGER_POLICIES } from '@shared/billingInvoicePolicy';
import { INVOICE_DUE_DATE_ON_CUSTOMER_SEND } from '@shared/invoiceSendAutomation';
import { defaultShipmentCarrierInputSchema, defaultShipmentCarrierSchema, normalizeShippingCarrier } from '@shared/shippingCarrier';
import { inboundEmailIntakeSettingsPatchSchema } from '@shared/inboundEmailIntakeSettings';
import { db } from '../db';
import { getPickupRetentionDaysFromSettings } from '../services/fulfillment/repository';
import { afterOperationalCommit, recordOperationalDependency } from '../services/operationalDependencyEvents';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';
import { tenantAdmin } from './memberships';

export const organizationTimezoneSchema = z.string().trim().max(100).regex(/^(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+)$/).refine(zone => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; }
  catch { return false; }
}, 'Select a valid IANA time zone.');
const b = z.boolean();
const group = <T extends z.ZodRawShape>(shape:T) => z.object(shape).partial().strict();
const fields = group({
  timezone:organizationTimezoneSchema,
  defaultShipmentCarrier:defaultShipmentCarrierInputSchema,
  prepressDefaultEnabled:b, basic:group({attachQuotePdfByDefault:b, attachOrderPdfByDefault:b}),
  quotes:group({requireApproval:b, savedQuotesVisibleInPortalByDefault:b}),
  orders:group({requireDueDateForProduction:b, requireBillingAddressForProduction:b, requireShippingAddressForProduction:b, allowCompletedOrderEdits:b,
    requireAllLineItemsDoneToComplete:b, requireLineItemsDoneToComplete:b, identifierPolicy:z.enum(ORDER_IDENTIFIER_POLICIES), saveRoutingMode:z.enum(['save_only','route_eligible','ask_each_time'])}),
  fileUploadNaming:group({fileUploadJobPrefixMode:z.enum(['none','numeric_only','full_job_number']),prepressFileLabelMode:z.enum(['optional','required'])}),
  production:group({materialsOverrideMode:z.enum(['prepress_only','prepress_and_production']),documentNumberDisplayMode:z.enum(['full','number_only'])}),
  proofing:group({proofApprovalLockEnabled:b,policy:z.enum(['automatic','manual_requested_only'])}),
  fulfillment:group({prefillPackageOne:z.boolean(),autoConfirmLabelPurchases:z.boolean(),pickupRetentionDaysAfterPickedUp:z.number().finite(),verificationPolicy:z.enum(['strict_separate_verification','packing_completes_fulfillment'])}),
  sidebar:group({showOperationalBadges:b}), billingInvoiceTriggerPolicy:z.enum(BILLING_INVOICE_TRIGGER_POLICIES),
  invoiceSendAutomation:group({approveForAccountingAfterSuccessfulSend:b,dueDateOnFirstSuccessfulCustomerSend:z.enum(INVOICE_DUE_DATE_ON_CUSTOMER_SEND)}),
  quickBooks:group({syncPolicy:z.enum(['queue_only','immediate']),autoQueueApprovedInvoices:b}), inboundEmail:inboundEmailIntakeSettingsPatchSchema,
  inventoryPolicy:group({enabled:b,reservationsEnabled:b,mode:z.enum(['off','advisory','enforced']),enforcementMode:z.enum(['off','warn_only','block_on_shortage']),
    autoReserveOnApplyPbV2:b,autoReserveOnOrderConfirm:b,allowNegative:b}),
});
type Doc = Record<string, unknown>;
const object = (v:unknown):Doc => v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {};
// Project individual valid leaves, not a whole nested object: legacy extensions can contain private values.
function project(doc:Doc, schema:z.AnyZodObject):Doc {
  const result:Doc = {};
  for (const [k,s] of Object.entries(schema.shape) as [string,z.ZodTypeAny][]) {
    if (!Object.hasOwn(doc,k)) continue;
    const type = s instanceof z.ZodOptional ? s.unwrap() : s;
    if (type instanceof z.ZodObject) result[k] = project(object(doc[k]),type);
    else { const v = type.safeParse(doc[k]); if (v.success) result[k] = v.data; }
  }
  return result;
}
const readable = fields.extend({defaultShipmentCarrier:defaultShipmentCarrierSchema.optional(),enableFilePrefixTools:b.optional()});
const forms = settingsCapture<Doc>();
function nativeForm(body:unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StaffOperationError(400,'Expected a preference form.');
  return body as Doc;
}
export function captureOrgPreferences(a:StaffOperationActor, body:unknown) { return forms.capture(a,nativeForm(body)); }
// Ordinary HTTP forms never await review: keep them within this request rather than imposing retained-capture limits.
const immediate=new AsyncLocalStorage<{actor:StaffOperationActor;handle:string;form:Doc}>();
export function withNativePreferenceForm<T>(actor:StaffOperationActor,body:unknown,save:(input:{handle:string})=>Promise<T>) {
  const handle=randomUUID(); return immediate.run({actor,handle,form:nativeForm(body)},()=>save({handle}));
}
const nativeResults = new WeakMap<object,Doc>();
export function nativePreferenceResult(r:object) { const dto=nativeResults.get(r); nativeResults.delete(r); return dto; }
const path='/api/organization/preferences';
const policy={available:tenantAdmin,authorize:()=>{}};
const choices=()=>({nativeFormFields:['emailTemplates.replyToEmail','emailTemplates.quoteEmailSubject','emailTemplates.quoteEmailBody','emailTemplates.invoiceEmailSubject','emailTemplates.invoiceEmailBody','proofing.defaultProofDisclaimerText'],
  privateInput:'Use the native preferences form to capture private text or legacy fields. Only pass its handle.',separateSetting:'enableFilePrefixTools is changed through its dedicated PATCH.'});
async function load(a:StaffOperationActor,tx?:StaffOperationTransaction) {
  const q=(tx??db).select({settings:organizations.settings,prepressDefaultEnabled:organizations.prepressDefaultEnabled,updatedAt:organizations.updatedAt})
    .from(organizations).where(eq(organizations.id,a.organizationId)).limit(1);
  const [r]=await(tx?q.for('update'):q); if (!r) throw new StaffOperationError(404,'Organization not found'); return r;
}
type Row=Awaited<ReturnType<typeof load>>;
const updateInput = capturedSettingsInput.partial().extend({changes:fields.refine(v=>Object.keys(v).length>0).optional()})
  .refine(v=>Boolean(v.handle)!==Boolean(v.changes),'Submit named changes or a captured form, not both.');
type Input=z.output<typeof updateInput>;
function prepare(a:StaffOperationActor,i:Input,row:Row) {
  const settings=object(row.settings),current=object(settings.preferences);
  // Typed field edits construct the same full form as the UI. Captured forms use the original PUT replacement semantics verbatim.
  let form:Doc;
  if (i.handle) {
    const submitted=immediate.getStore();
    form=submitted && submitted.actor===a && submitted.handle===i.handle ? submitted.form : forms.resolve(a,i.handle);
  }
  else {
    form={...current};
    const {defaultShipmentCarrier,...changes}=i.changes!;
    for (const [k,v] of Object.entries(changes)) form[k]=v && typeof v==='object' ? {...object(current[k]),...v} : v;
    if (defaultShipmentCarrier!==undefined) form.defaultShipmentCarrier=normalizeShippingCarrier(defaultShipmentCarrier);
  }
  const {emailTemplates, prepressDefaultEnabled, enableFilePrefixTools:_ignored, ...ordinary}=form;
  const preferences=Object.keys(ordinary).length ? {...ordinary,...(Object.hasOwn(current,'enableFilePrefixTools') && {enableFilePrefixTools:current.enableFilePrefixTools})} : current;
  // A full form from another settings page may predate the shipping change.
  if (i.handle) {
    // A stale full settings form must never undo a dedicated time zone edit.
    if (Object.hasOwn(current,'timezone')) preferences.timezone=current.timezone;
    else delete preferences.timezone;
    if (Object.hasOwn(current,'defaultShipmentCarrier')) preferences.defaultShipmentCarrier=current.defaultShipmentCarrier;
    else delete preferences.defaultShipmentCarrier;
  }
  const next={...settings,preferences,...(emailTemplates ? {emailTemplates} : {}),
    ...(i.changes?.timezone ? {timezone:i.changes.timezone} : {})};
  const prepress=typeof prepressDefaultEnabled==='boolean'?prepressDefaultEnabled:row.prepressDefaultEnabled;
  return {next,prepress,dto:{success:true,preferences,emailTemplates,prepressDefaultEnabled:prepress}};
}
export function organizationPreferenceOperations(nativeDto:(row:Pick<Row,'settings'|'prepressDefaultEnabled'>,organizationId:string)=>Doc) {
  const view=(r:Pick<Row,'settings'|'prepressDefaultEnabled'>,a:StaffOperationActor)=>project(nativeDto(r,a.organizationId),readable);
  return {
    read:defineStaffRead({...policy,id:'organization.preferences.read',description:'Read organization preference defaults and policies.',input:z.object({}).strict(),choices,
      transports:[{method:'GET',path}], pureReadFields:{}, read:async a=>nativeDto(await load(a),a.organizationId), projectForDispatch:(_a,data)=>project(object(data),readable)}),
    update:defineStaffProtected({...policy,id:'organization.preferences.update',version:'1',description:'Edit named organization preference fields, or apply an exact privately captured full form.',
      effects:['Save organization preferences; refresh the fulfillment queue if pickup retention changed'],choices,authorizeReceipt:settingsReceiptOwner,
      input:updateInput, transports:[{method:'PUT',path}],
      async preview(a,i,tx){const row=await load(a,tx), {next,prepress}=prepare(a,i,row);return {summary:'Save organization preferences',
        revision:privateRevision([row, 'handle' in i ? i.handle : null]),details:{before:view(row,a),after:view({settings:next,prepressDefaultEnabled:prepress},a),
          ...( 'handle' in i && {privateForm:'Apply the exact captured native form, including supplied private values'}),ownerId:a.userId,organizationId:a.organizationId}};},
      async execute(a,i,tx){const row=await load(a,tx),{next,prepress,dto}=prepare(a,i,row);
        await tx.update(organizations).set({settings:next,prepressDefaultEnabled:prepress,updatedAt:new Date()}).where(eq(organizations.id,a.organizationId));
        if(getPickupRetentionDaysFromSettings(row.settings)!==getPickupRetentionDaysFromSettings(next)) recordOperationalDependency({organizationId:a.organizationId,dependencies:['fulfillment.queue'],origin:'staff'});
        const handle=i.handle; if (handle && handle!==immediate.getStore()?.handle) afterOperationalCommit(async()=>forms.discard(handle));
        const result={success:true,preferences:view({settings:next,prepressDefaultEnabled:prepress},a)};nativeResults.set(result,dto);return result;
      }})
  };
}
