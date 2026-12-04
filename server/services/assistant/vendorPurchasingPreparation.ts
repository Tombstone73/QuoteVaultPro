import { z } from "zod";
import { createHash } from "node:crypto";
import { normalizeMaterialPurchaseUnit } from "@shared/materialVendorCost";
import { grossInventoryPerRoll, normalizeMaterialUnit, type RollGeometryInput } from "@shared/materialUnits";
import { purchaseChargeAmount, purchaseDate, purchaseLineTotal, purchaseQuantity, purchaseTotals, purchaseUnitCost, scaledDecimal } from "@shared/purchaseOrderWorkflow";
import type { InsertPurchaseOrder } from "@shared/schema";
import type { PurchasingMaterialSelection } from "@shared/assistantContracts";

const value = z.string().min(1).max(255);
const nullable = value.nullable();
const fields = { vendorName: nullable, invoiceRef: nullable, documentDate: nullable, poNumber: nullable, currency: nullable,
  subtotal: nullable, tax: nullable, freight: nullable, total: nullable };
const lineFields = { description: nullable, vendorSku: nullable, quantity: nullable, unit: nullable, unitCost: nullable, lineTotal: nullable };
const excerpt = z.string().min(1).max(1600);
const line = z.object({ ...lineFields, excerpt }).strict();
const modelProposal = z.object({lineIndex:z.number().int().min(0).max(99), materialId:value, purchaseUnit:value, quantity:value, unitCost:value,
  sourceAttachmentId:value, references:z.array(z.object({quote:excerpt}).strict()).min(2).max(16)}).strict();
export type ModelProposal = z.infer<typeof modelProposal>;
const charge = z.object({ description: value, amount: nullable }).strict();
const revisionAddition = z.object({ description:value, amount:value, offset:z.number().int().nonnegative().safe(), quote:excerpt }).strict();
const revisionAdditions = z.array(revisionAddition).min(1).max(50);
export type EvidenceRevisionAddition = z.infer<typeof revisionAddition>;
export const vendorPurchasingEvidenceSchema = z.object({ ...fields, documentTitle: nullable, otherCharges: z.array(charge).max(50), otherSourceValues:z.array(charge).max(50).optional(), lines: z.array(line).min(1).max(100) }).strict();
const correction = z.object({ header: z.object(fields).strict().partial().optional(), otherCharges: z.array(charge).max(50).optional(),
  lines: z.array(z.object({ index: z.number().int().min(0), changes: z.object(lineFields).strict().partial(),
    materialChoice: nullable.optional() }).strict()).max(100).optional(),
  kind: z.enum(["estimate", "order_confirmation", "final"]).optional(), vendorChoice: value.optional(), target: z.enum(["draft", "existing"]).optional() }).strict();
export const vendorPurchasingRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("extract"), attachmentId: z.string().uuid(), evidence: vendorPurchasingEvidenceSchema, target: correction.shape.target }).strict(),
  z.object({ mode: z.literal("inspect") }).strict(),
  z.object({ mode:z.literal('revise_evidence'), expectedVersion:z.number().int().positive(), attachmentId:z.string().uuid(), additions:revisionAdditions }).strict(),
  z.object({ mode:z.literal('propose'),expectedVersion:z.number().int().positive(),proposals:z.array(modelProposal).min(1).max(100) }).strict(),
  z.object({ mode: z.literal("correct"), expectedVersion: z.number().int().positive(), changes: correction }).strict(),
]);
export type Evidence = z.infer<typeof vendorPurchasingEvidenceSchema>;
export type Correction = z.infer<typeof correction>;
/** Native PurchaseOrderForm default; snapshot at preparation, never at GO. */
export const nativeDraftIssueDateDefault = (now = new Date()) => now.toISOString().substring(0, 10);
export type Selections = { kind?: Correction["kind"]; vendorChoice?: string; target?: "draft" | "existing"; targetPending?: boolean; staffConfirmedUsd?: true; unconfirmedPoNumber?: boolean; separateFrom?: string[]; defaultIssueDate?: string; materials: Record<string, string>; dismissedMaterials?: Record<string,string[]>; unitEvidence?:Record<string,PurchasingUnitEvidence>; unitInterpretationDeclined?:Record<string,string> };
const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const numeric = (s: string | null) => s?.trim().replace(/^\$\s*/, "").replace(/^(\d{1,3}(?:,\d{3})+)(\.\d+)?$/, (_,whole,frac) => whole.replace(/,/g,"")+(frac ?? ""));
const checkpointLabels = {
  merchandise: ['merchandise total','merchandise subtotal','subtotal','items subtotal'],
  freight: ['shipping','freight','shipping / freight','shipping/freight','shipping total','freight total'],
  beforeTax: ['total before tax'],
};
type Checkpoint = keyof typeof checkpointLabels;
const labelKey = (label:string) => norm(label).replace(/:$/, '').trim();
function checkpoint(label:string) {
  return (Object.keys(checkpointLabels) as Checkpoint[]).find(role=>checkpointLabels[role].includes(labelKey(label))) ?? null;
}
const missingPrintedAmount = (label:string) => `The printed ${label} amount is missing or differs from the transcription.`;
export function missingSourceCheckpoint(source:Evidence,reason:string|null|undefined) {
  return Object.values(checkpointLabels).flat().some(label=>reason===missingPrintedAmount(label) && ![...(source.otherSourceValues??[]),...source.otherCharges].some(c=>labelKey(c.description)===label));
}
function checkpointMatches(printed:string|null, expected:string|null) {
  const amount = purchaseChargeAmount.safeParse(numeric(printed));
  return amount.success && expected !== null && scaledDecimal(amount.data,2) === scaledDecimal(expected,2);
}

function checkpointTotals(lines:{lineTotal:string}[], allLines:boolean, freight:string|null, charges:{amount:string}[]|null) {
  return { merchandise:allLines ? purchaseTotals(lines).subtotal : null, freight,
    beforeTax:allLines && freight !== null && charges !== null ? purchaseTotals(lines,'0',freight,charges).grandTotal : null };
}

