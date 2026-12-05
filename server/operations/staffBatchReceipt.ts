// Keep raw writer responses out of persisted GO cards. Positions refer to the
// ordered, de-duplicated rows of the immutable review, never storage/provider IDs.
const summaries=new WeakMap<object,string>();
const partial = new WeakSet<object>();
export function copyOutcomeReceipt<T extends object>(handle:T,created:boolean,failed:boolean){
  if(failed)partial.add(handle);
  summaries.set(handle,created?(failed?'Organization created and owner invitation issued. Configuration copy failed; inspect the failed job.':'Organization created and owner invitation issued.'):
    failed?'Configuration copy failed. The failed job and destination setup state were recorded.':'Configuration copy completed.');return handle;
}
export function isPartialBatch(value:unknown) {return typeof value==='object' && value!==null && partial.has(value);}
export function intakeBatchReceipt<T extends {data:{scheduled:unknown[];failed:{lineItemId:string}[];skippedNonProductionCount:number}}>(result:T,selected:string[]) {
  const {scheduled,failed,skippedNonProductionCount}=result.data;
  if(failed.length && !scheduled.length) throw new Error('No selected production lines could be scheduled.');
  if(failed.length) partial.add(result);
  const failedIds=new Set(failed.map(f=>f.lineItemId));
  const positions=selected.flatMap((id,index)=>failedIds.has(id)?[index+1]:[]);
  summaries.set(result,`Scheduled ${scheduled.length} of ${selected.length} reviewed lines; skipped ${skippedNonProductionCount}.`+(positions.length?` Failed rows: ${positions.join(', ')}.`:''));
  return result;
}
export function familyVariantReceipt<T extends object>(result:T, created:number, total:number) {
  if (created<total) partial.add(result);
  summaries.set(result,`Created material family and ${created} of ${total} variants.`+(created<total?` Variant ${created+1} failed. ${total-created-1} not attempted.`:''));
  return result;
}
export function staffBatchReceipt<T extends object>(result:T,rows:readonly ('updated'|'updated with warning'|'failed')[],learning:'not requested'|'saved'|'not saved') {
  if(rows.length>100)throw Error('Too many reviewed rows');
  const groups=(['updated','updated with warning','failed'] as const).flatMap(outcome=>{
    const indices=rows.flatMap((value,index)=>value===outcome?[index+1]:[]);return indices.length?[`${outcome}: ${indices.join(', ')}`]:[];
  });
  summaries.set(result,`Reviewed rows (${groups.join('; ')}). Customer rule: ${learning}.`);return result;
}
export function staffBatchSummary(value:unknown){return typeof value==='object'&&value!==null?summaries.get(value):undefined;}
export function objectPublicationReceipt(id:string, state:string) {
  const receipt = { publicationId:id, state };
  summaries.set(receipt,state === 'applied' ? 'Canonical object policy verified as applied.' : `Publication ${id} recorded. Application is not confirmed; inspect the object policy before retrying.`);
  return receipt;
}
// Receipts outlive the browser request. Only server-owned enums and flags belong here.
export function stripeReadinessReceipt<T extends {mode:string;connected:boolean;readyForPayments:boolean;chargesEnabled:boolean;payoutsEnabled:boolean;browserAvailable:boolean}>(result:T) {
  const mode = result.mode === 'live' ? 'live' : result.mode === 'test' ? 'test' : 'unknown';
  summaries.set(result, `Stripe mode: ${mode}. Connected: ${!!result.connected}. Ready for payments: ${!!result.readyForPayments}. Charges enabled: ${!!result.chargesEnabled}. Payouts enabled: ${!!result.payoutsEnabled}. Browser configured: ${!!result.browserAvailable}.`);
  return result;
}
export function paymentSettingsReceipt<T extends {provider:string;stripeEnabled:boolean;epsEnabled:boolean;epsReady:boolean;epsMode:string}>(result:T) {
  const provider = result.provider === 'stripe' ? 'Stripe' : result.provider === 'eps' ? 'EPS' : 'none';
  summaries.set(result, `Effective payment provider: ${provider}. Stripe enabled: ${!!result.stripeEnabled}. EPS enabled: ${!!result.epsEnabled}. EPS ready: ${!!result.epsReady}. EPS mode: ${result.epsMode === 'live' ? 'live' : 'test'}.`);
  return result;
}
export function upsSubmissionReceipt<T extends {submissionId:string}>(result:T) {
  summaries.set(result,`Queued UPS submission ${result.submissionId}. Carrier acceptance is not confirmed; check submission status before taking another action.`);
  return result;
}

// Never persist the normalized recipient, candidate addresses, carrier messages, or label bytes.
export function upsVerificationReceipt<T extends {status:string; candidates:unknown[]}>(result:T) {
  if (['verified','suggested','ambiguous','no_match','unsupported','unavailable'].includes(result.status))
    summaries.set(result, `UPS address verification: ${result.status}. ${result.candidates.length} candidates. No destination was changed.`);
  return result;
}
export function upsRatesReceipt<T extends {quoteId:string; rates:unknown[]}>(result:T) {
  if (/^[a-f0-9-]{36}$/i.test(result.quoteId)) summaries.set(result,`UPS returned ${result.rates.length} options for quote ${result.quoteId}. Inspect the saved rates before selecting a service.`);
  return result;
}
export function upsPurchaseReceipt<T extends {attemptId:string;carrierCostCents:number;carrierCurrency:string;mappingRequired:boolean}>(result:T) {
  if (/^[a-f0-9-]{36}$/i.test(result.attemptId) && /^[A-Z]{3}$/.test(result.carrierCurrency) && Number.isSafeInteger(result.carrierCostCents))
    summaries.set(result,`Recorded UPS purchase ${result.attemptId}. Carrier cost: ${result.carrierCurrency} ${(result.carrierCostCents/100).toFixed(2)}.${result.mappingRequired?' Match saved labels to boxes before shipping.':''}`);
  return result;
}
export function upsVoidReceipt<T extends object>(result:T) {
  summaries.set(result,'UPS accepted the void. Customer shipping charges are unchanged; a carrier credit is not confirmed.');return result;
}
export function upsUncertainReceipt(action:'purchase'|'void') {
  const receipt={uncertain:true}; partial.add(receipt);
  summaries.set(receipt,`UPS ${action} outcome is unresolved. Do not resubmit. Inspect the recorded attempt and recover or reconcile it.`);
  return receipt;
}

// Release only the generated job identity and counts, never CSV rows or error details.
export function importJobReceipt<T extends object>(result:T, jobId:string, counts?:{appliedRows:number; errors:number}) {
  if (/^[0-9a-f-]{36}$/i.test(jobId)) summaries.set(result, counts ? `Import job ${jobId}: ${counts.appliedRows} rows applied; ${counts.errors} failed.` : `Validated import job ${jobId}.`);
  return result;
}
