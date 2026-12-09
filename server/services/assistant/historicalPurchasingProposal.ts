import { createHash } from "node:crypto";
import { reviewedPurchaseMaterialSchema } from "@shared/vendorDocumentReview";
import type { PurchasingFieldDecision, PurchasingMaterialSelection, PurchasingUnitDecision } from "@shared/assistantContracts";
import { resolvePurchasingReview, vendorPurchasingEvidenceSchema, type EvidenceRevisionAddition, type ModelProposal, type Catalog, type Evidence, type PurchasingTarget, type ReviewedMaterial, type Selections } from './vendorPurchasingPreparation';

export type Scope = { organizationId:string; userId:string; conversationId:string };
type Original = {attachmentId:string;fileRecordId:string;sha256:string;fileName:string;mimeType:string};
type Review = { vendorId:string; invoiceRef:string|null; documentType:"estimate"|"order_confirmation"|"final"; documentDate:string|null; original:Original; target:PurchasingTarget; reviewedMaterials:ReviewedMaterial[]; separateDraftConfirmed:boolean; summary:string; parameters:{label:string;value:string}[] };
export type PurchasingState = {version:number;source:Evidence;effective:Evidence;original:Original;selections:Selections;review:Review|null;
  originalObjective?:string;
  selectionContract?:1|2|3|4; selectionHistory?:{basis:'model'|'staff';fromVersion:number;quote:string;changes:import('./vendorPurchasingPreparation').Correction}[];
  sourceRevisions?: {fromVersion:number; additions:EvidenceRevisionAddition[]}[];
  staffTaxAnswer?:{questionVersion:number;utterance:string;amount:string;basis:'numeric'|'interpretation'};
  modelProposals?:ModelProposal[];
  semanticUnitEvidence?:Awaited<ReturnType<typeof resolvePurchasingReview>>['semanticUnitEvidence'];
  blockers:string[];matches:string[];kind:string;fingerprint:string;visualVerification:string|null;
   currency?:Awaited<ReturnType<typeof resolvePurchasingReview>>['currency'];nonUsd?:true;fieldPrompt?:{field:PurchasingFieldDecision['field'];factsFingerprint:string;materialIds:string[];catalogFingerprint?:string};
     candidateNumbers?:string[];choiceVendorId?:string;materialChoices?:PurchasingMaterialSelection['lines'];unitPrompt?:{lineIndex:number;materialId:string;vendorId:string;factsFingerprint:string;stage:PurchasingUnitDecision['stage']};sourceChecks?:{version?:1|2;complete?:boolean;rasterPages?:number[];reason?:string|null;needsAttestation?:boolean;verbatim:boolean;discount:boolean;currencyFromOriginal?:true;printedCurrency?:string|null;provisionalTaxEligible?:boolean}};