/** Only a cited printed checkpoint may be appended; corrections are never a source of proof. */
export function revisePurchasingEvidence(source:Evidence,effective:Evidence,text:string,additions:EvidenceRevisionAddition[]) {
  const src = source.otherSourceValues ?? [], eff = effective.otherSourceValues ?? [];
  if (!revisionAdditions.safeParse(additions).success || Math.max(src.length,eff.length)+additions.length>50 || text.trimStart().startsWith('{')) return null;
  const lines:{lineTotal:string}[]=[];
  for (const line of source.lines) {
    const qty=purchaseQuantity.safeParse(numeric(line.quantity)), cost=purchaseUnitCost.safeParse(numeric(line.unitCost));
    if (!qty.success || !cost.success) continue;
    const lineTotal=purchaseLineTotal(qty.data,cost.data), printed=numeric(line.lineTotal);
    if (line.lineTotal!==null && (!printed || !/^\d{1,8}(\.\d{1,4})?$/.test(printed) || scaledDecimal(printed,4)!==scaledDecimal(lineTotal,4))) return null;
    lines.push({lineTotal});
  }
  const freight=purchaseChargeAmount.safeParse(numeric(source.freight));
  const extra=source.otherCharges.filter(c=>checkpoint(c.description)!=='freight');
  const charges=extra.flatMap(c=>{
    const a=purchaseChargeAmount.safeParse(numeric(c.amount));
    return a.success && !checkpoint(c.description) && !/\b(?:shipping|freight|discounts?|coupons?|credits?|rebates?)\b/i.test(c.description) ? [{amount:a.data}] : [];
  });
  const totals=checkpointTotals(lines,lines.length===source.lines.length,freight.success ? freight.data : null,charges.length===extra.length ? charges : null);
  if (source.subtotal!==null && !checkpointMatches(source.subtotal,totals.merchandise)) return null;
  const prior=[...src,...source.otherCharges,...eff,...effective.otherCharges];
  const used=new Set(prior.map(v=>labelKey(v.description)));
  // Parse the original once, longest label first. Horizontal separators only:
  // a field or page break cannot attach an orphan amount to the previous label.
  const labels=Object.values(checkpointLabels).flat().sort((a,b)=>b.length-a.length).map(s=>rxLiteral(s).replace(/ /g,'[ \\t]+')).join('|');
  const field=new RegExp(`\\b(${labels})(?:[ \\t]+|[ \\t]*[:=|][ \\t]*)(?:USD[ \\t]+)?([+(-]?\\$?[ \\t]*[+-]?\\d[\\d,.]*\\)?%?)`,'gi');
  const fields=Array.from(text.matchAll(field));
  const appended=additions.map(({description,amount})=>({description,amount}));
  for (const {description,amount,offset,quote} of additions) {
    const key=labelKey(description), role=checkpoint(description);
    if (!role || used.has(key) || !checkpointMatches(amount,totals[role])) return null;
    used.add(key);
    if (prior.some(v=>checkpoint(v.description)===role && !checkpointMatches(v.amount,totals[role]))) return null;
    const same=fields.filter(m=>labelKey(m[1]!)===key);
    const m=same[0];
    if (same.length!==1 || !m || m.index!==offset || m[0]!==quote || m[1]!==description ||
        !(amount===m[2]!.trim() || amount===m[2]!.replace(/^\$[ \t]*/, '').trim())) return null;
    if (fields.some(f=>checkpoint(f[1]!)===role && !checkpointMatches(f[2]!,totals[role]))) return null;
    const before=text.slice(0,offset), after=text.slice(offset+quote.length);
    // Flattened PDFs can place adjacent financial fields on one line. A word
    // qualifier, percentage, longer number or unit is not a field boundary.
    const prefix=before.replace(/[ \t]+$/, ''), suffix=after.replace(/^[ \t]+/, '');
    if (!/(?:^|[\r\n\f]|\[PDF page \d+\])$/i.test(prefix) && !(before!==prefix &&
        (fields.some(f=>f.index!+f[0].length===prefix.length) || source.lines.some(l=>prefix.endsWith(l.excerpt))))) return null;
    if (!/^(?:$|[\r\n\f])/.test(suffix) && !(after!==suffix && (fields.some(f=>f.index===text.length-suffix.length) ||
        /^(?:(?:grand total|total|sales tax|tax)[ \t]*[:=|]?[ \t]*\$?\d|(?:shipping notice|tracking number)[ \t]*:|page \d+ of \d+\b|\[PDF page \d+\])/i.test(suffix)))) return null;
    if (source.lines.some(l=>norm(l.excerpt).includes(norm(quote)))) return null;
  }
  return {sourceOtherSourceValues:[...src,...appended],effectiveOtherSourceValues:[...eff,...appended.map(v=>({...v}))]};
}
function contains(haystack: string, needle: string) {
  const escaped = norm(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(norm(haystack));
}
// Compare the entire answer, not a matching substring of a rate, malformed
// amount, different field or alternative. Grouping is presentation only.
function groundedChargeAnswer(label: string, proposed: string, message: string, allowBare: boolean) {
  const value = purchaseChargeAmount.safeParse(proposed);
  if (!value.success) return false;
  const assignment = `(?:(?:please\\s+)?(?:change|set|use)\\s+)?${label}\\b\\s*(?:(?:is|to)\\s+|[:=]\\s*)?`;
  // A document topic before ':' is not part of the assignment. Do not strip
  // arbitrary preambles (e.g. a condition, question or hypothetical example).
  const answer = message.trim().replace(/^(?:back to|for|regarding) (?:the |this )?(?:receipt|invoice|order confirmation|document):\s*/i, '');
  const match = new RegExp(`^(?:${assignment})${allowBare && answer === message.trim() ? '?' : ''}\\$?\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)\\.?$`, 'i').exec(answer);
  const supplied = purchaseChargeAmount.safeParse(match?.[1]?.replace(/,/g, ''));
  return supplied.success && scaledDecimal(supplied.data, 2) === scaledDecimal(value.data, 2);
}

/** The caller obtains pendingField from the current, scoped saved prompt, never the model. */
export function pendingPurchasingAnswer(patch: Correction, message: string, pendingField: 'tax'|'currency'|undefined): 'supported'|'confirm'|'unsupported' {
  if (!pendingField || Object.keys(patch).length !== 1 || !patch.header || Object.keys(patch.header).length !== 1) return 'unsupported';
  const proposed = patch.header[pendingField];
  if (typeof proposed !== 'string') return 'unsupported';
  if (pendingField === 'currency') return proposed === 'USD' && message.trim().toUpperCase() === proposed ? 'supported' : 'unsupported';
  if (groundedChargeAnswer('(?:sales )?tax', proposed, message, true)) return 'supported';

  // A pending field supplies the label. In prose, require a single explicit USD
  // amount; don't attribute a rate, another field or a choice of amounts to tax.
  const dollars = message.match(/\$\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)/);
  if (dollars && !/[?%]|n['’]t\b|\b(?:or|if|maybe|not|but|unknown|percent|freight|shipping|total|subtotal|paid)\b/i.test(message)) {
    const rest = message.replace(dollars[0], '');
    const amount = purchaseChargeAmount.safeParse(dollars[1].replace(/,/g,''));
    const target = purchaseChargeAmount.safeParse(proposed);
    if (!/[\d$+\-]/.test(rest) && amount.success && target.success && scaledDecimal(amount.data,2)===scaledDecimal(target.data,2)) return 'confirm';
  }

  // Without a stated amount, zero is a model interpretation displayed with
  // the staff reply for explicit GO, not a numeric fact printed on the source.
  const value = purchaseChargeAmount.safeParse(proposed);
  const statement = message.trim().replace(/[.!]$/, '');
  if (!value.success || scaledDecimal(value.data, 2) !== BigInt(0) || !new RegExp("^\\p{L}[\\p{L} '\u2019,-]*$", 'u').test(statement) ||
      /\b(?:or|if|maybe|unsure|uncertain|unknown|whether|unless|percent|percentage|but)\b|^(?:is|are|was|were|can|could|should|what|why|how|did|does|do)\b/i.test(statement)) return 'unsupported';
  return 'confirm';
}

/** The provider may interpret a correction, but its invented values are not staff input. */
export function purchasingCorrectionSupported(patch: Correction, message: string, pendingTarget = false): boolean {
  const clauses = message.split(/[;\n]|,(?!\d)|\b(?:and|but)\b/i).map(c=>c.trim()).filter(c=>!/[?]|\b(?:not|never|if|unless|instead of|without|avoid|rather than|don't|do not)\b/i.test(c.replace(/[’]/g,"'")));
  const aliases:Record<string,string> = {vendorName:"vendor(?: name)?", invoiceRef:"(?:invoice|document|confirmation)(?: ref(?:erence)?| number)?", documentDate:"(?:document |issue )?date", poNumber:"(?:po|purchase order)(?: number)?", currency:"currency", subtotal:"subtotal",tax:"(?:sales )?tax",freight:"(?:freight|shipping)", total:"(?:grand )?total",description:"description",vendorSku:"(?:vendor )?sku",quantity:"(?:quantity|qty)",unit:"(?:purchase )?unit",unitCost:"(?:unit cost|unit price)",lineTotal:"(?:line total|extended cost)",material:"material",vendorChoice:"vendor"};
  const escaped=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  // Exclude only *complete* sibling assignments grounded in this same patch.
  // Never discard unexplained amounts, competing assignments or retractions.
  const sibling = (clause:string, current:string) => {
    if (patch.kind && classifyVendorDocument(clause) === patch.kind && !/\d|\?|\b(?:not|if|unless|but)\b/i.test(clause)) return true;
    const line = /^line\s+#?(\d+)\s+(.+)$/i.exec(clause);
    const matching = line && patch.lines?.find(l => l.index === Number(line[1])-1);
    const values = line ? matching && {...matching.changes,material:matching.materialChoice} : patch.header;
    return !!values && Object.entries(values).some(([key,val])=>key !== current && typeof val === 'string' && aliases[key] &&
      new RegExp(`^${aliases[key]}\\b\\s*(?:(?:is|to|as|of|at)\\s+|[:=]\\s*)?${escaped(val.trim())}\\.?$`,'i').test(line?.[2] ?? clause));
  };
  const field = (key:string,v:string|null,parts=clauses) => {
    const label = aliases[key]; if (!label) return false;
    if (key === 'tax' || key === 'freight' || key === 'total') {
      const parts = message.trim().split(/\.\s+|\s*;\s*|\s+and\s+|,\s+|\n+/i).map(c=>c.trim());
      const remaining = parts.filter(c=>!sibling(c,key));
      return v !== null && remaining.length === 1 && (groundedChargeAnswer(label, v, remaining[0]!, false) ||
        (key === 'freight' && /^0(?:\.0+)?$/.test(v) && /^(?:no freight|free shipping)\.?$/i.test(remaining[0]!)));
    }
    const token = v === null ? "(?:unknown|missing|unspecified)" : escaped(v.trim());
    const positive = new RegExp(`\\b${label}\\s*(?:(?:is|to|as|of|at)\\s+)?[:=$]?\\s*${token}(?![\\w.]\\d|[\\w])`,"i");
    return parts.some(c=>{
      if (['subtotal','unitCost','lineTotal','otherCharge'].includes(key) && v!==null) {
        const amount=new RegExp(`\\b${label}\\s*(?:(?:is|to|as|of|at)\\s+)?[:=]?\\s*\\$?\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)(?!\\w|[.,]\\d|\\s*(?:%|percent\\b|per\\s+cent\\b))`, 'i').exec(c);
        if (!amount || /\b(?:before|excluding|pre|without)[\s-]+$/i.test(c.slice(0,amount.index))) return false;
        const proposed=v.trim().replace(/^\$\s*/, '');
        return /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(proposed) && proposed.replace(/,/g,'')===amount[1]!.replace(/,/g,'');
      }
      const assignment=positive.exec(c);
      return assignment !== null;
    });
  };
  if (patch.target) {
    // Validate the proposed destination, not the document's topic. The PO must
    // be the requested object/result, or a choice in the current review.
    const instruction = message.replace(/’/g,"'").trim();
    // Do not cherry-pick a positive clause from an alternative or retraction.
    // An explicit prohibition on the opposite destination is not a retraction.
    const affirmative = patch.target === "draft" ? instruction.replace(/[;,]\s*do not (?:attach|link|associate)\b[^.;!?]*\bexisting (?:po|purchase order)[.!]?$/i,"") : instruction;
    if (/[?]|\b(?:or|if|unless|maybe|whether|instead|rather than|not|never|don't|without|avoid|cancel|wait|already)\b/i.test(affirmative)) return false;
    // Only strip a factual purchase preamble, never an arbitrary earlier instruction.
    const statement = norm(affirmative).replace(/^i (?:just )?(?:purchased|bought) (?:this(?: stuff)?|these (?:items|materials))\.\s+(?=i (?:need|want) a (?:po|purchase order) written\b)/,"").replace(/^please\s+/,"").replace(/[.!]$/,"");
    if (/[.;!?]|\b(?:how|show|find|check|look up|whether|status|number of)\b/.test(statement)) return false;
    let nouns = Array.from(statement.matchAll(/\b(?:purchase order|po)\b/g));
    if (!nouns.length && pendingTarget) nouns = Array.from(statement.matchAll(/\bdraft\b/g));
    if (nouns.length !== 1) return false;
    const noun = nouns[0]!, before = statement.slice(0,noun.index).trim(), after = statement.slice(noun.index!+noun[0].length).trim();
    const association = /\b(?:existing|attach|associate|link|update)\b/.test(statement);
    if (patch.target === "existing") {
      if (!association || /\b(?:new|draft)\s*$/.test(before) || !/^(?:attach|associate|link|use|select|choose|(?:an? |the )?existing)\b/.test(statement)) return false;
    } else {
      const writtenRequest = /^i (?:need|want) a$/.test(before) && /^written for (?:it|this)(?: to track (?:it|this purchase))?$/.test(after);
      if (association || (after && !writtenRequest && !/^(?:for|from|created to|to track)\b/.test(after))) return false;
      // Strip noun modifiers. What remains must request the PO itself, name
      // it as the result of conversion, or answer the server's pending choice.
      const head = before.replace(/(?:\b(?:a|an|the|separate|new|draft)\s*)+$/,"").trim();
      const requested = /^i (?:need|want)\b/.test(head);
      const direct = /^(?:create|prepare|make|start)$/.test(head) || (/^i (?:need|want)$/.test(head) && (/\b(?:new|draft)\b/.test(before) || (/\ba$/.test(before) && /^for\b/.test(after))));
      const result = /\b(?:as|into)$/.test(head) && (/^(?:enter|record|turn|convert|put|make|add)\b/.test(head) || (requested && /\b(?:entered|recorded|converted)\b/.test(head)));
      const choice = /\b(?:new|draft)\b/.test(before) && (!head || (pendingTarget && /^(?:this|it)(?: is|'s)$/.test(head)));
      if (!direct && !result && !choice && !writtenRequest) return false;
    }
  }
  if (patch.otherCharges) {
    if (!patch.otherCharges.length) { if(!clauses.some(c=>/^(?:please\s+)?(?:remove|clear)\s+all\s+other\s+charges[.!]?$/i.test(c))) return false; }
    else if (!clauses.some(c=>/^(?:please\s+)?replace\s+all\s+other\s+charges\b/i.test(c)) || !patch.otherCharges.every(c=>{
      if(c.amount===null) return false;
      aliases.otherCharge=escaped(c.description.trim());
      return field('otherCharge',c.amount);
    })) return false;
  }
  return Object.entries(patch.header ?? {}).every(([k,v])=>field(k,v)) && (patch.lines ?? []).every(l=>{
    const lineClauses=clauses.filter(c=>{const refs=Array.from(c.matchAll(/\bline\s+#?(\d+)\b/ig));return refs.length===1 && Number(refs[0]![1])===l.index+1;});
    return lineClauses.length>0 && Object.entries(l.changes).every(([k,v])=>field(k,v,lineClauses)) && (l.materialChoice===undefined || field("material",l.materialChoice,lineClauses));
  }) && (!patch.vendorChoice || field("vendorChoice",patch.vendorChoice)) && (!patch.kind || clauses.some(c=>patch.kind === "order_confirmation" ? /\b(?:order|purchase) confirmation\b/i.test(c) : contains(c,patch.kind!)));
}
export function verifyPurchasingEvidence(e: Evidence, text: string) {
  if (!text.trim()) return false;
  const { lines, otherCharges, otherSourceValues=[], currency, ...header } = e;
  // USD can be a model normalization of a bare dollar price. Verify the
  // remaining fields verbatim; draft currency is resolved from the original.
  if (currency && !/^(?:USD|US\$)$/i.test(currency.trim()) && !contains(text,currency)) return false;
  return Object.values(header).every(v => v === null || contains(text, v)) && [...otherCharges,...otherSourceValues].every(c => Object.values(c).every(v => v === null || contains(text, v))) &&
    lines.every(({ excerpt, ...rest }) => norm(text).includes(norm(excerpt)) && Object.values(rest).every(v => v === null || contains(excerpt, v)));
}
/** A vendor's related order/reference is not evidence of a native PO number. */
export function printedPoNumber(number:string,text:string) {
  const value = number.trim().replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  return new RegExp(`\\b(?:purchase order|p\\.?o\\.?)\\s*(?:(?:number|no\\.?|ref(?:erence)?)\\s*)?[:#=]?\\s*${value}(?![\\w-])`,"i").test(text) ||
    (/^PO-\w/i.test(number) && new RegExp(`\\bfor\\s+${value}(?![\\w-])`,"i").test(text));
}
// A role is constrained by marks on its own token, not by the order of columns.
function lineAmountProblem(line:Evidence['lines'][number], text:string):string|null {
  let row=norm(text);
  for (const v of [line.description,line.vendorSku]) if (v) row=row.replace(rowToken(rxLiteral(norm(v))),' ');
  row=row.replace(sizePair,' ').replace(/\b\d+(?:\.\d+)?\s+(?:rolls?|sheets?|pieces?|items?|units?)\s*(?:per\s+|\/\s*)(?:ea|each|items?|rolls?|cases?|cartons?|packs?|units?)\b/g,' ');
  const unit=line.unit && rxLiteral(norm(line.unit));
  const number=/(?<![\w.,/+\-])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\w.,\-])/g;
  const entries=Array.from(row.matchAll(number),m=>{
    const before=row.slice(0,m.index), after=row.slice(m.index!+m[0].length);
    // A bare word between columns has no direction. Only bind explicit
    // assignments, arithmetic operators or a count directly followed by its unit.
    const prefix=before.replace(/(?:usd\s*)?[$£€]?\s*$/,'');
    const preceding=/\b([a-z]+(?:\s+(?:cost|price|total))?)\s*[:=]\s*$/.exec(prefix)?.[1];
    const following=/^\s*\/\s*([a-z]+(?:\s+(?:cost|price|total))?)\b/.exec(after)?.[1];
    const labels=[preceding,following];
    const qty=labels.some(l=>l==='qty'||l==='quantity') || (unit && new RegExp(`^\\s+${unit}(?![\\w-])`).test(after));
    const price=labels.some(l=>l==='price'||l==='unit price'||l==='unit cost') || (following && following===norm(line.unit ?? '')) || /@\s*$/.test(prefix);
    const total=labels.some(l=>l==='total'||l==='line total'||l==='extended cost') || (!preceding && /=\s*$/.test(prefix));
    const value=numeric(m[0])!;
    return {value,quantity:!price && !total && !/(?:[$£€]|\busd)\s*$/.test(before),cost:!qty && !total,total:!qty && !price};
  });
  if (entries.length!==(line.lineTotal===null?2:3) || /\b\d+\b/.test(row.replace(number,' '))) return 'the printed quantity, unit cost and extended amount must each occur separately; check the ordered quantity and any extra amounts.';
  const wantedQty=purchaseQuantity.safeParse(numeric(line.quantity)), wantedCost=purchaseUnitCost.safeParse(numeric(line.unitCost));
  const wantedTotal=numeric(line.lineTotal), validTotal=/^\d{1,8}(?:\.\d{1,4})?$/;
  if (!wantedQty.success || !wantedCost.success || (line.lineTotal!==null && !validTotal.test(wantedTotal ?? ''))) return 'invalid transcribed line amount.';
  let matched=false;
  for (const q of entries) for (const c of entries) {
    if (q===c || !q.quantity || !c.cost) continue;
    const t=entries.find(n=>n!==q && n!==c);
    const qty=purchaseQuantity.safeParse(q.value.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'')), cost=purchaseUnitCost.safeParse(c.value);
    if (!qty.success || !cost.success || (t && (!t.total || !validTotal.test(t.value) || scaledDecimal(purchaseLineTotal(qty.data,cost.data),4)!==scaledDecimal(t.value,4)))) continue;
    // Exchanging equal occurrences is harmless; different economics are not.
    if (scaledDecimal(q.value,4)!==scaledDecimal(wantedQty.data,4) || scaledDecimal(c.value,4)!==scaledDecimal(wantedCost.data,4) || (t && wantedTotal && scaledDecimal(t.value,4)!==scaledDecimal(wantedTotal,4))) return 'the printed quantity and price are ambiguous or differ from the transcription.';
    matched=true;
  }
  return matched?null:'the printed quantity, unit cost and extended amount do not support the transcribed line.';
}

/** Check occurrences in their commercial role, never globally whitelist a number. */
export function purchasingAttestationReason(e:Evidence,text:string,complete:boolean,rasterPages:readonly number[]=[]):string|null {
  if (!complete || !text.trim()) return 'The text extraction does not cover the complete original.';
  const structured=text.trimStart().startsWith('{');
  let rest=norm(text);
  if (structured) {
    const [document,...appendix]=text.trim().split(/\r?\n/);
    let raw:unknown;
    try { raw=JSON.parse(document!); } catch { return 'The structured purchasing document could not be read in full.'; }
    // JSON.parse collapses duplicate keys. Reject a lossy parse, including a
    // later null overwriting an earlier printed charge in the same object.
    const compact=document!.replace(/"(?:\\.|[^"\\])*"|\s+/g,token=>token.startsWith('"')?token:'');
    const parsed=vendorPurchasingEvidenceSchema.safeParse(raw);
    if (!parsed.success || compact!==JSON.stringify(raw)) return 'The structured purchasing document contains an unknown, ambiguous or repeated field.';
    const expected=vendorPurchasingEvidenceSchema.parse(e);
    for (const key of Object.keys(expected) as (keyof Evidence)[]) {
      if (JSON.stringify(expected[key])!==JSON.stringify(parsed.data[key])) return `The structured document's ${key} differs from the transcription.`;
    }
    if (JSON.stringify(expected.otherSourceValues)!==JSON.stringify(parsed.data.otherSourceValues)) return 'The additional source values differ from the structured document.';
    const repeated=new Set([e.documentTitle,...e.lines.map(l=>l.excerpt)].filter((v):v is string=>!!v).map(norm));
    for (const extra of appendix.map(norm).filter(Boolean)) {
      if (repeated.delete(extra) || /^catalog [\w-]+ supplier reference$/.test(extra)) continue;
      const amount=/^(subtotal|total|tax|freight)\s*[:=]?\s*(?:usd\s*)?\$?\s*(\d[\d,.]*)$/.exec(extra);
      if (amount && numeric(e[amount[1] as 'subtotal'|'total'|'tax'|'freight'])===numeric(amount[2]!)) continue;
      return 'The structured document has additional text with an unmatched item, charge or amount.';
    }
    // The keyed fields are verified. Check the commercial content inside
    // each source excerpt as well, without treating field copies as new rows.
    rest=norm(parsed.data.lines.map(l=>l.excerpt).join('\n'));
  }
  const money=/(?:[$€£]\s*\d|\b\d[\d,]*\.\d+\b)/;
  const item=/\b(?:qty|quantity|sku)\s*[:#=]?\s*[\w-]*\d|\d\s+(?:items?|rolls?|cases?|sheets?|each|ea|cartons?|units?|pcs)\b|[@=]\s*\$?\s*\d|\b\d+\s+\d+\b/i;
  const charge=/\b(?:fees?|surcharges?|charges?|duty|duties|handling|adjustments?|levy|deposit|packaging|discount|credit(?! card\b))\s*[:=|]?\s*(?:usd\s*)?[$+-]?\s*\d/i;
  const numericField=(v:string)=>new RegExp(`(?<![\\w.,-])${rxLiteral(norm(v))}(?![\\w.,-])`);
  for (let i=0;i<e.lines.length;i++) {
    const line=e.lines[i]!;
    const row=norm(line.excerpt);
    if (!row || !rest.includes(row) || rest.indexOf(row)!==rest.lastIndexOf(row)) return `Line ${i+1} does not identify a unique item row in the original.`;
    if (!line.quantity || !line.unitCost) return `Line ${i+1} is missing its quantity or unit cost.`;
    const problem=lineAmountProblem(line,row);
    if (problem) return `Line ${i+1}: ${problem}`;
    if (charge.test(row) || /\b(?:subtotal|freight|tax|shipping|grand total)\s*[:=|]?\s*\$?\d/i.test(row)) return `Line ${i+1} includes a separate charge or total in its item excerpt.`;
    rest=rest.replace(row,' | ');
  }
  if (structured) return null;
  const consume=(label:string,amount:string|null,all=true)=>{
    if (!amount) return false;
    const pattern=new RegExp(`\\b(?:${label})\\s*[:=|]?\\s*(?:usd\\s*)?\\$?\\s*${rxLiteral(amount.replace(/^\s*\$\s*/,'').trim())}(?![\\d.,%]|\\s*%)`,all?'gi':'i');
    const prior=rest; rest=rest.replace(pattern,' | '); return prior!==rest;
  };
  for (const c of [...e.otherSourceValues ?? [],...e.otherCharges]) {
    if (checkpoint(c.description)) continue;
    if (!consume(rxLiteral(norm(c.description)),c.amount,false)) return 'An additional charge or source value does not match its printed label and amount.';
  }
  let beforeTax = false;
  for (const c of [...e.otherSourceValues ?? [],...e.otherCharges]) if (checkpoint(c.description)==='beforeTax') beforeTax = consume(rxLiteral(norm(c.description)),c.amount) || beforeTax;
  const subtotal=consume('(?:merchandise |items )?subtotal|merchandise total',e.subtotal ?? e.otherSourceValues?.find(c=>checkpoint(c.description)==='merchandise')?.amount ?? null);
  const freight=consume('(?:shipping\\s*/\\s*freight|shipping|freight|delivery)(?: total)?',e.freight);
  const tax=consume('(?<!before )(?<!excluding )(?<!without )(?<!pre-)(?:sales tax|tax|vat|gst|hst|pst)',e.tax);
  const total=consume('(?<!line )(?<!before tax )(?:grand |order )?total',e.total);
  const unmatched=/\b(total before tax|subtotal|total|tax|freight|shipping|delivery|vat|gst|hst|pst)\s*[:=|]?\s*(?:usd\s*)?[$+-]?\s*\d/i.exec(rest);
  if (unmatched) return missingPrintedAmount(unmatched[1]);
  if (e.tax && !tax) return 'The transcribed tax is not supported by a printed tax amount.';
  if (e.freight && !freight) return 'The transcribed freight is not supported by a printed shipping or freight amount.';
  if (charge.test(rest)) return 'The original lists an additional charge not accounted for in the transcription.';
  if (rasterPages.length) {
    const where=`PDF page${rasterPages.length===1?'':'s'} ${rasterPages.join(', ')}`;
    const gap=/\b(?:sales tax|tax|vat|gst|hst|pst|shipping|freight|surcharge|handling fee|grand total|amount due|balance due)\s*[:=|]/i.exec(rest);
    if(gap) return `Check ${gap[0]} in the original (${where} contains images). Its amount is not established by the selectable text.`;
    if (!subtotal || !(total || beforeTax)) return `The selectable text does not establish the merchandise and closing totals. Inspect ${where} for the missing amounts.`;
  }
  // Some sources print a header amount without a label. Consume only one such
  // occurrence per field, not every repetition of its value elsewhere.
  for (const v of [e.vendorName,e.invoiceRef,e.poNumber,e.documentDate,!subtotal && e.subtotal,!total && e.total]) if (v) rest=rest.replace(numericField(v),' ');
  rest=rest.replace(/\b(?:phone|tel(?:ephone)?|fax)\s*[:#]?\s*(?:\+?1[. -])?\(?\d{3}\)?[. -]\d{3}[. -]\d{4}(?![\d.])/gi,' ')
    .replace(/\b(?:credit card|card|visa|mastercard)\s*(?:(?:ending(?: in)?|number|no\.?)\s*)?[:#*x -]*(?:\d{4}(?:[ -]\d{4}){3}|\d{4,19})(?!\d)/gi,' ');
  if (item.test(rest)) return 'The original contains an item or quantity outside the transcribed item rows.';
  if (money.test(rest)) return 'The original contains a monetary amount outside the transcribed items and totals.';
  return null;
}

// Even an incompletely extracted PDF can positively establish a conflicting payable amount.
export function readablePdfDiscrepancy(e:Evidence,text:string):string|null {
  for (const match of Array.from(text.matchAll(/\b(grand total|order total|amount due|balance due|total|sales tax|tax|shipping|freight)\s*[:=|]?\s*(?:usd\s*)?\$?\s*(\d[\d,]*(?:\.\d+)?)(?![\w.,%]|\s*%)/gi))) {
    if (/\b(?:before|excluding|without|pre|merchandise|line|items|pre-tax|before tax)[\s-]+$/i.test(text.slice(0,match.index))) continue;
    const key = /tax/i.test(match[1]) ? 'tax' : /freight|shipping/i.test(match[1]) ? 'freight' : 'total';
    const actual=purchaseChargeAmount.safeParse(numeric(match[2])), proposed=purchaseChargeAmount.safeParse(numeric(e[key]));
    if (!actual.success || !proposed.success || actual.data!==proposed.data) return `The readable ${match[1]} amount differs from the transcription.`;
  }
  return null;
}
export function classifyVendorDocument(title: string | null): NonNullable<Selections["kind"]> | "unknown" {
  const estimate = /\b(?:estimated?|quotation|quote|checkout|shopping cart|pro[- ]?forma)\b/i.test(title ?? "");
  if (estimate) return "estimate";
  if (/\b(?:purchase|order)\s+confirmation\b/i.test(title ?? "")) return "order_confirmation";
  return /\b(?:invoice|sales receipt)\b/i.test(title ?? "") ? "final" : "unknown";
}
export function correctPurchasingReview(e: Evidence, prior: Selections, patch: Correction) {
  const effective = { ...e, ...patch.header, otherCharges: patch.otherCharges ?? e.otherCharges, lines: [...e.lines] };
  const selections: Selections = { ...prior, materials: { ...prior.materials } };
  if (patch.header?.currency !== undefined) {
    if (/^(?:USD|US\$)$/i.test(patch.header.currency?.trim() ?? '')) selections.staffConfirmedUsd=true;
    else delete selections.staffConfirmedUsd;
  }
  delete selections.separateFrom;
  if (patch.target) delete selections.targetPending;
  if (patch.header?.poNumber !== undefined) delete selections.unconfirmedPoNumber;
  if (patch.vendorChoice || patch.header?.vendorName !== undefined) { selections.materials = {}; delete selections.vendorChoice; delete selections.dismissedMaterials; delete selections.unitEvidence; }
  for (const key of ["kind", "vendorChoice", "target"] as const) if (patch[key] !== undefined) Object.assign(selections, { [key]: patch[key] });
  const touched = new Set<number>();
  for (const {index, changes, materialChoice} of patch.lines ?? []) {
    if (!effective.lines[index] || touched.has(index)) throw new Error("Select each existing line index at most once.");
    touched.add(index); effective.lines[index] = { ...effective.lines[index]!, ...changes };
    if (selections.unitEvidence?.[index] && (materialChoice !== undefined || Object.keys(changes).length)) {
      selections.unitEvidence = {...selections.unitEvidence}; delete selections.unitEvidence[index];
    }
    if (materialChoice === null || changes.vendorSku !== undefined || changes.description !== undefined) delete selections.materials[index];
    if (selections.dismissedMaterials && (changes.vendorSku !== undefined || changes.description !== undefined)) {
      selections.dismissedMaterials = {...selections.dismissedMaterials}; delete selections.dismissedMaterials[index];
    }
    if (materialChoice) selections.materials[index] = materialChoice;
  }
  return { effective, selections };
}
type Material = Pick<RollGeometryInput,'edgeWasteInPerSide'|'leadWasteFt'|'tailWasteFt'> & {id:string;name:string;vendorSku:string|null;purchaseUnit:string|null;sku:string|null;conversion?:string|null;minimum?:string|null;preferredVendorId?:string|null;type?:string|null;materialForm?:string|null;inventoryUnit?:string|null;width?:string|null;rollLengthFt?:string|null;skuMatch?:"internal"|"vendor"|"internal_and_vendor"|"other_vendor_candidate"};
export type Catalog = {
  currency(organizationId:string):Promise<string|null>;
  vendors(organizationId: string, name: string): Promise<{id:string; name:string}[]>;
  materials(organizationId:string,vendorId:string,sku:string|null,description:string|null,choice:string|null):Promise<Material[]>;
  orders(organizationId:string,vendorId:string,poNumber:string):Promise<{id:string;poNumber:string;version:number}[]>;
  similarOrders?(organizationId:string,vendorId:string,materialIds:string[],grandTotal:string):Promise<{poNumber:string}[]>;
};
export type PurchasingTarget = {kind:"existing";purchaseOrderId:string;expectedVersion:number} | {kind:"draft";data:import('@shared/schema').VendorDocumentDraft};
export type ReviewedMaterial = {id:string;purchaseUnit:string|null;inventoryUnit:string|null;conversion:string|null;minimum:string|null;preferredVendorId:string|null};

// Physical dimensions only. Quantities, prices and inventory conversions never use these factors.
const lengthUnit = String.raw`(?:inches|inch|in|feet|foot|ft|yards?|yds?|["\u2033\u201d'\u2032\u2019])`;
const dimension = String.raw`(\d+(?:\.\d+)?)\s*(${lengthUnit})`;
const sizePair = new RegExp(String.raw`(?<![\w./,+\-])${dimension}\s*(?:x|\u00d7|by)\s*${dimension}(?![\w/])`, "ig");
const leftoverSize = new RegExp(String.raw`\d\s*(?:${lengthUnit}|mm|cm|m|(?:milli|centi)?met(?:er|re)s?)\b|\d\s*["'\u2032\u2033\u2019\u201d]|\d(?:\s*[a-z]+)?\s*(?:x|by)\s*\d|\u00d7|\b(?:width|length|wide|long)\b`, "i");

function sameLength(source:string, unit:string, native:string|null|undefined, nativeFactor:number) {
  if (!native || !/^\d+(?:\.\d+)?$/.test(native)) return false;
  const factor = /^(?:f|['\u2032\u2019])/i.test(unit) ? 12 : /^(?:y)/i.test(unit) ? 36 : 1;
  const scale = Math.max(source.split(".")[1]?.length ?? 0, native.split(".")[1]?.length ?? 0);
  const integer = (text:string) => { const [whole, fraction=""] = text.split("."); return BigInt(whole + fraction.padEnd(scale,"0")); };
  return integer(source) > BigInt(0) && integer(source)*BigInt(factor) === integer(native)*BigInt(nativeFactor);
}

const rollConflict = "confirm the source dimensions and packaging against the native material; no inferred conversion.";
const rxLiteral=(v:string)=>v.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const rowToken=(pattern:string)=>new RegExp(`(?<![\\w./+\\-])${pattern}(?![\\w./+\\-])`,'i');
const packagingConflict=/\b(?:rolls|(?:multi[- ]?)?packs?|packages?|cases?|boxes|box|cartons?|bundles?|sets?|kits?|sheets?|pairs?|double|twin|half|partial|sample|not|multiples?)\b|\d\s*[- ]?pk\b|\b(?:[2-9]\d*|\d{2,}|two|three|multi)-roll\b/i;
function sourceCapacity(text:string,unit:string,m:Material) {
  const inventory=normalizeMaterialUnit(m.inventoryUnit);
  if (!inventory || !unit) return [];
  return Array.from(text.matchAll(new RegExp(`(?<![\\w./-])(\\d+(?:\\.\\d+)?)\\s+([\\w]+)\\s*(?:per|/)\\s*${rxLiteral(unit)}(?![\\w/-])`,'ig')))
    .filter(([, ,label])=>(normalizeMaterialUnit(label) ?? normalizeMaterialUnit(label!.replace(/s$/i,'')))===inventory);
}
function purchaseUnitProblem(l:Evidence["lines"][number], m:Material|null) {
  const expected = normalizeMaterialPurchaseUnit(m?.purchaseUnit), unit = norm(l.unit ?? "");
  const unknown = "confirm the native purchase unit; no inferred conversion.";
  const conflict = rollConflict;
  const texts = [l.description ?? "", l.excerpt];
  if (!m) return unknown;
  const inventory=normalizeMaterialUnit(m.inventoryUnit);
  // Contents can contradict a proposed basis even without a printed denominator.
  // They do not by themselves prove how many containers the supplier priced.
  const contents=Array.from(l.excerpt.matchAll(/\bcontains\s+(\d+(?:\.\d+)?)\s*([a-z_]+)\b/ig)).filter(([, ,label])=>
    !!inventory && (normalizeMaterialUnit(label) ?? normalizeMaterialUnit(label!.replace(/s$/i,'')))===inventory);
  const capacities=[...sourceCapacity(l.excerpt,unit,m),...contents];
  if (capacities.some(c=>!positiveConversion(m.conversion) || !positiveConversion(c[1]) || scaledDecimal(c[1]!,6)!==scaledDecimal(m.conversion!,6)) ||
      capacities.length && /\b(?:not|except|excluding|instead|or|either)\b/i.test(l.excerpt)) return conflict;
  if (expected !== "roll" && norm(m.type ?? "") !== "roll" && norm(m.materialForm ?? "") !== "roll") {
    if (texts.some(t=>/\b(?:one|1|single)[ -]roll\b/i.test(t))) return conflict;
    return expected && expected === normalizeMaterialPurchaseUnit(unit) ? null : unknown;
  }
  for (const text of texts) {
    // A valid pair cannot cancel a second, partial, approximate or unsupported size.
    const pairs = Array.from(text.matchAll(sizePair));
    const residual = text.replace(sizePair," #SIZE# ");
    if (leftoverSize.test(residual) || (pairs.length && /(?:[~\u2248<>]|\b(?:approx(?:imately)?\.?|about|nominal|up to|between|over|under|at least|or|to)\s*|\d\s*(?:[-/x]|by)\s*)\s*#SIZE#|#SIZE#\s*(?:[x/\u00d7\u00b1]|to\b|or\b|approx\b|[-+]\s*\d)/i.test(residual))) return conflict;
    if (pairs.some(([,w,wu,h,hu])=>!sameLength(w,wu,m.width,1) || !sameLength(h,hu,m.rollLengthFt,12))) return conflict;
  }
  // Plural and grouped packaging cannot establish that one purchased item is one roll.
  if (texts.some(t=>packagingConflict.test(t) || /\broll\s*(?:per|\/)\s*\d/i.test(t))) return conflict;
  if ((m.type && norm(m.type) !== "roll") || (m.materialForm && norm(m.materialForm) !== "roll")) return conflict;
  if (/^(?:each|ea|item)$/.test(unit) && texts.some(t=>/\b(?:[2-9]\d*|\d{2,}|two|three|four|multi)[ -]roll\b|\b(?:no|without|except|excluding|instead|or|either)\b/i.test(t))) return conflict;
  if (expected && normalizeMaterialPurchaseUnit(unit) === expected) return null;
  return unknown;
}

/** Ground the narrow missing-tax policy in the complete original, independently
 * of any proposed zero or staff edits. A repeated before-tax total is not tax. */
export function supportsProvisionalTax(source:Evidence, text:string) {
  if (source.tax !== null || classifyVendorDocument(source.documentTitle) !== 'order_confirmation' || !source.freight ||
      !verifyPurchasingEvidence(source,text) || purchasingAttestationReason(source,text,true)!==null) return false;
  let rest = norm(text);
  // Never hide contrary financial language inside an excerpt or a charge label.
  if (/\b(?:tax\w*|vat|gst|hst|pst|invoice|receipt|paid|charged|collected|settled|captured|payment received|balance due|amount due|final|discount|rebate|credit(?! card\b)|tbd|unknown|pending|to be determined|surcharges?)\b|%/i.test(rest.replace(/\btotal before tax\b/g,''))) return false;
  // Attestation already reconciled each amount on its unique row. Remove rows
  // before matching headers so an item's /total never consumes a header field.
  const spans:string[]=[];
  for (const line of source.lines) {
    const printed=norm(line.excerpt);
    if (!line.lineTotal || !rest.includes(printed) || /\b(?:fees?|charges?|duty|duties|handling|adjustments?|levy|deposit|subtotal|freight|shipping)\b/i.test(printed)) return false;
    const marker=`\u0000${spans.length}\u0000`;
    if(rest.includes(marker)) return false;
    rest=rest.replace(printed,()=>marker); spans.push(marker);
  }
  function consume(label:string, printed:string|null) {
    if (!printed) return false;
    const amount=rxLiteral(printed.replace(/^\s*\$\s*/, '').trim());
    const pattern=new RegExp(`\\b(?:${label})\\s*[:=|]?\\s*(?:usd\\s*)?\\$?\\s*${amount}(?![\\d.,%])`,'gi');
    const prior=rest; rest=rest.replace(pattern,' '); return prior!==rest;
  }
  // Match long labels first so a bare "total" cannot consume a checkpoint.
  for (const c of [...(source.otherSourceValues ?? []), ...source.otherCharges]) {
    if (!consume(rxLiteral(norm(c.description)),c.amount)) return false;
  }
  if (source.subtotal && !consume('(?:merchandise\\s+|items\\s+)?subtotal|merchandise total',source.subtotal) &&
      !source.otherSourceValues?.some(c=>checkpoint(c.description)==='merchandise' && c.amount===source.subtotal)) return false;
  if (!consume('shipping(?: total)?|freight(?: total)?',source.freight) &&
      !source.otherSourceValues?.some(c=>checkpoint(c.description)==='freight' && c.amount===source.freight)) return false;
  if (source.total && !consume('(?:grand |order )?total',source.total)) return false;
  if (/\b(?:fees?|charges?|duty|duties|handling|adjustments?|levy|deposit|total|subtotal|freight collect|billed|bill later|added at checkout)\b|[$%]/i.test(rest)) return false;
  // Attestation accounts for monetary amounts. In the footer an unclassified
  // whole number can also be a price, even without a currency sign.
  const end=Math.max(...spans.map(marker=>rest.indexOf(marker)+marker.length));
  const footer=rest.slice(end).replace(/\b(?:pdf )?page \d+(?:\s*(?:of|\/)\s*\d+)?\b/g,' ');
  const residual=footer
    .replace(/\b(?:tracking|account|card)(?:\s+(?:number|ending in))?\s*[:#]?\s*\**\s*\d+\b/g,' ')
    .replace(/\b(?:visa|mastercard)\s*\*+\s*\d{4}\b/g,' ')
    .replace(/\bphone\s*:\s*\d{3}[.-]\d{3}[.-]\d{4}\b/g,' ')
    .replace(/\b\d+(?=\s+(?:[a-z.'-]+\s+){1,5}(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr)\b)/g,' ')
    .replace(/\b(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr)\.?[ ,]+(?:[a-z.'-]+[ ,]+){1,5}[a-z]{2}\s+\d{5}(?:-\d{4})?\b/g,' ');
  return !/\b\d+\b/.test(residual);
}

export type PurchasingUnitQuestion = {
  lineIndex:number; materialId:string; materialName:string; supplierUnit:string|null; purchaseUnit:string|null;
  nativePoUnit:ReturnType<typeof normalizeMaterialPurchaseUnit>; materialForm:string|null; inventoryUnit:string|null; conversion:string|null;
  width:string|null; rollLengthFt:string|null; factsFingerprint:string; canConfirm:boolean;
};
type UnitAnswer = {nativePoUnit:NonNullable<PurchasingUnitQuestion['nativePoUnit']>; purchaseUnitsPerItem?:1; rollsPerItem?:1; inventoryUnitsPerPurchaseUnit:string};
type PurchasingUnitEvidence = UnitAnswer & {lineIndex:number;materialId:string;factsFingerprint:string};

function positiveConversion(text:string|null|undefined):text is string {
  return typeof text === 'string' && /^\d{1,8}(?:\.\d{1,6})?$/.test(text) && scaledDecimal(text,6)>BigInt(0);
}

/** Resolve verbatim fragments inside a unique source item, not anywhere in the file.
 * Detached detail rows need their own SKU anchor; commercial amounts must be on the item. */
function citedFacts(e:Evidence,p:ModelProposal,m:Material,original:string|undefined,attachment:string|undefined) {
  const l=e.lines[p.lineIndex];
  if (!original || !l?.vendorSku || !l.description || !l.unit || !l.lineTotal || p.sourceAttachmentId!==attachment || p.materialId!==m.id ||
      p.purchaseUnit!==m.purchaseUnit || p.quantity!==l.quantity || p.unitCost!==l.unitCost) return null;
  const start=original.indexOf(l.excerpt), end=start+l.excerpt.length;
  if (start<0 || original.indexOf(l.excerpt,start+1)>=0 || (start && /\S/.test(original[start-1]!)) || (end<original.length && /\S/.test(original[end]!))) return null;
  // Extractors can flatten columns or pages. Bind by unique source span and SKU,
  // not physical newlines. Context outside the cited span is checked below.
  if (e.lines.some((other,i)=>i!==p.lineIndex && (contains(other.excerpt,l.vendorSku!) || other.vendorSku && contains(l.excerpt,other.vendorSku)))) return null;
  const references:{quote:string;offset:number}[]=[], detail=new Set<string>();
  for (const {quote} of p.references) {
    if (!quote.trim() || references.some(r=>r.quote===quote)) return null;
    let at=l.excerpt.indexOf(quote);
    if (at>=0) { if (l.excerpt.indexOf(quote,at+1)>=0) return null; at+=start; }
    else {
      at=original.indexOf(quote);
      if (at<0 || original.indexOf(quote,at+1)>=0 || /[\r\n]/.test(quote)) return null;
      const next=original.indexOf('\n',at), row=original.slice(original.lastIndexOf('\n',at-1)+1,next<0?original.length:next);
      if (!contains(row,l.vendorSku) || e.lines.some((other,i)=>i!==p.lineIndex && other.vendorSku && contains(row,other.vendorSku))) return null;
      detail.add(row);
    }
    references.push({quote,offset:at});
  }
  // Mask everything outside the cited spans, preserving order and boundaries.
  const cited=l.excerpt.split('').map((c,i)=>references.some(r=>start+i>=r.offset && start+i<r.offset+r.quote.length)?c:/[\w./+\-]/.test(c)?'X':/\s/.test(c)?c:'\u0000').join('');
  if (!contains(cited,l.vendorSku) || !contains(cited,l.description)) return null;
  if (!contains(cited,l.unit) || lineAmountProblem(l,cited) || lineAmountProblem(l,l.excerpt)) return null;
  const outside=e.lines.reduce((text,line)=>text.replace(line.excerpt,'\n'),original);
  for (const row of outside.split(/\r?\n/)) {
    if (contains(row,l.vendorSku)) detail.add(row);
    else if (m.materialForm==='roll' && (packagingConflict.test(row) && /\brolls?\b/i.test(row) || Array.from(row.matchAll(sizePair)).length)) return null;
    else if (sourceCapacity(row,l.unit,m).length) detail.add(row);
  }
  const context=[l.excerpt,...Array.from(detail)].join('\n'), quotes=references.map(r=>r.quote).join('\n');
  const roll=m.materialForm==='roll';
  if (purchaseUnitProblem({...l,excerpt:context},m)===rollConflict) return null;
  // Sheet height and other non-roll dimensions are not in this catalog view.
  if (!roll && (Array.from(context.matchAll(sizePair)).length || leftoverSize.test(context))) return null;
  if (roll && !Array.from(quotes.matchAll(sizePair)).some(([,w,wu,h,hu])=>sameLength(w,wu,m.width,1) && sameLength(h,hu,m.rollLengthFt,12))) return null;
  const sourceUnit=normalizeMaterialPurchaseUnit(l.unit), nativeUnit=normalizeMaterialPurchaseUnit(m.purchaseUnit);
  if (roll && !/^\d+(?:\.0+)?$/.test(p.quantity)) return null;
  if (sourceUnit!==nativeUnit) {
    // A count of this exact, dimensioned catalog item leaves the numbers intact.
    // Other labels need the actual purchase basis cited, not just a model assertion.
    const countOfCatalogItem=(nativeUnit==='each' || nativeUnit===m.materialForm) && (sourceUnit==='each' || norm(l.unit)==='item');
    if (!countOfCatalogItem) {
      // An otherwise unknown unit needs a one-to-one statement on the cited
      // item, not merely a mention of the material form somewhere in the file.
      const basis=(roll && nativeUnit==='each' ? m.materialForm : nativeUnit);
      const counts=sourceCapacity(context,l.unit,m);
      if (counts.length) {
        if (!counts.every(c=>references.some(r=>r.quote.includes(c[0])))) return null;
      } else {
        if (!basis || sourceUnit) return null;
        const ratio=rowToken(`(?:1|one|single)\\s+(?:full\\s+)?${rxLiteral(basis)}\\s*(?:per|/)\\s*${rxLiteral(l.unit)}`);
        if (!references.some(r=>ratio.test(r.quote))) return null;
      }
    }
  }
  return references;
}

export function confirmPurchasingUnit(q:PurchasingUnitQuestion, answer:UnitAnswer):PurchasingUnitEvidence {
  if (!q.canConfirm || !q.nativePoUnit || answer.nativePoUnit !== q.nativePoUnit || (answer.purchaseUnitsPerItem ?? (q.materialForm==='roll' ? answer.rollsPerItem : null)) !== 1 ||
      !positiveConversion(answer.inventoryUnitsPerPurchaseUnit) || !positiveConversion(q.conversion) ||
      scaledDecimal(answer.inventoryUnitsPerPurchaseUnit,6)!==scaledDecimal(q.conversion,6)) throw new Error("Unit confirmation does not match the native material terms.");
  return {lineIndex:q.lineIndex,materialId:q.materialId,factsFingerprint:q.factsFingerprint,nativePoUnit:q.nativePoUnit,
    purchaseUnitsPerItem:1,...(q.materialForm==='roll' && {rollsPerItem:1 as const}),inventoryUnitsPerPurchaseUnit:answer.inventoryUnitsPerPurchaseUnit};
}

function unitQuestion(org:string, vendorId:string, sourceId:string|undefined, lineIndex:number, l:Evidence['lines'][number], m:Material, problem:string|null) {
  const label = normalizeMaterialPurchaseUnit(m.purchaseUnit);
  const facts = {lineIndex,materialId:m.id,materialName:m.name,supplierUnit:l.unit,purchaseUnit:m.purchaseUnit,
    nativePoUnit:label,materialForm:m.materialForm ?? null,inventoryUnit:m.inventoryUnit ?? null,
    conversion:m.conversion ?? null,width:m.width ?? null,rollLengthFt:m.rollLengthFt ?? null} as const;
  // Explicit field order is stable after PostgreSQL jsonb reorders the source line's keys.
  const subject = [org,vendorId,sourceId,lineIndex,l.description,l.vendorSku,l.unit,l.quantity,l.unitCost,l.lineTotal,l.excerpt,
    m.sku,m.vendorSku,m.preferredVendorId,m.minimum,m.type,facts];
  const inventory = normalizeMaterialUnit(facts.inventoryUnit);
  // One printed/native roll counted in eaches does not require area or length.
  const directCount=inventory==='each' && label==='roll' && normalizeMaterialPurchaseUnit(l.unit)==='roll' && !m.width && !m.rollLengthFt;
  const fullRoll = directCount ? 1 : grossInventoryPerRoll(m, inventory);
  const roll=[m.type,m.materialForm,m.purchaseUnit].some(v=>norm(v ?? '')==='roll');
  const fitsCapacity = positiveConversion(facts.conversion) && (!roll || facts.materialForm==='roll' && (label==='roll'||label==='each') && fullRoll!==null && Number(facts.conversion)===fullRoll);
  const canConfirm = !!sourceId && !!l.unit && !!inventory && problem!==rollConflict && !!label && fitsCapacity;
  return {question:{...facts,canConfirm,factsFingerprint:createHash('sha256').update(JSON.stringify(subject)).digest('hex')}, fitsCapacity};
}

export function purchasingMaterialCandidate(line:Evidence["lines"][number], m:Material, vendorId?:string):PurchasingMaterialSelection["lines"][number]["candidates"][number] {
  const dimensions = m.width || m.rollLengthFt ? `; width ${m.width ?? "unknown"} in; roll length ${m.rollLengthFt ?? "unknown"} ft` : "";
  const supplier = !m.preferredVendorId ? "no preferred vendor" : m.preferredVendorId === vendorId ? "preferred vendor matches" : "different preferred vendor";
  const label = `${m.name}; internal SKU: ${m.sku ?? "none"}; vendor SKU: ${m.vendorSku ?? "none"}; ${supplier}; purchase unit: ${m.purchaseUnit ?? "not configured"}${dimensions}`;
  return {materialId:m.id,label:label.slice(0,1000),dimensionConflict:purchaseUnitProblem(line,m)===rollConflict};
}

export function printedForeignCurrency(value:string|null) {
  const code=value?.trim();
  return code && !/^(?:USD|US\$|\$)$/i.test(code) ? code : null;
}
// The transcription can omit an explicit currency next to an amount. Do not
// default those amounts based on the tenant merely because its header is null.
const currencyCodes=new Set((Intl as typeof Intl & {supportedValuesOf(key:'currency'):string[]}).supportedValuesOf('currency'));
export function currencyInOriginalText(text:string):string|null {
  const symbol=text.match(/\b(?:CA|AU|NZ|HK|SG|MX|NT|C|A)\$|[€£¥₹₩₽₫₺₱฿₪]/i);
  if (symbol) return symbol[0];
  const candidates=/\b([a-z]{3})\b/ig;
  const standalone = new Set(text.split(/\r?\n/).map(line=>line.trim()).filter(line=>/^[A-Z]{3}$/.test(line)));
  let usd = /\bUS\$\s*\d|(?:^|\s)USD(?=\s*$)/im.test(text);
  let match:RegExpExecArray|null;
  while ((match=candidates.exec(text))!==null) {
    const code=match[1]!.toUpperCase();
    if (!currencyCodes.has(code)) continue;
    // A catalog SKU or ordinary word (e.g. ALL) alone isn't a currency declaration.
    const prefix=text.slice(Math.max(0,match.index!-64),match.index);
    if (/"currency"\s*:\s*"$/i.test(prefix) || /\b(?:currency|amounts? in|prices? in)\s*[:=]?\s*$/i.test(prefix) ||
        (/\b(?:currency|amounts? in|prices? in)\s*[:=]?\s*[^\r\n()]{1,40}\(\s*$/i.test(prefix) && /^\s*\)/.test(text.slice(match.index+3))) ||
        /^\s*[$\d]/.test(text.slice(match.index+3,match.index+20)) || /\d\s*$/.test(text.slice(Math.max(0,match.index-20),match.index)) || standalone.has(code)) {
      if(code!=='USD') return code;
      usd=true;
    }
  }
  return usd ? 'USD' : /\$\s*\d/.test(text) ? '$' : null;
}
function draftCurrency(tenant:string|null, printed:string|null, reviewed:string|null, nonUsd:boolean, staffConfirmedUsd=false) {
  const tenantLabel=tenant===null ? 'USD (system default; no tenant currency configured)' : `${tenant} (tenant setting)`;
  const explicit=printedForeignCurrency(printed) ?? printedForeignCurrency(reviewed);
  const blocked=nonUsd || !!explicit || (tenant!==null && tenant!=='USD');
  const basis=blocked ? 'Not applied' : /^(?:USD|US\$)$/i.test(printed?.trim() ?? '') ? 'USD (printed on document)' : staffConfirmedUsd ? 'USD (staff confirmation)' : tenant===null ? 'USD (system default)' : 'USD (organization default)';
  const label=`${basis.replace(/^USD \((organization|system) default\)$/,'USD from $1 default')}. Document: ${printed ?? 'not printed'}; organization: ${tenantLabel}.${explicit && explicit!==printed ? ` Transcribed currency: ${explicit}.` : ''}${nonUsd ? ' Staff reported non-USD.' : ''}`;
  const blocker=blocked ? `${label} Native draft POs support USD only. No amounts were converted. Review the original against an existing PO instead.` : null;
  return {tenant,printed,basis,label,blocker};
}
export async function resolvePurchasingReview(org: string,e: Evidence,s: Selections,catalog: Catalog,sourceAttachmentId?:string,printed:string|null=null,nonUsd=false,originalText?:string,proposals:ModelProposal[]=[],provisionalSource=false) {
  const blockers: string[] = [], matches: string[] = [];
  const missingMaterialLines: number[] = [];
  const materialChoices:PurchasingMaterialSelection["lines"] = [];
  const unitQuestions:PurchasingUnitQuestion[] = [];
  const semanticUnitEvidence:{lineIndex:number;materialId:string;factsFingerprint:string;sourceAttachmentId:string;references:{quote:string;offset:number}[]}[]=[];
  const catalogLines:{lineIndex:number;candidates:Material[]}[]=[];
  const kind = s.kind ?? classifyVendorDocument(e.documentTitle);
  const reviewedMaterials:ReviewedMaterial[]=[];
  const needsReference = kind === "final" || kind === "order_confirmation";
  if (needsReference && !e.invoiceRef) blockers.push(kind === "order_confirmation" ? "Confirm the vendor order confirmation reference." : "Confirm the final vendor document reference.");
  if (kind === "unknown") blockers.push("Is this an estimate, a vendor order confirmation, or a final invoice?");
  const vendors = await catalog.vendors(org,s.vendorChoice ?? e.vendorName ?? "");
  const vendor = vendors.length === 1 ? vendors[0] : null;
  if (!vendor) blockers.push("Identify one active native vendor" + (vendors.length ? `: ${vendors.map(v => `${v.name} (${v.id})`).join(", ")}` : "."));
  const lines: InsertPurchaseOrder["lineItems"] = [];
  const sourceLines: { lineTotal: string }[] = [];
  const outsideItems=originalText && e.lines.reduce((text,line)=>text.replace(line.excerpt,'\n'),originalText);
  const poNumber = s.unconfirmedPoNumber ? null : e.poNumber;
  const destination = s.target ?? (poNumber ? "existing" : "draft");
  const currency=destination==='draft' ? draftCurrency(await catalog.currency(org),printed,e.currency,nonUsd,s.staffConfirmedUsd) : null;
  const targetPending = !s.target && (!!s.targetPending || (!poNumber && (needsReference || s.unconfirmedPoNumber === true)));
  if (targetPending) blockers.push("Does this document belong to an existing PO or should a new draft PO be prepared?");
  let candidateNumbers: string[] = [];
  let target: PurchasingTarget | null = null;
  if (destination === "existing") {
    const orders = vendor && poNumber ? await catalog.orders(org,vendor.id,poNumber) : [];
    if (orders.length === 1) target = {kind:"existing",purchaseOrderId:orders[0]!.id,expectedVersion:orders[0]!.version};
    else blockers.push("Identify the exact PO number for this vendor or explicitly choose a new draft.");
  }
  for (let i=0;i<e.lines.length;i++) {
    const l=e.lines[i]!;
    const prefix = `Line ${i+1}`;
    const selected = s.materials[i], dismissed = s.dismissedMaterials?.[i] ?? [];
    const rows = vendor ? await catalog.materials(org,vendor.id,l.vendorSku,l.description,selected ?? null) : [];
    const candidates = rows.filter(row=>!dismissed.includes(row.id));
    if (destination==='draft') catalogLines.push({lineIndex:i,candidates:candidates.slice(0,12)});
    // Dismissing an identity is never approval of the sole remaining row.
    const unique = rows.length === 1 && candidates.length === 1 ? candidates[0] : null;
    const m = unique && (selected || (!dismissed.length && unique.skuMatch !== "other_vendor_candidate")) ? unique : null;
    if (!m && destination === "existing") { matches.push(`${prefix}: no unique material match (original evidence only)`); continue; }
    if (vendor && rows.length === 0) missingMaterialLines.push(i);
    if (vendor && destination === "draft" && (!m || purchaseUnitProblem(l,m)===rollConflict)) {
      materialChoices.push({lineIndex:i,candidates:candidates.slice(0,12).map(c=>purchasingMaterialCandidate(l,c,vendor.id))});
    }
    if (!m) blockers.push(`${prefix}: identify one existing material${candidates.length ? `: ${candidates.map(c=>c.sku ? `${c.name} (${c.sku})` : c.name).join(", ")}` : "; no unique vendor match"}.`);
    else {
      matches.push(`${prefix}: ${m.name}${m.sku ? ` (${m.sku})` : ""}; purchase unit ${m.purchaseUnit ?? "not configured"}; inventory units per purchase unit ${m.conversion ?? "not configured"}${s.materials[i] ? "; selected by staff" : ""}`);
      if(!reviewedMaterials.some(r=>r.id===m.id)) reviewedMaterials.push({id:m.id,purchaseUnit:m.purchaseUnit,inventoryUnit:m.inventoryUnit ?? null,conversion:m.conversion ?? null,minimum:m.minimum ?? null,preferredVendorId:m.preferredVendorId ?? null});
    }
    if (destination === "existing") continue; // Evidence only; never rewrite existing PO values.
    if (m && typeof normalizeMaterialUnit(m.inventoryUnit)!=='string') blockers.push(`${prefix}: configure a valid native inventory unit before preparing a material-backed draft.`);
    let unitProblem = purchaseUnitProblem(l,m);
    // An unassigned length per supplier unit is not a price, even if its
    // numeric value also appears in a cited amount. It can veto, never prove.
    if (outsideItems && l.unit && m?.materialForm==='roll') {
      const perUnit=new RegExp(`${dimension}\\s*(?:per|/)\\s*${rxLiteral(l.unit)}(?![\\w/-])`,'ig');
      if (Array.from(outsideItems.matchAll(perUnit)).some(([,n,u])=>!sameLength(n!,u!,m.rollLengthFt,12))) unitProblem=rollConflict;
    }
    const declined=!!m && s.unitInterpretationDeclined?.[i]===m.id;
    if (declined) unitProblem ??= 'staff declined this unit interpretation; confirm the purchase terms for this material.';
    const proposal=proposals.find(p=>p.lineIndex===i);
    const units = m && vendor && unitQuestion(org,vendor.id,sourceAttachmentId,i,l,m,unitProblem);
    const q = units?.question;
    const qty = purchaseQuantity.safeParse(numeric(l.quantity)), cost = purchaseUnitCost.safeParse(numeric(l.unitCost));
    if (units && q && (unitProblem || !units.fitsCapacity || (m.materialForm==='roll' && q.nativePoUnit==='each') || proposal)) {
      const saved = s.unitEvidence?.[i];
      let confirmed = false;
      if (!declined && saved && saved.factsFingerprint===q.factsFingerprint && saved.materialId===q.materialId && saved.lineIndex===i) {
        try { confirmPurchasingUnit(q,saved); confirmed=true; } catch { /* Stale or invalid evidence cannot resolve a line. */ }
      }
      if (confirmed) { unitProblem=null; matches.push(`${prefix}: staff confirmed 1 supplier ${q.supplierUnit} is 1 native ${q.nativePoUnit}; ${q.conversion} ${q.inventoryUnit} per purchase unit.`); }
      else {
        let references:ReturnType<typeof citedFacts>=null;
        if (!declined && proposal && q.canConfirm && qty.success && cost.success && l.lineTotal && m && vendor && l.vendorSku &&
            (norm(l.vendorSku)===norm(m.sku ?? '') || (vendor.id===m.preferredVendorId && norm(l.vendorSku)===norm(m.vendorSku ?? '')))) {
          const exact=selected ? await catalog.materials(org,vendor.id,l.vendorSku,l.description,null) : rows;
          if (exact.length===1 && exact[0]?.id===m.id) references=citedFacts(e,proposal,m,originalText,sourceAttachmentId);
        }
        if (references && sourceAttachmentId) {
          semanticUnitEvidence.push({lineIndex:i,materialId:q.materialId,factsFingerprint:q.factsFingerprint,sourceAttachmentId,references}); unitProblem=null;
          matches.push(`${prefix}: source-backed supplier ${q.supplierUnit}; native PO unit ${q.nativePoUnit}; ${q.conversion} ${q.inventoryUnit} per purchase unit. Cited: ${references.map(r=>r.quote).join(' | ')}`);
        } else { unitQuestions.push(q); unitProblem ??= 'confirm supplier packaging and configured native purchase terms.'; }
      }
    }
    if (unitProblem) blockers.push(`${prefix}: ${unitProblem}`);
    if (!qty.success || !cost.success || !l.description) blockers.push(`${prefix}: supply description, purchase quantity and unit cost.`);
    else {
      const total = purchaseLineTotal(qty.data,cost.data);
      sourceLines.push({ lineTotal: total });
      if ((m && (scaledDecimal(qty.data,6)<scaledDecimal(m.minimum ?? "1",6) || !positiveConversion(m.conversion))) || scaledDecimal(total,4)>BigInt("9999999999")) blockers.push(`${prefix}: native purchase minimum, conversion or line limit is not satisfied.`);
      if (l.lineTotal !== null && (!/^\d{1,8}(\.\d{1,4})?$/.test(numeric(l.lineTotal) ?? "") || scaledDecimal(numeric(l.lineTotal)!,4) !== scaledDecimal(total,4))) blockers.push(`${prefix}: extended cost differs from quantity times unit cost.`);
      if (m) lines.push({materialId:m.id,description:l.description,quantityOrdered:qty.data,unitCost:cost.data,vendorSku:l.vendorSku});
    }
  }
  if (destination === "draft") {
    if(e.otherCharges.some(c=>/\b(?:discounts?|coupons?|credits?|rebates?)\b/i.test(c.description))) blockers.push("Source discounts or credits cannot be mapped to a native draft without changing their meaning. Use an existing PO association or review these values natively.");
    const date = purchaseDate.safeParse(e.documentDate === null ? s.defaultIssueDate : e.documentDate);
    if (!date.success) blockers.push("Supply the PO issue date as YYYY-MM-DD.");
    if (currency?.blocker) blockers.push(currency.blocker);
    const freight = purchaseChargeAmount.safeParse(numeric(e.freight));
    const charges: NonNullable<InsertPurchaseOrder["otherCharges"]> = [];
    const extraCharges = e.otherCharges.filter(c=>checkpoint(c.description) !== "freight");
    for (const c of extraCharges) { const amount = purchaseChargeAmount.safeParse(numeric(c.amount));
      if (checkpoint(c.description)) blockers.push(`A printed total (${c.description}) cannot be added as a PO charge. Review its classification.`);
      else if (/\b(?:freight|shipping)\b/i.test(c.description)) blockers.push(`Review whether ${c.description} is included in freight. It was not added to the draft.`);
      else if (!amount.success || c.description.length > 150) blockers.push(`Review other charge: ${c.description}.`);
      else charges.push({description:c.description,amount:amount.data,allocatable:true}); }
    // Printed checkpoints validate native amounts; they never become PO charges.
    const allLines = sourceLines.length === e.lines.length;
    const totals = checkpointTotals(sourceLines,allLines,freight.success ? freight.data : null,charges.length === extraCharges.length ? charges : null);
    const { merchandise, beforeTax } = totals;
    const printedTotal = e.total ?? e.otherSourceValues?.find(v => checkpoint(v.description) === 'beforeTax')?.amount;
    const checkpointAmount = printedTotal && purchaseChargeAmount.safeParse(numeric(printedTotal));
    const provisional = provisionalSource && kind === 'order_confirmation' && e.tax === null && s.target === 'draft' && beforeTax !== null &&
      !!checkpointAmount && checkpointAmount.success && scaledDecimal(checkpointAmount.data,2) === scaledDecimal(beforeTax,2);
    const tax = purchaseChargeAmount.safeParse(provisional ? '0.00' : numeric(e.tax));
    if (!tax.success || !freight.success) blockers.push(`Confirm ${[!tax.success && "tax", !freight.success && "freight"].filter(Boolean).join(" and ")}, including explicit zero when none. Missing is not zero.`);
    const grand = allLines && tax.success && freight.success && charges.length === extraCharges.length
      ? purchaseTotals(sourceLines, tax.data, freight.data, charges).grandTotal : null;
    for (const [printed, expected] of [[e.subtotal, merchandise], [e.total, grand]]) {
      if (printed !== null && (!purchaseChargeAmount.safeParse(numeric(printed)).success ||
        (expected !== null && scaledDecimal(numeric(printed)!,2) !== scaledDecimal(expected,2)))) {
        blockers.push("Source totals do not reconcile with native PO totals.");
      }
    }
    for (const value of [...(e.otherSourceValues ?? []), ...e.otherCharges.filter(c=>checkpoint(c.description) === "freight")]) {
      const kind = checkpoint(value.description);
      if (!kind) {
        blockers.push(`Review unmapped source value: ${value.description}. It was not added to the draft.`);
        continue;
      }
      const expected = totals[kind];
      if (!checkpointMatches(value.amount,expected)) {
        blockers.push(`Cannot reconcile ${value.description} (${value.amount ?? "amount missing"})${expected !== null ? ` with native amount ${expected}` : " until its component amounts are established"}.`);
      }
    }
    if (date.success && tax.success && freight.success && vendor && lines.length === e.lines.length) {
      const candidates = grand !== null && catalog.similarOrders ? await catalog.similarOrders(org,vendor.id,lines.flatMap(l=>l.materialId ? [l.materialId] : []),grand) : [];
      const exact = poNumber ? await catalog.orders(org,vendor.id,poNumber) : [];
      candidateNumbers = Array.from(new Set([...exact,...candidates].map(c=>c.poNumber))).sort();
      if(candidateNumbers.length && JSON.stringify(candidateNumbers)!==JSON.stringify(s.separateFrom)) blockers.push(`A native PO may already represent this purchase: ${candidateNumbers.join(", ")}. Select its PO number or explicitly choose a separate new draft.`);
      target = {kind:"draft",data:{vendorId:vendor.id,issueDate:date.data,lineItems:lines,taxTotal:tax.data,...(provisional && {expectedTaxProvisional:true as const}),shippingTotal:freight.data,otherCharges:charges}};
    }
  }
  return {kind, vendor, currency, matches, missingMaterialLines, materialChoices, catalogLines, unitQuestions, semanticUnitEvidence, dismissedMaterials:s.dismissedMaterials ?? {}, reviewedMaterials, candidateNumbers, targetPending, blockers: Array.from(new Set(blockers)), target:blockers.length ? null : target};
}
