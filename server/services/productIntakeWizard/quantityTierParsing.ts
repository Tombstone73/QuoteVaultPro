export type ParsedQuantityTier = {
  minQty: number;
  maxQty: number | null;
  perPieceCents: number;
  label: string;
};

export type QuantityTierParseResult = {
  tiers: ParsedQuantityTier[];
  errors: string[];
  missingRateQuestions: string[];
};

function cents(value: string): number | null {
  const amount = Number(value.replace(/,/g, ""));
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

function rangeFromMatch(match: RegExpExecArray): { minQty: number; maxQty: number | null } {
  const closedMin = match[1] ? Number(match[1]) : null;
  const closedMax = match[2] ? Number(match[2]) : null;
  const openMin = match[3] ? Number(match[3]) : null;
  const upToMax = match[4] ? Number(match[4]) : null;
  return closedMin !== null && closedMax !== null
    ? { minQty: closedMin, maxQty: closedMax }
    : openMin !== null
      ? { minQty: openMin, maxQty: null }
      : { minQty: 1, maxQty: upToMax! };
}

function positiveTierClauses(text: string): string[] {
  return text.split(/\r?\n|(?<=[.!?])\s+/).filter(clause =>
    !/\b(?:no|without|do not|don['’]t|never|not)\b[^.!?;]{0,55}\b(?:quantity|qty)\s*[- ]?\s*(?:based|tiers?|breaks?|pricing)\b/i.test(clause));
}

export function hasQuantityTierLanguage(text: string): boolean {
  return positiveTierClauses(text).some(clause =>
    /\b(?:quantity|qty)[\s-]*(?:based|tiers?|breaks?|pricing)\b|\bprice breaks?\b/i.test(clause));
}

// A range in a SKU, dimension, or cost description is not a quantity range.
// Bare ranges are supported in explicitly labeled lists and priced table rows.
export function explicitQuantityBreaks(text: string): number[] {
  const values: number[] = [];
  for (const clause of positiveTierClauses(text)) {
    const list = clause.match(/\b(?:qty|quantity|quantities)(?:\s+(?:tiers?|breaks?))?\s*[:=]?\s*(\d+(?:\s*-\s*\d+|\+)?(?:\s*(?:,|;|\band\b)\s*\d+(?:\s*-\s*\d+|\+)?)+)(?![\w.]|\s*(?:inches|mm|ft)\b)/i)?.[1];
    if (list) {
      for (const entry of Array.from(list.matchAll(/\d+(?:\s*-\s*\d+|\+)?/g))) values.push(parseInt(entry[0], 10));
    }
  }
  return Array.from(new Set([...values, ...parseNaturalLanguageQuantityTiers(text).tiers.map(tier => tier.minQty)]));
}

export function quantityTierTableLines(text: string): string {
  return positiveTierClauses(text).filter(line =>
    /\b(?:qty|quantities|quantity\s*(?:tiers?|breaks?)?)\s*[:=]\s*\d/i.test(line) ||
    /^\s*(?:[-*]\s*)?\d{1,6}\s*(?:-\s*\d{1,6}|\+)\s*(?:(?:pieces?|units?|items?|pcs?|signs?)\s*)?(?:=|:|at)\s*\$?\s*\d/i.test(line),
  ).join("\n");
}

/** Parses explicit per-piece tier wording without inventing bounds or rates. */
export function parseNaturalLanguageQuantityTiers(text: string): QuantityTierParseResult {
  const normalized = positiveTierClauses(text).join("\n").replace(/[–—]/g, "-");
  const rangePattern = /(?<![\w.$-])(?:(\d{1,6})\s*(?:through|to|-)\s*(\d{1,6})|(\d{1,6})\s*(?:or\s+more|and\s+(?:above|up)|\+)|up\s+to\s*(\d{1,6}))(?=\s|$|[,;:=]|\.(?!\d))/gi;
  const tiers: Array<ParsedQuantityTier & { offset: number }> = [];
  const missingRateQuestions: string[] = [];
  const listEntries: Array<{ start: number; end: number; question?: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = rangePattern.exec(normalized))) {
    const range = rangeFromMatch(match);
    const label = range.maxQty === null ? `${range.minQty}+` : `${range.minQty}-${range.maxQty}`;
    const after = normalized.slice(rangePattern.lastIndex, rangePattern.lastIndex + 56);
    const before = normalized.slice(Math.max(0, match.index - 80), match.index);
    const following = after.split("\n", 1)[0]!.match(/^\s*(?:(?:pieces?|units?|items?|pcs?|signs?|stickers?)\s+)?(?:at|=|:|for|are|cost)?\s*(\$?)\s*(-?\d+(?:\.\d{1,2})?)(?![\d.+-])\s*(each|per\s+(?:piece|unit|item))?/i);
    const precedingRate = before.split("\n").at(-1)?.match(/\$?\s*(-?\d+(?:\.\d{1,2})?)\s*(?:each|per\s+piece)\s*(?:for\s*)?(?:quantities?\s*)?$/i)?.[1];
    const explicitQuantity = /\b(?:quantities|quantity(?:\s+(?:tiers?|breaks?))?|qty|price breaks?)\s*[:=]?\s*$/i.test(before) ||
      /^\s*(?:pieces?|units?|items?|pcs?|signs?|stickers?)\b/i.test(after);
    const context = before.split(/[.;\n]/).at(-1) ?? "";
    if (!explicitQuantity && (/\b(?:cost|width|height|dimensions?|sku|part number)\b/i.test(context) ||
      /^\s*(?:inches|in\b|feet|ft\b|mm\b|cm\b|mil\b|")/i.test(after))) continue;
    const question = `What price should apply to quantities ${range.maxQty === null ? `${range.minQty} and above` : `${range.minQty} through ${range.maxQty}`}?`;
    if (!explicitQuantity && !precedingRate && !following?.[3] && !(following?.[1] && /^\s*(?:at|=|:)/i.test(after))) {
      // A bare range is provisional until a priced tier is found in the same list.
      if (/(?:^|[,;\n])[ \t]*(?:and[ \t]+)?$/i.test(before) &&
          /^(?:[ \t]*(?:[,;.\n]|$)|[ \t]+and\b)/i.test(after)) {
        listEntries.push({ start: match.index, end: rangePattern.lastIndex, question });
      }
      continue;
    }
    const rate = following?.[2] ?? precedingRate;
    if (!rate) {
      missingRateQuestions.push(question);
      continue;
    }
    const perPieceCents = cents(rate);
    if (perPieceCents === null) {
      missingRateQuestions.push(`What price should apply to quantities ${label}?`);
      continue;
    }
    tiers.push({ ...range, perPieceCents, label, offset: match.index });
    listEntries.push({ start: match.index, end: rangePattern.lastIndex + (following?.[0].trimEnd().length ?? 0) });
  }

  let listStart = 0;
  for (let index = 0; index < listEntries.length; index++) {
    const entry = listEntries[index]!;
    const next = listEntries[index + 1];
    if (next && /^\s*(?:[,;]\s*(?:and\s+)?|and\s+|\n\s*)$/i.test(normalized.slice(entry.end, next.start))) continue;
    const list = listEntries.slice(listStart, index + 1);
    if (list.some(item => !item.question)) {
      missingRateQuestions.push(...list.flatMap(item => item.question ? [item.question] : []));
    }
    listStart = index + 1;
  }

  const errors: string[] = [];
  const ordered = tiers.sort((a, b) => a.offset - b.offset);
  if (ordered.some((tier) => tier.perPieceCents < 0)) errors.push("Quantity-tier prices cannot be negative.");
  for (const tier of ordered) {
    if (!Number.isInteger(tier.minQty) || tier.minQty < 1 || (tier.maxQty !== null && (!Number.isInteger(tier.maxQty) || tier.maxQty < tier.minQty))) {
      errors.push(`Quantity tier ${tier.label} has an invalid range.`);
    }
  }
  if (ordered.length > 0 && ordered[0]!.minQty !== 1) errors.push("Quantity tiers must begin at quantity 1.");
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (previous.maxQty === null) errors.push("An open-ended quantity tier must be the final tier.");
    else if (current.minQty <= previous.maxQty) errors.push("Quantity tiers cannot overlap or repeat a lower bound.");
    else if (current.minQty !== previous.maxQty + 1) errors.push("Quantity tiers must provide continuous coverage.");
  }
  if (ordered.filter((tier) => tier.maxQty === null).length > 1) errors.push("Only one quantity tier may be open-ended.");

  return {
    tiers: ordered.map(({ offset: _offset, ...tier }) => tier),
    errors: Array.from(new Set(errors)),
    missingRateQuestions: Array.from(new Set(missingRateQuestions)),
  };
}

export function hasCompleteNaturalLanguageQuantityTiers(text: string): boolean {
  const parsed = parseNaturalLanguageQuantityTiers(text);
  return parsed.tiers.length >= 2 && parsed.errors.length === 0 && parsed.missingRateQuestions.length === 0;
}