const store = () => import("./vendorPurchasingStore");
export async function originalBytes(scope: Scope,id: string) {
  const {readAssistantOriginal} = await import("../assistantImageAttachments");
  const file = await readAssistantOriginal(scope,id);
  return {file,original:{attachmentId:id,fileRecordId:file.fileRecordId,fileName:file.fileName,mimeType:file.mimeType,sha256:createHash("sha256").update(file.buffer).digest("hex")}};
}
export function purchasingTextCoverage(extracted: import('../assistantAttachmentExtraction').AssistantExtractedFile) {
  const limitations=extracted.coverageLimitations;
  const rasterPages=limitations?.flatMap(l=>l.code==='pdf_raster_content'?[l.pageNumber]:[]) ?? [];
  const assessed = extracted.mimeType==='application/pdf' ? !!limitations : extracted.mimeType==='application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? limitations?.length===0 : true;
  return {complete:!!assessed && !extracted.scannedPageNumbers.length && !extracted.mimeType.startsWith('image/') && extracted.tables.every(t=>t.rows.length<=20),rasterPages,pdfRasterPages:extracted.pdfRasterPages};
}
export async function readOriginal(scope: Scope,id: string):Promise<{original:Original;text:string;complete:boolean;rasterPages?:number[];pdfRasterPages?:import('../pdfDocumentText').PdfRasterPage[]}> {
  const {file,original} = await originalBytes(scope,id);
  const {extractAssistantAttachment} = await import("../assistantAttachmentExtraction");
  const extracted = await extractAssistantAttachment(file.buffer,file.fileName);
  if (file.mimeType !== extracted.mimeType) throw new Error("Attachment changed type.");
  return {original,text:extracted.text,...purchasingTextCoverage(extracted)};
}
export const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input, (_key,v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest("hex");
type Dependencies = { readOriginal?: typeof readOriginal; catalog?: Catalog; readState?: typeof import('./vendorPurchasingStore').readPurchasingState };

/** Return only the server's latest exact revision, with live native target resolution. */
export async function loadVendorPurchasingProposal(scope: Scope,proposalId:string,proposalFingerprint:string,deps:Dependencies = {}) {
  const row = await (deps.readState ?? (await store()).readPurchasingState)(scope);
  if (!row || row.id !== proposalId || !row.state.review || row.state.fingerprint !== proposalFingerprint) throw new Error("Purchasing review is stale or unavailable.");
  const {state} = row, review = state.review!;
  // The locked apply path supplies its own reader and verifies this under lock.
  if (!deps.readState) {
    const currentSource = await (await store()).recoverPurchasingSource(scope);
    if (!currentSource || currentSource.original.attachmentId !== state.original.attachmentId || currentSource.version !== state.version) throw new Error("The purchasing original or review has changed.");
  }
  const {fingerprint,...snapshot}=state;
   if (fingerprint!==digest({scope,...snapshot})) throw new Error("Stored purchasing review no longer matches its fingerprint.");
    if (state.selectionContract!==4 || !state.selections.target) throw new Error('Legacy purchasing review or missing destination. Explicitly reprepare from the original before GO.');
  if (state.sourceChecks?.version!==2) throw new Error('Refresh the review to check the original before GO.');
    const original = state.semanticUnitEvidence?.length || Object.keys(state.selections.unitEvidence ?? {}).length ? await (deps.readOriginal ?? readOriginal)(scope,state.original.attachmentId) : null;
    if (original && ((state.semanticUnitEvidence?.length && !original.complete) || digest(original.original)!==digest(state.original))) throw new Error('Original unit evidence changed. Review again.');
    if (!vendorPurchasingEvidenceSchema.safeParse(state.source).success || !vendorPurchasingEvidenceSchema.safeParse(state.effective).success) throw new Error('Unsupported saved source evidence. Start a new review.');
    if (review.target.kind==='draft' && (!state.sourceChecks.currencyFromOriginal || state.sourceChecks.printedCurrency===undefined)) throw new Error('Refresh the review to verify the original document currency before GO.');
    const current = await resolvePurchasingReview(scope.organizationId,state.effective,state.selections,deps.catalog ?? (await store()).purchasingCatalog,state.original.attachmentId,state.sourceChecks.printedCurrency,state.nonUsd,original?.complete ? original.text : undefined,state.modelProposals);
    if (digest(current.semanticUnitEvidence)!==digest(state.semanticUnitEvidence ?? [])) throw new Error('Reviewed unit evidence changed. Review again.');
   if (review.target.kind==='draft' && (!state.currency || digest(state.currency)!==digest(current.currency))) throw new Error('Draft currency provenance changed. Review again.');
  if (review.separateDraftConfirmed && (!state.selections.separateFrom?.length || digest(current.candidateNumbers)!==digest(state.selections.separateFrom))) throw new Error("Review the current possible duplicate before choosing a separate draft.");
  if (current.kind !== state.kind || digest(current.target) !== digest(review.target) || current.vendor?.id !== review.vendorId || digest(current.reviewedMaterials)!==digest(review.reviewedMaterials) || digest(current.matches) !== digest(state.matches)) throw new Error("Native purchasing facts changed. Review again.");
  // jsonb round-trips dates as strings; native resolution restores the validated draft Date.
  return {...review,target:current.target!,reviewedMaterials:review.reviewedMaterials.map(terms=>reviewedPurchaseMaterialSchema.parse(terms))};
}
