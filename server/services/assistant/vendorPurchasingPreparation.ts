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
const line = z.object({ ...lineFields, excerpt, unitInterpretation:z.object({meaning:z.literal('one_full_roll_per_supplier_unit'),sourceQuote:excerpt}).strict().optional() }).strict();
const charge = z.object({ description: value, amount: nullable }).strict();
export const vendorPurchasingEvidenceSchema = z.object({ ...fields, documentTitle: nullable, otherCharges: z.array(charge).max(50), otherSourceValues:z.array(charge).max(50).optional(), lines: z.array(line).min(1).max(100) }).strict();
const correction = z.object({ header: z.object(fields).strict().partial().optional(), otherCharges: z.array(charge).max(50).optional(),
  lines: z.array(z.object({ index: z.number().int().min(0), changes: z.object(lineFields).strict().partial(),
    materialChoice: nullable.optional() }).strict()).max(100).optional(),
  kind: z.enum(["estimate", "order_confirmation", "final"]).optional(), vendorChoice: value.optional(), target: z.enum(["draft", "existing"]).optional() }).strict();
export const vendorPurchasingRequestSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("extract"), attachmentId: z.string().uuid(), evidence: vendorPurchasingEvidenceSchema, target: correction.shape.target }).strict(),
  z.object({ mode: z.literal("inspect") }).strict(),
  z.object({ mode: z.literal("correct"), expectedVersion: z.number().int().positive(), changes: correction }).strict(),
]);
export type Evidence = z.infer<typeof vendorPurchasingEvidenceSchema>;
export type Correction = z.infer<typeof correction>;
/** Native PurchaseOrderForm default; snapshot at preparation, never at GO. */
export const nativeDraftIssueDateDefault = (now = new Date()) => now.toISOString().substring(0, 10);
export type Selections = { kind?: Correction["kind"]; vendorChoice?: string; target?: "draft" | "existing"; targetPending?: boolean; unconfirmedPoNumber?: boolean; separateFrom?: string[]; defaultIssueDate?: string; materials: Record<string, string>; dismissedMaterials?: Record<string,string[]>; unitEvidence?:Record<string,PurchasingUnitEvidence>; unitInterpretationDeclined?:Record<string,string> };
const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
function checkpoint(label: string): "merchandise" | "beforeTax" | "freight" | null {
  const key = norm(label).replace(/:$/, "").trim();
  if (["merchandise total", "merchandise subtotal", "subtotal", "items subtotal"].includes(key)) return "merchandise";
  if (["shipping", "freight", "shipping / freight", "shipping/freight", "shipping total", "freight total"].includes(key)) return "freight";
  return key === "total before tax" ? "beforeTax" : null;
}
function contains(haystack: string, needle: string) {
  const escaped = norm(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(norm(haystack));
}
/** The provider may interpret a correction, but its invented values are not staff input. */
export function purchasingCorrectionSupported(patch: Correction, message: string, pendingTarget = false): boolean {
  const clauses = message.split(/[;\n]|,(?!\d)|\b(?:and|but)\b/i).map(c=>c.trim()).filter(c=>!/[?]|\b(?:not|never|if|unless|instead of|without|avoid|rather than|don't|do not)\b/i.test(c.replace(/[’]/g,"'")));
  const aliases:Record<string,string> = {vendorName:"vendor(?: name)?", invoiceRef:"(?:invoice|document|confirmation)(?: ref(?:erence)?| number)?", documentDate:"(?:document |issue )?date", poNumber:"(?:po|purchase order)(?: number)?", currency:"currency", subtotal:"subtotal",tax:"(?:sales )?tax",freight:"(?:freight|shipping)", total:"(?:grand )?total",description:"description",vendorSku:"(?:vendor )?sku",quantity:"(?:quantity|qty)",unit:"(?:purchase )?unit",unitCost:"(?:unit cost|unit price)",lineTotal:"(?:line total|extended cost)",material:"material",vendorChoice:"vendor"};
  const escaped=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const field = (key:string,v:string|null,parts=clauses) => {
    const label = aliases[key]; if (!label) return false;
    const token = v === null ? "(?:unknown|missing|unspecified)" : escaped(v.trim());
    const positive = new RegExp(`\\b${label}\\s*(?:(?:is|to|as|of|at)\\s+)?[:=$]?\\s*${token}(?![\\w.]\\d|[\\w])`,"i");
    return parts.some(c=>{
      if (['tax','freight','subtotal','total','unitCost','lineTotal','otherCharge'].includes(key) && v!==null) {
        if (/^0(?:\.0+)?$/.test(v) && new RegExp(`\\b(?:no|free|zero)\\s+${label}\\b`, 'i').test(c)) return true;
        const amount=new RegExp(`\\b${label}\\s*(?:(?:is|to|as|of|at)\\s+)?[:=]?\\s*\\$?\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)(?!\\w|[.,]\\d|\\s*(?:%|percent\\b|per\\s+cent\\b))`, 'i').exec(c);
        if (!amount || /\b(?:before|excluding|pre|without)[\s-]+$/i.test(c.slice(0,amount.index))) return false;
        const proposed=v.trim().replace(/^\$\s*/, '');
        return /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(proposed) && proposed.replace(/,/g,'')===amount[1]!.replace(/,/g,'');
      }
      const assignment=positive.exec(c);
      return (assignment !== null && !(key === "tax" && /\b(?:before|excluding|pre|without)[\s-]+$/i.test(c.slice(0,assignment.index)))) ||
        (v !== null && /^0(?:\.0+)?$/.test(v) && new RegExp(`\\b(?:no|free|zero)\\s+${label}\\b`,"i").test(c));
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
  const { lines, otherCharges, otherSourceValues=[], ...header } = e;
  return Object.values(header).every(v => v === null || contains(text, v)) && [...otherCharges,...otherSourceValues].every(c => Object.values(c).every(v => v === null || contains(text, v))) &&
    lines.every(({ excerpt, unitInterpretation:_proposal, ...rest }) => norm(text).includes(norm(excerpt)) && Object.values(rest).every(v => v === null || contains(excerpt, v)));
}
/** A vendor's related order/reference is not evidence of a native PO number. */
export function printedPoNumber(number:string,text:string) {
  const value = number.trim().replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  return new RegExp(`\\b(?:purchase order|p\\.?o\\.?)\\s*(?:(?:number|no\\.?|ref(?:erence)?)\\s*)?[:#=]?\\s*${value}(?![\\w-])`,"i").test(text) ||
    (/^PO-\w/i.test(number) && new RegExp(`\\bfor\\s+${value}(?![\\w-])`,"i").test(text));
}
/** A zero elsewhere on the page is not evidence of zero tax or freight. If
 * source structure or numeric coverage is uncertain, require staff verification. */
export function needsPurchasingAttestation(e:Evidence,text:string) {
  const numbers=(value:string)=>value.match(/\b\d+(?:[.,]\d+)*\b/g) ?? [];
  const captured=new Set(numbers(JSON.stringify({...e,lines:e.lines.map(({excerpt:_excerpt,unitInterpretation:_proposal,...line})=>line)})));
  if(numbers(text).some(token=>!captured.has(token))) return true;
  for(const [label,printed] of [[/\b(?:sales tax|tax|vat|gst)\b/ig,e.tax],[/\b(?:freight|shipping|delivery)\b/ig,e.freight]] as const) {
    if(printed===null) continue;
     const raw=printed.replace(/^\s*\$\s*/,"").trim();
     if(!Array.from(text.matchAll(label)).some(match=>{
       if (/\b(?:before|excluding|pre|without)[\s-]+$/i.test(text.slice(0,match.index))) return false;
      const after=text.slice(match.index!+match[0].length).match(/^[\s"':=$|]*(?:USD\s*)?([\d.,]+)/i);
      return after?.[1]===raw;
    })) return true;
  }
  return new Set(e.lines.map(l=>norm(l.excerpt))).size!==e.lines.length;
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
  delete selections.separateFrom;
  if (patch.target) delete selections.targetPending;
  if (patch.header?.poNumber !== undefined) delete selections.unconfirmedPoNumber;
  if (patch.vendorChoice || patch.header?.vendorName !== undefined) { selections.materials = {}; delete selections.vendorChoice; delete selections.dismissedMaterials; delete selections.unitEvidence; }
  for (const key of ["kind", "vendorChoice", "target"] as const) if (patch[key] !== undefined) Object.assign(selections, { [key]: patch[key] });
  const touched = new Set<number>();
  for (const {index, changes, materialChoice} of patch.lines ?? []) {
    if (!effective.lines[index] || touched.has(index)) throw new Error("Select each existing line index at most once.");
    touched.add(index); effective.lines[index] = { ...effective.lines[index]!, ...changes };
    if (materialChoice !== undefined || Object.keys(changes).length) delete effective.lines[index]!.unitInterpretation;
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
export type PurchasingTarget = {kind:"existing";purchaseOrderId:string;expectedVersion:number} | {kind:"draft";data:InsertPurchaseOrder};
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

const rollConflict = "confirm the source roll dimensions and packaging against the native material; no inferred conversion.";
const rxLiteral=(v:string)=>v.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const rowToken=(pattern:string)=>new RegExp(`(?<![\\w./+\\-])${pattern}(?![\\w./+\\-])`,'i');
const fullRollRelation=(unit:string)=>rowToken(`(?:one|1|single)[ -](?:full[ -])?roll\\s+(?:per|for each)\\s+${rxLiteral(unit)}`);
const printedSingleton=rowToken('(?:one|1|single)[ -](?:full[ -])?roll');
/** Read hint only. An excerpt never authorizes equivalence without its original. */
export function mayInterpretPurchasingUnit(l:Evidence['lines'][number]) {
  const text=l.unit?.trim().toLowerCase()==='roll' && l.quantity ? l.excerpt.replace(rowToken(`${rxLiteral(l.quantity)}\\s+roll`),' ') : l.excerpt;
  return !!l.unitInterpretation || printedSingleton.test(text);
}
function purchaseUnitProblem(l:Evidence["lines"][number], m:Material|null) {
  const expected = normalizeMaterialPurchaseUnit(m?.purchaseUnit), unit = norm(l.unit ?? "");
  const unknown = "confirm the native purchase unit; no inferred conversion.";
  const conflict = rollConflict;
  const texts = [l.description ?? "", l.excerpt];
  if (!m) return unknown;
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
  if (texts.some(t=>/\b(?:rolls|(?:multi[- ]?)?packs?|packages?|cases?|boxes|box|cartons?|bundles?|sets?|kits?|sheets?|pairs?|double|twin|half|partial|sample|not|multiples?)\b|\d\s*[- ]?pk\b|\b(?:[2-9]\d*|\d{2,}|two|three|multi)-roll\b/i.test(t) || /\broll\s*(?:per|\/)\s*(?!item\b|each\b|ea\b)\S/i.test(unit ? t.replace(fullRollRelation(unit),' ') : t))) return conflict;
  if ((m.type && norm(m.type) !== "roll") || (m.materialForm && norm(m.materialForm) !== "roll")) return conflict;
  if (/^(?:each|ea|item)$/.test(unit) && texts.some(t=>/\b(?:[2-9]\d*|\d{2,}|two|three|four|multi)[ -]roll\b|\b(?:no|without|except|excluding|instead|or|either)\b/i.test(t))) return conflict;
  if (expected && normalizeMaterialPurchaseUnit(unit) === expected) return null;
  return unknown;
}

export type PurchasingUnitQuestion = {
  lineIndex:number; materialId:string; materialName:string; supplierUnit:string|null; purchaseUnit:string|null;
  nativePoUnit:"roll"|"each"|null; materialForm:string|null; inventoryUnit:string|null; conversion:string|null;
  width:string|null; rollLengthFt:string|null; factsFingerprint:string; canConfirm:boolean;
};
type UnitAnswer = {nativePoUnit:"roll"|"each"; rollsPerItem:1; inventoryUnitsPerPurchaseUnit:string};
type PurchasingUnitEvidence = UnitAnswer & {lineIndex:number;materialId:string;factsFingerprint:string};

function positiveConversion(text:string|null|undefined):text is string {
  return typeof text === 'string' && /^\d{1,8}(?:\.\d{1,6})?$/.test(text) && scaledDecimal(text,6)>BigInt(0);
}

/** Account for the whole quoted row. Never discard arbitrary supplier prose as
 * a description: it may qualify the size, package count or pricing basis. */
function verifiedRollLine(l:Evidence['lines'][number], m:Material, original:string|undefined, qty:string, cost:string, total:string|undefined) {
  if (!original || !l.vendorSku?.trim() || !l.description || !l.unit?.trim() || (l.unitInterpretation && l.unitInterpretation.sourceQuote!==l.excerpt) ||
      !/^\d+(?:\.0+)?$/.test(qty) || !total || !/^\d{1,8}(?:\.\d{1,4})?$/.test(total) ||
      scaledDecimal(total,4)!==scaledDecimal(purchaseLineTotal(qty,cost),4)) return false;
  const row=l.excerpt.trim();
  if (original.split(/\r?\n/).filter(text=>text.trim()===row).length!==1 || !contains(row,l.description)) return false;
  const pairs=Array.from(row.matchAll(sizePair));
  if (pairs.length!==1 || !sameLength(pairs[0]![1]!,pairs[0]![2]!,m.width,1) || !sameLength(pairs[0]![3]!,pairs[0]![4]!,m.rollLengthFt,12)) return false;
  let rest=row.replace(sizePair,' ');
  // Generic count units describe one saleable SKU. A different supplier term
  // needs a printed relationship, not a synonym lookup or model confidence.
  const relation=fullRollRelation(l.unit);
  if (!/^(?:each|ea|item|roll)$/i.test(l.unit) && !relation.test(rest)) return false;
  rest=relation.test(rest) ? rest.replace(relation,' ') : rest.replace(printedSingleton,' ');
  for (const field of [rxLiteral(l.vendorSku),`${rxLiteral(l.quantity!)}\\s+${rxLiteral(l.unit)}`,rxLiteral(l.unitCost!),rxLiteral(l.lineTotal!)]) {
    const re=rowToken(field); if (!re.test(rest)) return false;
    rest=rest.replace(re,' ');
  }
  // The only unconsumed words may identify the native product. Unknown
  // qualifiers (including new ways of saying multipack/partial) fail closed.
  const product=rest.replace(/[;,@=$|:]/g,' ').trim().replace(/\s+/g,' ');
  return product==='' || contains(m.name,product);
}

export function confirmPurchasingUnit(q:PurchasingUnitQuestion, answer:UnitAnswer):PurchasingUnitEvidence {
  if (!q.canConfirm || !q.nativePoUnit || answer.nativePoUnit !== q.nativePoUnit || answer.rollsPerItem !== 1 ||
      !positiveConversion(answer.inventoryUnitsPerPurchaseUnit) || !positiveConversion(q.conversion) ||
      scaledDecimal(answer.inventoryUnitsPerPurchaseUnit,6)!==scaledDecimal(q.conversion,6)) throw new Error("Unit confirmation does not match the native material terms.");
  return {lineIndex:q.lineIndex,materialId:q.materialId,factsFingerprint:q.factsFingerprint,nativePoUnit:q.nativePoUnit,
    rollsPerItem:1,inventoryUnitsPerPurchaseUnit:answer.inventoryUnitsPerPurchaseUnit};
}

function unitQuestion(org:string, vendorId:string, sourceId:string|undefined, lineIndex:number, l:Evidence['lines'][number], m:Material, problem:string|null, declined:boolean):{question:PurchasingUnitQuestion;fitsCapacity:boolean}|null {
  if (!declined && ((!mayInterpretPurchasingUnit(l) && !/^(?:each|ea|item)$/i.test(l.unit?.trim() ?? '')) || ![m.type,m.materialForm,m.purchaseUnit].some(t=>norm(t ?? '')==='roll'))) return null;
  const label = normalizeMaterialPurchaseUnit(m.purchaseUnit);
  const facts = {lineIndex,materialId:m.id,materialName:m.name,supplierUnit:l.unit,purchaseUnit:m.purchaseUnit,
    nativePoUnit:label==='roll'||label==='each'?label:null,materialForm:m.materialForm ?? null,inventoryUnit:m.inventoryUnit ?? null,
    conversion:m.conversion ?? null,width:m.width ?? null,rollLengthFt:m.rollLengthFt ?? null} as const;
  // Explicit field order is stable after PostgreSQL jsonb reorders the source line's keys.
  const subject = [org,vendorId,sourceId,lineIndex,l.description,l.vendorSku,l.unit,l.quantity,l.unitCost,l.lineTotal,l.excerpt,
    m.sku,m.vendorSku,m.preferredVendorId,m.minimum,m.type,facts];
  const inventory = normalizeMaterialUnit(facts.inventoryUnit);
  const fullRoll = grossInventoryPerRoll(m, inventory);
  const fitsCapacity = fullRoll!==null && positiveConversion(facts.conversion) && Number(facts.conversion)===fullRoll;
  const countBasis=!!l.unit && (/^(?:each|ea|item|roll)$/i.test(l.unit.trim()) || fullRollRelation(l.unit).test(l.excerpt));
  const canConfirm = !!sourceId && countBasis && problem!==rollConflict && !!facts.nativePoUnit && facts.materialForm==='roll' && fitsCapacity;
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
  let usd = /\bUS\$\s*\d/i.test(text);
  let match:RegExpExecArray|null;
  while ((match=candidates.exec(text))!==null) {
    const code=match[1]!.toUpperCase();
    if (!currencyCodes.has(code)) continue;
    // A catalog SKU or ordinary word (e.g. ALL) alone isn't a currency declaration.
    if (/\b(?:currency|amounts? in|prices? in)\s*[:=]?\s*$/i.test(text.slice(Math.max(0,match.index!-28),match.index)) ||
        /^\s*[$\d]/.test(text.slice(match.index+3,match.index+20)) || /\d\s*$/.test(text.slice(Math.max(0,match.index-20),match.index)) || standalone.has(code)) {
      if(code!=='USD') return code;
      usd=true;
    }
  }
  return usd ? 'USD' : null;
}
function draftCurrency(tenant:string|null, printed:string|null, reviewed:string|null, nonUsd:boolean) {
  const tenantLabel=tenant===null ? 'USD (system default; no tenant currency configured)' : `${tenant} (tenant setting)`;
  const explicit=printedForeignCurrency(printed) ?? printedForeignCurrency(reviewed);
  const blocked=nonUsd || !!explicit || (tenant!==null && tenant!=='USD');
  const basis=blocked ? 'Not applied' : /^(?:USD|US\$)$/i.test(printed?.trim() ?? '') ? 'USD (printed on document)' : /^(?:USD|US\$)$/i.test(reviewed?.trim() ?? '') ? 'USD (staff confirmation)' : tenant===null ? 'USD (system default)' : 'USD (organization default)';
  const label=`${basis.replace(/^USD \((organization|system) default\)$/,'USD from $1 default')}. Document: ${printed ?? 'not printed'}; organization: ${tenantLabel}.${nonUsd ? ' Staff reported non-USD.' : ''}`;
  const blocker=blocked ? `${label} Native draft POs support USD only. No amounts were converted. Review the original against an existing PO instead.` : null;
  return {tenant,printed,basis,label,blocker};
}
export async function resolvePurchasingReview(org: string,e: Evidence,s: Selections,catalog: Catalog,sourceAttachmentId?:string,printed=e.currency,nonUsd=false,originalText?:string) {
  const blockers: string[] = [], matches: string[] = [];
  const missingMaterialLines: number[] = [];
  const materialChoices:PurchasingMaterialSelection["lines"] = [];
  const unitQuestions:PurchasingUnitQuestion[] = [];
  const semanticUnitEvidence:Pick<PurchasingUnitEvidence,'lineIndex'|'materialId'|'factsFingerprint'>[]=[];
  const verifiedRows=new Set<string>(), pendingInterpretations:PurchasingUnitQuestion[]=[];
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
  const numeric = (s: string | null) => s?.trim().replace(/^\$\s*/, "").replace(/^(\d{1,3}(?:,\d{3})+)(\.\d+)?$/, (_,whole,frac) => whole.replace(/,/g,"")+(frac ?? ""));
  const poNumber = s.unconfirmedPoNumber ? null : e.poNumber;
  const destination = s.target ?? (poNumber ? "existing" : "draft");
  const currency=destination==='draft' ? draftCurrency(await catalog.currency(org),printed,e.currency,nonUsd) : null;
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
    const declined=!!m && s.unitInterpretationDeclined?.[i]===m.id;
    if (declined) unitProblem ??= 'staff declined this unit interpretation; confirm the purchase terms for this material.';
    const units = m && vendor && unitQuestion(org,vendor.id,sourceAttachmentId,i,l,m,unitProblem,declined);
    const q = units?.question;
    const qty = purchaseQuantity.safeParse(numeric(l.quantity)), cost = purchaseUnitCost.safeParse(numeric(l.unitCost));
    const interpreting=mayInterpretPurchasingUnit(l);
    const verified=!!(q?.canConfirm && m && interpreting && qty.success && cost.success && verifiedRollLine(l,m,originalText,qty.data,cost.data,numeric(l.lineTotal)));
    if (verified) verifiedRows.add(l.excerpt.trim());
    if (units && q && (unitProblem || !units.fitsCapacity || q.nativePoUnit==='each' || interpreting)) {
      const saved = s.unitEvidence?.[i];
      let confirmed = false;
      if (!declined && saved && saved.factsFingerprint===q.factsFingerprint && saved.materialId===q.materialId && saved.lineIndex===i) {
        try { confirmPurchasingUnit(q,saved); confirmed=true; } catch { /* Stale or invalid evidence cannot resolve a line. */ }
      }
      if (confirmed) { unitProblem=null; matches.push(`${prefix}: staff confirmed 1 supplier ${q.supplierUnit} is 1 roll; native PO unit ${q.nativePoUnit}; ${q.conversion} ${q.inventoryUnit} per purchase unit.`); }
      else {
        let interpreted=false;
        if (!declined && verified && m && vendor && l.vendorSku &&
            e.lines.filter(row=>row.excerpt.trim()===l.excerpt.trim()).length===1 &&
            (norm(l.vendorSku)===norm(m.sku ?? '') || (vendor.id===m.preferredVendorId && norm(l.vendorSku)===norm(m.vendorSku ?? '')))) {
          const exact=selected ? await catalog.materials(org,vendor.id,l.vendorSku,l.description,null) : rows;
          interpreted=exact.length===1 && exact[0]?.id===m.id;
        }
        if (interpreted) {
          pendingInterpretations.push(q); unitProblem=null;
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
    if (pendingInterpretations.length && originalText) {
      // A footer, continuation or separate terms paragraph can qualify any row.
      // Allow ordinary headers and totals, never discard unclassified prose.
      const identities=[vendor?.name,e.invoiceRef,e.poNumber,e.documentDate].filter((v):v is string=>!!v && (v===vendor?.name || /^[\w.-]+$/.test(v)));
      const unknownTerms=originalText.split(/\r?\n/).some(text=>{
        if (verifiedRows.has(text.trim())) return false;
        for (const id of identities) text=text.replace(rowToken(rxLiteral(id)),' ');
        text=text.replace(/\b(?:total before tax|subtotal|total|tax|freight|shipping)\b[\s:=]*(?:USD\s*)?\$?\d+(?:[,.]\d+)*/ig,' ')
          .replace(/\b(?:order|purchase|confirmation|invoice|estimate|quote|quotation|receipt|date|reference|number|no|usd|grand|merchandise)\b/ig,' ');
        return /[^\s.:#;|=-]/.test(text);
      });
      for (const q of pendingInterpretations) {
        const prefix=`Line ${q.lineIndex+1}`;
        if (unknownTerms) {
          unitQuestions.push(q); blockers.push(`${prefix}: confirm supplier packaging; other original text may qualify the purchase unit.`);
        } else {
          semanticUnitEvidence.push({lineIndex:q.lineIndex,materialId:q.materialId,factsFingerprint:q.factsFingerprint});
          matches.push(`${prefix}: interpreted one supplier ${q.supplierUnit} as one full roll from the source line and matching SKU and dimensions; native PO unit ${q.nativePoUnit}; ${q.conversion} ${q.inventoryUnit} per purchase unit.`);
        }
      }
    }
    if(e.otherCharges.some(c=>/\b(?:discounts?|coupons?|credits?|rebates?)\b/i.test(c.description))) blockers.push("Source discounts or credits cannot be mapped to a native draft without changing their meaning. Use an existing PO association or review these values natively.");
    const date = purchaseDate.safeParse(e.documentDate === null ? s.defaultIssueDate : e.documentDate);
    if (!date.success) blockers.push("Supply the PO issue date as YYYY-MM-DD.");
    if (currency?.blocker) blockers.push(currency.blocker);
    const tax = purchaseChargeAmount.safeParse(numeric(e.tax)), freight = purchaseChargeAmount.safeParse(numeric(e.freight));
    if (!tax.success || !freight.success) blockers.push(`Confirm ${[!tax.success && "tax", !freight.success && "freight"].filter(Boolean).join(" and ")}, including explicit zero when none. Missing is not zero.`);
    const charges: NonNullable<InsertPurchaseOrder["otherCharges"]> = [];
    const extraCharges = e.otherCharges.filter(c=>checkpoint(c.description) !== "freight");
    for (const c of extraCharges) { const amount = purchaseChargeAmount.safeParse(numeric(c.amount));
      if (checkpoint(c.description)) blockers.push(`A printed total (${c.description}) cannot be added as a PO charge. Review its classification.`);
      else if (/\b(?:freight|shipping)\b/i.test(c.description)) blockers.push(`Review whether ${c.description} is included in freight. It was not added to the draft.`);
      else if (!amount.success || c.description.length > 150) blockers.push(`Review other charge: ${c.description}.`);
      else charges.push({description:c.description,amount:amount.data,allocatable:true}); }
    // Printed checkpoints validate native amounts; they never become PO charges.
    const allLines = sourceLines.length === e.lines.length;
    const merchandise = allLines ? purchaseTotals(sourceLines).subtotal : null;
    const beforeTax = allLines && freight.success && charges.length === extraCharges.length
      ? purchaseTotals(sourceLines, "0", freight.data, charges).grandTotal : null;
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
      const expected = kind === "freight" ? (freight.success ? freight.data : null) : kind === "merchandise" ? merchandise : beforeTax;
      const amount = purchaseChargeAmount.safeParse(numeric(value.amount));
      if (!amount.success || expected === null || scaledDecimal(amount.data, 2) !== scaledDecimal(expected, 2)) {
        blockers.push(`Cannot reconcile ${value.description} (${value.amount ?? "amount missing"})${expected !== null ? ` with native amount ${expected}` : " until its component amounts are established"}.`);
      }
    }
    if (date.success && tax.success && freight.success && vendor && lines.length === e.lines.length) {
      const candidates = grand !== null && catalog.similarOrders ? await catalog.similarOrders(org,vendor.id,lines.flatMap(l=>l.materialId ? [l.materialId] : []),grand) : [];
      const exact = poNumber ? await catalog.orders(org,vendor.id,poNumber) : [];
      candidateNumbers = Array.from(new Set([...exact,...candidates].map(c=>c.poNumber))).sort();
      if(candidateNumbers.length && JSON.stringify(candidateNumbers)!==JSON.stringify(s.separateFrom)) blockers.push(`A native PO may already represent this purchase: ${candidateNumbers.join(", ")}. Select its PO number or explicitly choose a separate new draft.`);
      target = {kind:"draft",data:{vendorId:vendor.id,issueDate:date.data,lineItems:lines,taxTotal:tax.data,shippingTotal:freight.data,otherCharges:charges}};
    }
  }
  return {kind, vendor, currency, matches, missingMaterialLines, materialChoices, unitQuestions, semanticUnitEvidence, dismissedMaterials:s.dismissedMaterials ?? {}, reviewedMaterials, candidateNumbers, targetPending, blockers: Array.from(new Set(blockers)), target:blockers.length ? null : target};
}
