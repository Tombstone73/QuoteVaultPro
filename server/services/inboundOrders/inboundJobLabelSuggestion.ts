import { normalizeOrderJobLabel } from '@shared/orderJobLabel';

const containsLetter = new RegExp('\\p{L}', 'u');

function meaningfulJobLabel(value: unknown, poNumber?: string | null): string | null {
  const label = normalizeOrderJobLabel(value)?.replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, '').trim();
  if (!label || !containsLetter.test(label) || label.toLowerCase() === poNumber?.trim().toLowerCase()) return null;
  if (/^(?:\(no subject\)|no subject|untitled|unknown|n\/a|order|new order|order request|purchase order|po|quote|quote request|request for quote|rfq|see attached|attached|attachment|artwork|inbound(?: order)?)[.!]?$/i.test(label)) return null;
  if (/^(?:p\.?o\.?|purchase order|order|rfq|quote)\s*[:#-]?\s*[a-z]*[-_./]?\d[\w./-]*[.!]?$/i.test(label)) return null;
  return label.slice(0, 255).trimEnd();
}

/** Interpretation and draft seeding only; never repopulate a staff-cleared label on save or submit. */
export function suggestInboundJobLabel(interpretedLabel: unknown, subject: unknown, poNumber?: string | null, artworkFilename?: string | null): string | null {
  const interpreted = meaningfulJobLabel(interpretedLabel, poNumber);
  const subjectLabel = meaningfulJobLabel(subject, poNumber);
  const artworkLabel = meaningfulJobLabel(artworkFilename?.replace(/\.[a-z\d]+$/i, ""), poNumber);
  if (interpreted && interpreted.toLowerCase() !== subjectLabel?.toLowerCase()) return interpreted;
  const requestSubject = /\b(?:need(?:ed)?|please|can you|could you|order request|for pickup)\b/i.test(subjectLabel ?? "");
  return (requestSubject || !subjectLabel ? artworkLabel : null) ?? interpreted ?? subjectLabel;
}
