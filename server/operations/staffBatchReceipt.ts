// Keep raw writer responses out of persisted GO cards. Positions refer to the
// ordered, de-duplicated rows of the immutable review, never storage/provider IDs.
const summaries=new WeakMap<object,string>();
const partial = new WeakSet<object>();
export function isPartialBatch(value:unknown) {return typeof value==='object' && value!==null && partial.has(value);}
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

// Release only the generated job identity and counts, never CSV rows or error details.
export function importJobReceipt<T extends object>(result:T, jobId:string, counts?:{appliedRows:number; errors:number}) {
  if (/^[0-9a-f-]{36}$/i.test(jobId)) summaries.set(result, counts ? `Import job ${jobId}: ${counts.appliedRows} rows applied; ${counts.errors} failed.` : `Validated import job ${jobId}.`);
  return result;
}
