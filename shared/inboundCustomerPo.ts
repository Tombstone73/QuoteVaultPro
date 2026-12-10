/** A subject or intake key is not a customer PO. Read only an explicitly identified reference. */
export function inboundCustomerPoEvidence(text: string | null | undefined): { value: string; sourceText: string } | null {
  if (!text) return null;
  const expression = /\b(?:p\.?\s*o\.?|purchase order)\s*(?:(?:number|no\.?|ref(?:erence)?)\s*[:#]?\s*|[:#]\s*|(?=[a-z0-9./_-]*\d))([a-z0-9][a-z0-9./_-]{0,79})(?![a-z0-9./_-])/gi;
  const candidates = [...text.matchAll(expression)].map(match => ({ value: match[1].replace(/[.]$/, ""), sourceText: match[0] }))
    .filter(({ value }) => !/^(?:number|no|ref|reference|date|none|n\/a|pending|attached|see|for|to|will|is|not|tbd)$/i.test(value));
  return new Set(candidates.map(({ value }) => value.toLowerCase())).size === 1 ? candidates[0] : null;
}

export function explicitInboundCustomerPo(text: string | null | undefined): string | null {
  return inboundCustomerPoEvidence(text)?.value ?? null;
}
