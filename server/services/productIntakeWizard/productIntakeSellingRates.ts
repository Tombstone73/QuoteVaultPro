// Source text is evidence. Only an unambiguous selling rate may seed a draft.
// Structured cents supplied through intake corrections take precedence.
export function findIntakeSellingRate(text: string, patterns: RegExp[]): { cents: number; source: string } | null {
  const candidates: Array<{ cents: number; source: string; explicit: boolean }> = [];
  for (const line of text.split(/\r?\n|;|(?<=[.!?])\s+(?=[A-Za-z])|,\s+(?=[A-Za-z])/)) {
    for (const pattern of patterns) {
      for (const match of Array.from(line.matchAll(new RegExp(pattern.source, pattern.flags.replace("g", "") + "g")))) {
        const prefix = line.slice(0, match.index ?? 0);
        const terms = Array.from(prefix.matchAll(/\b(?:costs?|expense|purchase|sell(?:s|ing)?|sale|charge|prices?|retail)\b/gi));
        const qualifier = terms.at(-1)?.[0] ?? "";
        if (/^(?:costs?|expense|purchase)$/i.test(qualifier)) continue;
        // A bare rate followed by “ink cost”, for example, is still a cost.
        const suffix = line.slice((match.index ?? 0) + match[0].length);
        if (!qualifier && /^\s*(?:(?:for|in|of)\s+)?(?:\w+\s+){0,3}cost\b/i.test(suffix)) continue;
        const dollars = Number((match[1] ?? match[2])?.replace(/,/g, ""));
        const cents = Math.round(dollars * 100);
        if (Number.isSafeInteger(cents) && cents > 0 && cents <= 2147483647) {
          candidates.push({ cents, source: match[0].trim(), explicit: Boolean(qualifier) });
        }
      }
      // Patterns are alternate word orders. Both can describe the same rate.
    }
  }
  const explicit = candidates.filter((candidate) => candidate.explicit);
  const relevant = explicit.length ? explicit : candidates;
  if (new Set(relevant.map((candidate) => candidate.cents)).size !== 1) return null;
  const { cents, source } = relevant[0];
  return { cents, source };
}

export const intakeSqftRates = [
  /\$\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:\/|per\s+)?(?:sq\.?\s*ft|sqft|square\s*foot|square\s*feet|sf)\b/i,
  /(?:sq\.?\s*ft|sqft|square\s*foot|square\s*feet|sf)\s*(?:price|rate)?\s*[:=]?\s*\$\s*(\d[\d,]*(?:\.\d{1,2})?)/i,
];

export const intakePieceRates = [
  /\$\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:\/|per\s+)?(?:each|piece|pc|item|unit)\b/i,
  /(?:each|piece|pc|item|unit)\s*(?:price|rate)?\s*[:=]?\s*\$\s*(\d[\d,]*(?:\.\d{1,2})?)/i,
];
