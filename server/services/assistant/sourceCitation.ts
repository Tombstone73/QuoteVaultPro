// A separator may vary between the label and the amount, not inside either.
const citationKey=(s:string)=>s.trim().toLowerCase().replace(/[\t \u00a0]+/g,' ')
  .replace(/ *[:=|] *(?=(?:usd )?\$? *\d[\d,.]*$)/,' ').replace(/ *\$ */g,' $').trim();

/** Match within caller-parsed source fields, never by a supplied character offset.
 * Only layout characters may vary; digits, signs and word order remain evidence. */
export function resolveSourceCitation<T extends {offset:number;quote:string}>(fields:T[], quote:string) {
  if (!fields.length) return {ok:false, reason:'citation_not_found'} as const;
  if (fields.length!==1) return {ok:false, reason:'citation_ambiguous'} as const;
  const field=fields[0]!;
  if (citationKey(field.quote)!==citationKey(quote)) return {ok:false, reason:'citation_mismatch'} as const;
  return {ok:true, field} as const;
}
