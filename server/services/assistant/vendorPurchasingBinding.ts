import { createHash } from "node:crypto";
import { purchasingCommandNames } from "@shared/purchasingAssistantCommands";
import { reviewedPurchaseMaterialSchema } from "@shared/vendorDocumentReview";
import type { PurchasingFieldDecision, PurchasingMaterialSelection, PurchasingUnitDecision, VendorPurchasingInteraction } from "@shared/assistantContracts";
import { purchaseChargeAmount } from '@shared/purchaseOrderWorkflow';
import { missingSourceCheckpoint, pendingPurchasingAnswer, readablePdfDiscrepancy, revisePurchasingEvidence, type EvidenceRevisionAddition } from './vendorPurchasingPreparation';
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import { readInputJsonSchema } from "./readToolDescriptor";
import { confirmPurchasingUnit, correctPurchasingReview, nativeDraftIssueDateDefault, purchasingAttestationReason, currencyInOriginalText, printedForeignCurrency, printedPoNumber, resolvePurchasingReview, verifyPurchasingEvidence, vendorPurchasingRequestSchema, vendorPurchasingEvidenceSchema, type ModelProposal,
  type Catalog, type Evidence, type PurchasingTarget, type ReviewedMaterial, type Selections } from "./vendorPurchasingPreparation";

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
async function originalBytes(scope: Scope,id: string) {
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
async function readOriginal(scope: Scope,id: string):Promise<{original:Original;text:string;complete:boolean;rasterPages?:number[];pdfRasterPages?:import('../pdfDocumentText').PdfRasterPage[]}> {
  const {file,original} = await originalBytes(scope,id);
  const {extractAssistantAttachment} = await import("../assistantAttachmentExtraction");
  const extracted = await extractAssistantAttachment(file.buffer,file.fileName);
  if (file.mimeType !== extracted.mimeType) throw new Error("Attachment changed type.");
  return {original,text:extracted.text,...purchasingTextCoverage(extracted)};
}
const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input, (_key,v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest("hex");
const verificationSubject = (state: PurchasingState) => `vendor_purchasing.verify:${state.version}:${state.fingerprint}`;
function affirmsTranscription(message: string) {
  const reply = message.trim().toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").replace(/[.!]$/, "").replace(/^yes,? /, "");
  return ["yes", "it does", "correct", "that's correct", "that is correct", "looks correct", "looks right", "i verified the complete vendor document transcription"].includes(reply)
    || /^(?:the transcription|everything|it) (?:is correct|matches(?: the original)?)$/.test(reply)
    || /^i (?:checked|verified) (?:it|the transcription) against the original(?: and (?:everything|it) matches)?$/.test(reply);
}
type Dependencies = { readOriginal?: typeof readOriginal; readIdentity?:(scope:Scope,id:string)=>Promise<{original:Original}>; catalog?: Catalog; readState?: typeof import("./vendorPurchasingStore").readPurchasingState;
  saveState?: typeof import("./vendorPurchasingStore").savePurchasingState; identity?: typeof import("../purchasing/vendorDocumentService").readVendorDocumentIdentity };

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
type BindingOptions = {attachmentIds:readonly string[]; attachedInstruction?:{attachmentId:string;message:string}};
// Old clients may still echo these fields. Ignore only formerly valid values;
// malformed or unknown inputs still fail the published strict schema.
function canonicalPurchasingArguments(input:Record<string,unknown>) {
  const args={...input};
  if ((args.mode==='correct' || args.mode==='extract' || args.mode==='prepare') && (args.staffQuote===undefined || typeof args.staffQuote==='string' && args.staffQuote.length>0 && args.staffQuote.length<=1600)) delete args.staffQuote;
  if (args.mode==='extract' && (args.target==='draft' || args.target==='existing')) delete args.target;
  if (args.mode==='revise_evidence' && Array.isArray(args.additions)) args.additions=args.additions.map(item=>{
    if (!item || typeof item!=='object' || Array.isArray(item) || !Number.isSafeInteger(item.offset) || item.offset<0) return item;
    const {offset,...addition}=item; return addition;
  });
  return args;
}
export function createVendorPurchasingBinding(options: BindingOptions,deps:Dependencies = {}): AssistantOperatorSemanticTool {
  // Only preparation continuations may offer another review decision.
  const offered = new Set<string>();
  return {name:"purchasing.prepare_vendor_document",description:"Inspect the original with attachments.inspect; inspect reads a saved transcription. Extract records evidence only, never a purchasing destination. Use prepare with the original evidence and proposed target only for requested purchasing preparation. Use resume_review to continue it. Transcribe the printed title, vendor, references, date, currency, lines, units, quantities, prices, freight, charges and totals, preserving decimal digits. Missing tax is null. A vendor reference is not a native PO number. Use read_material_evidence then propose supported material terms; capacity alone does not establish packaging. Use correct with expectedVersion for requested changes. Use displayed decisions or native purchasing for financial overrides. Only separate staff GO executes a proposal.",
    canonicalReplayArguments:canonicalPurchasingArguments,
    inputSchema:readInputJsonSchema(vendorPurchasingRequestSchema),
    entityType:"purchase_order", conditionalPreparation:{requiredPermissions:["assistant.internal_staff","assistant.purchasing.attach_vendor_document"],missingInput:()=>options.attachmentIds.length ? null : "Upload the vendor PDF or original document in this conversation to prepare a draft purchase order or attach it to an existing PO. You will review it before GO."},
    execute: ({arguments:args,context}) => runPurchasingReview({...options,offered},deps,args,context),
  };
}

type ReviewContext = Pick<AssistantOperatorTrustedContext,'scope'|'conversationId'|'permissions'|'goal'|'recoveredStaffInstruction'|'task'>;
function nextField(blocker:string|undefined,e:Evidence) {
  if (blocker?.startsWith('Confirm tax') && e.tax===null) return 'tax';
}
const fieldFacts = (f:Awaited<ReturnType<typeof resolvePurchasingReview>>) => digest([f.vendor,f.matches,f.reviewedMaterials,f.currency]);
const taxSubject = (state:PurchasingState) => `vendor_purchasing.tax:${state.version}:${state.fingerprint}`;
// These are literal controls, not an interpretation of the surrounding prose.
function destinationChoice(message:string) {
  if (message==='draft' || message==='existing') return message;
}
function currentTaxQuestion(state:PurchasingState, facts:Awaited<ReturnType<typeof resolvePurchasingReview>>) {
  const prompt=state.fieldPrompt;
  return !state.review && prompt?.field==='tax' && nextField(state.blockers[0],state.effective)==='tax' &&
    facts.blockers.some(b=>nextField(b,state.effective)==='tax') && fieldFacts(facts)===prompt.factsFingerprint &&
    (!prompt.catalogFingerprint || prompt.catalogFingerprint===digest(facts.catalogLines)) &&
    digest(prompt.materialIds)===digest(facts.reviewedMaterials.map(m=>m.id));
}
export type MaterialInteraction = { input:VendorPurchasingInteraction;
  choices:(vendorId:string,line:Evidence['lines'][number],dismissed:string[])=>Promise<PurchasingMaterialSelection['lines'][number]['candidates']> };

/** The typed interaction is supplied only by the authenticated HTTP boundary, never tool arguments. */
export async function runPurchasingReview(options:BindingOptions & {offered?:Set<string>},deps:Dependencies,args:Record<string,unknown>,context:ReviewContext,interaction?:MaterialInteraction):Promise<Awaited<ReturnType<AssistantOperatorSemanticTool['execute']>>> {
      const reject = (warning:string) => ({status:"rejected" as const, failureCategory:"business_validation",warning});
      if (!["assistant.internal_staff","assistant.purchasing.attach_vendor_document"].every(p=>context.permissions.includes(p))) return {status:"permission_denied"};
      if (interaction && !context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document')) return {status:'permission_denied'};
       const parsed = vendorPurchasingRequestSchema.safeParse(canonicalPurchasingArguments(args));
      if (!parsed.success) return {status:"rejected",failureCategory:"argument_validation",validationIssuePaths:parsed.error.issues.map(i=>i.path.join(".")),warning:"Use the published vendor-document fields; no purchasing records were changed."};
       const req = parsed.data, scope = {...context.scope,conversationId:context.conversationId};
       const transcribing=req.mode==='extract' || req.mode==='prepare';
      try {
         if (transcribing && !options.attachmentIds.includes(req.attachmentId)) return reject("Select an uploaded original available on this conversation turn.");
         const prior = await (deps.readState ?? (await store()).readPurchasingState)(scope);
            const legacy=!!prior && prior.state.selectionContract!==4;
          if (legacy && !(transcribing && req.attachmentId===prior!.state.original.attachmentId && req.reprepareVersion===prior!.state.version)) return reject(`Legacy purchasing review. Explicitly transcribe the original again with reprepareVersion ${prior!.state.version}; its prior selections cannot authorize GO.`);
          if (transcribing && req.reprepareVersion!==undefined && !legacy) return reject('Only a current legacy review can be reprepared this way.');
         if (!transcribing && !prior) return reject("No vendor document review exists in this conversation.");
         if ('expectedVersion' in req && req.expectedVersion !== prior!.state.version) return reject('Inspect the current review version first.');
         if (req.mode==='revise_evidence' && (req.attachmentId!==prior!.state.original.attachmentId || !options.attachmentIds.includes(req.attachmentId) || prior!.state.review)) return reject('Reinspect this unresolved review and its current original.');
          if ((req.mode==='propose' || req.mode==='read_material_evidence') && !context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document')) return {status:'permission_denied'};
        if (req.mode==='propose' && (new Set(req.proposals.map(p=>p.lineIndex)).size!==req.proposals.length || req.proposals.some(p=>!prior!.state.source.lines[p.lineIndex] || p.sourceAttachmentId!==prior!.state.original.attachmentId))) return reject('Cite each original document line at most once.');
         const answeringTax = req.mode==='correct' && req.changes.header?.tax!==undefined && prior!.state.fieldPrompt?.field==='tax';
         if (answeringTax && !context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document')) return {status:'permission_denied'};
         const id = transcribing ? req.attachmentId : prior!.state.original.attachmentId;
         if (!transcribing && options.attachmentIds.length && !options.attachmentIds.includes(id)) return reject("A different original is selected. Extract it as a new review.");
              const cached = !legacy && prior?.state.original.attachmentId === id && prior.state.sourceChecks?.version===2 && prior.state.sourceChecks.currencyFromOriginal && prior.state.sourceChecks.printedCurrency!==undefined ? prior.state.sourceChecks : undefined;
             const interpreting = req.mode==='revise_evidence' || req.mode==='propose' || interaction || answeringTax || !!prior?.state.modelProposals?.length || !!prior?.state.unitPrompt || !!Object.keys(prior?.state.selections.unitEvidence ?? {}).length;
         const extracted = cached && !interpreting ? null : await (deps.readOriginal ?? readOriginal)(scope,id);
        const file = extracted ?? await (deps.readIdentity ?? deps.readOriginal ?? originalBytes)(scope,id);
         let sameSource = !!prior && digest(prior.state.original) === digest(file.original);
           if ((prior?.state.original.attachmentId===id || !transcribing) && !sameSource) return reject("The reviewed original changed. Select its replacement as a new original.");
          if (sameSource) {
            const {fingerprint,...snapshot} = prior!.state;
            if (fingerprint !== digest({scope,...snapshot})) return reject("The saved review no longer matches the snapshot shown to staff. Start a new review.");
          }
            if (legacy) sameSource=false; // Version and bytes were checked; start without any legacy decisions.
            const currentMessage=context.goal.trim();
            const recovered=context.recoveredStaffInstruction;
            const originalObjective=(sameSource ? prior!.state.originalObjective : undefined)
              || (options.attachedInstruction?.attachmentId===id ? options.attachedInstruction.message.trim() : undefined)
              || (recovered?.operation==='purchasing.prepare_vendor_document' && recovered.attachmentId===id ? recovered.message.trim() : undefined)
              || (transcribing && currentMessage.toUpperCase()!=='GO' ? currentMessage : undefined);
            if (req.mode==='inspect' || (req.mode==='extract' && sameSource)) {
             const {version,source,effective,original,sourceChecks}=prior!.state;
             if (interaction || (req.mode==='extract' && digest(req.evidence)!==digest(source))) return reject('The saved transcription cannot be changed by inspection.');
              return {status:'succeeded',result:{status:'succeeded',data:{reviewKind:'vendor_purchasing',version,source,effective,original,originalObjective,target:prior!.state.selections.target ?? null,coverage:sourceChecks,requiresGo:false}},presentation:{cards:[{kind:'partial_result',title:'Vendor document inspection',summary:`Read the saved transcription of ${original.fileName}.`,sourceLinks:[],details:{reviewKind:'vendor_purchasing',sourceAttachmentId:id}}]}};
           }
          if (req.mode==='read_material_evidence') {
            const state=prior!.state, index=req.lineIndex;
            const source=vendorPurchasingEvidenceSchema.parse(state.source).lines[index];
            const effective=vendorPurchasingEvidenceSchema.parse(state.effective).lines[index];
            if (!source || !effective) return reject('Select a line from the current review.');
            const catalog=deps.catalog ?? (await store()).purchasingCatalog;
            const vendors=await catalog.vendors(scope.organizationId,state.selections.vendorChoice ?? state.effective.vendorName ?? '');
            const vendor=vendors.length===1 ? vendors[0]! : null;
            const candidates=vendor ? await catalog.materials(scope.organizationId,vendor.id,effective.vendorSku,effective.description,null) : [];
            return {status:'succeeded',result:{status:'succeeded',data:{version:state.version,lineIndex:index,original:{attachmentId:id,sha256:file.original.sha256},source,effective,
              vendor,candidates:candidates.slice(0,12),candidateLimit:12,selectedMaterial:state.selections.materials[index] ?? null,dismissedMaterials:state.selections.dismissedMaterials?.[index] ?? [],
              reviewedCitations:state.semanticUnitEvidence?.find(e=>e.lineIndex===index)?.references ?? [],requiresGo:false}}};
          }
          if (transcribing && sameSource && digest(prior!.state.source) !== digest(req.evidence)) return reject("Inspect the saved review. Use revise_evidence for omitted printed checkpoints or correct for staff changes; do not replace the transcription.");
            let source = transcribing ? req.evidence : prior!.state.source;
            let effectiveRevision:Evidence|undefined;
            let resolvedAdditions:EvidenceRevisionAddition[]|undefined;
           if (req.mode==='revise_evidence') {
             if (!extracted?.complete) return reject('The original text is incomplete. Verify the missing amount against the original.');
             const revised=revisePurchasingEvidence(source,prior!.state.effective,extracted.text,req.additions);
              if (!revised.ok) return {...reject(`${revised.path}: ${revised.message}`),failureCode:revised.reason};
              resolvedAdditions=revised.resolvedAdditions;
             source={...source,otherSourceValues:revised.sourceOtherSourceValues};
             effectiveRevision={...prior!.state.effective,otherSourceValues:revised.effectiveOtherSourceValues};
           }
          if (!vendorPurchasingEvidenceSchema.safeParse(source).success) return reject('This saved transcription uses unsupported unit evidence. Start a fresh review with the original.');
           const printedCurrency=cached ? cached.printedCurrency ?? null : currencyInOriginalText(extracted!.text);
          if (req.mode==='correct' && req.changes.header?.currency!==undefined && (printedForeignCurrency(source.currency) || (printedCurrency && printedCurrency!=='$')) && req.changes.header.currency!==source.currency) {
           return reject('A staff correction cannot replace an explicit printed currency. Review the original or supply a corrected vendor document; no amounts were converted.');
         }
          const base: {effective:Evidence;selections:Selections} = sameSource ? {...prior!.state,effective:effectiveRevision ?? prior!.state.effective} : {effective:source,selections:{materials:{}}};
         const catalog = deps.catalog ?? (await store()).purchasingCatalog;
          let staffTaxAnswer = sameSource ? prior!.state.staffTaxAnswer : undefined;
          let modelInterpreted=false;
         if (req.mode==='correct') {
           const state=prior!.state;
            const message=context.goal.trim(), patch=req.changes;
              if (!message || message.toUpperCase()==='GO') return reject('Use only the current staff turn for a proposed correction.');
             const choice=destinationChoice(message);
             if (choice && patch.target!==choice) return reject('Use the destination selected on this turn.');
             const currencyOnly=Object.keys(patch).length===1 && Object.keys(patch.header ?? {}).length===1 && patch.header?.currency==='USD' && message==='USD';
             // Prose may propose metadata and catalog matches, not replace commercial evidence.
             let supported=!patch.otherCharges && Object.keys(patch.header ?? {}).every(k=>['vendorName','invoiceRef','documentDate','poNumber'].includes(k)) &&
               (patch.lines ?? []).every(l=>Object.keys(l.changes).every(k=>k==='description' || k==='vendorSku'));
             supported ||= currencyOnly;
             modelInterpreted=!(currencyOnly || choice && Object.keys(patch).length===1);
           if (answeringTax) {
             const current=await resolvePurchasingReview(scope.organizationId,state.effective,state.selections,catalog,id,printedCurrency,state.nonUsd,extracted?.complete ? extracted.text : undefined,state.modelProposals);
             if (!currentTaxQuestion(state,current)) return reject('The financial question or material terms changed. Inspect the review again.');
             const outstanding=context.task?.missingInformation;
              if (outstanding?.length!==1 || outstanding[0]!==taxSubject(state)) return reject('No matching active tax question. Use the tax amount control on the current review.');
              if (context.goal.trim().length<=300) {
               const interpreted=pendingPurchasingAnswer(req.changes,context.goal,'tax');
               if (interpreted!=='unsupported') {
                  supported=true;
                  modelInterpreted=false;
                   staffTaxAnswer={questionVersion:state.version,utterance:context.goal.trim(),amount:req.changes.header!.tax!,basis:'numeric'};
               }
             }
           }
             if (!supported) return reject(answeringTax ? 'The tax amount is still missing. Enter the amount in USD, including 0 if none was charged.' : 'Commercial terms cannot be changed by a proposed correction. Check the original, use the displayed amount control, or resolve the discrepancy in native purchasing.');
           if (req.changes.header?.tax!==undefined && staffTaxAnswer?.amount!==req.changes.header.tax) staffTaxAnswer=undefined;
         }
        const explicitDestination=destinationChoice(context.goal.trim());
         if (req.mode==='prepare' && sameSource && base.selections.target && req.target!==base.selections.target) return reject('The saved destination differs. Inspect the review and use a versioned correction to change it.');
         const initialChoice = req.mode === 'prepare' && !base.selections.target ? {target:req.target} : null;
         const supported = initialChoice && originalObjective && currentMessage.toUpperCase()!=='GO' && originalObjective.toUpperCase()!=='GO';
         if (supported) {
           const choice=explicitDestination ?? destinationChoice(originalObjective);
           if (choice && choice!==initialChoice.target) return reject('The proposed destination differs from the selected destination.');
           modelInterpreted=!choice;
         }
           const correctedBase = req.mode === "correct" ? correctPurchasingReview(base.effective,base.selections,req.changes) : supported ? correctPurchasingReview(base.effective,base.selections,initialChoice!) : {...base,selections:{...base.selections,...(!base.selections.target && {targetPending:true})}};
         let effective=correctedBase.effective;
          const selections=correctedBase.selections;
           const savedProposals=sameSource ? prior!.state.modelProposals ?? [] : [];
           const modelProposals=(req.mode==='propose' ? [...savedProposals.filter(p=>!req.proposals.some(next=>next.lineIndex===p.lineIndex)),...req.proposals].sort((a,b)=>a.lineIndex-b.lineIndex) : savedProposals).filter(p=>
            digest(effective.lines[p.lineIndex])===digest(source.lines[p.lineIndex]) && !(req.mode==='correct' && (req.changes.vendorChoice || req.changes.header?.vendorName!==undefined || req.changes.lines?.some(l=>l.index===p.lineIndex))));
          const nonUsd=!!(sameSource && prior?.state.nonUsd);
         let acknowledgement:string|undefined;
         let searchChoices: PurchasingMaterialSelection['lines'][number]['candidates'] | undefined;
         if (interaction) {
            const input = interaction.input;
            if (req.mode!=='resume_review' || !prior || prior.id!==input.reviewId || prior.state.review || prior.state.version!==input.expectedVersion || id!==input.sourceAttachmentId) return reject('Stale review.');
              const current = await resolvePurchasingReview(scope.organizationId,effective,selections,catalog,id,printedCurrency,nonUsd,extracted?.complete ? extracted.text : undefined,modelProposals);
             if (input.action==='currency') return reject('Inspect the review for the current currency source.');
              if (input.action==='separate') {
                if (prior.state.fieldPrompt?.field!=='separate' || !current.candidateNumbers.length || digest(prior.state.candidateNumbers)!==digest(current.candidateNumbers)) return reject('Possible duplicates changed. Inspect the current review.');
                selections.target='draft'; selections.separateFrom=[...current.candidateNumbers]; delete selections.targetPending;
                acknowledgement=`Separate draft selected after reviewing ${current.candidateNumbers.join(', ')}.`;
              } else if (input.action==='tax') {
                 if (!currentTaxQuestion(prior.state,current)) return reject('The financial question or material terms changed. Inspect the review again.');
                const amount=purchaseChargeAmount.safeParse(input.amount);
                if (!amount.success) return reject('Enter a nonnegative tax amount with at most two decimal places.');
                effective={...effective,tax:amount.data};
                acknowledgement=`Tax recorded as ${amount.data} USD.`;
             } else if (input.action==='unit') {
              const index=input.lineIndex;
             const shown=prior.state.unitPrompt;
             if (!shown || shown.lineIndex!==index || shown.materialId!==input.materialId || current.vendor?.id!==shown.vendorId) return reject('Unit decision changed.');
             if (input.decision==='resume') {
               if (shown.stage!=='correction') return reject('No native correction is pending.');
               const line=effective.lines[index]!;
               const rows=await catalog.materials(scope.organizationId,shown.vendorId,line.vendorSku,line.description,selections.materials[index] ?? null);
                if (rows.length!==1 || rows[0]?.id!==shown.materialId) return reject('The material for this line changed. Inspect the review again.');
                acknowledgement=`Reloaded the saved Material terms for line ${index+1}.`;
             } else {
               const q=current.unitQuestions.find(q=>q.lineIndex===index && q.materialId===input.materialId);
               if (shown.stage!=='question' || !q || q.factsFingerprint!==shown.factsFingerprint || !current.blockers[0]?.startsWith(`Line ${index+1}:`)) return reject('Unit terms changed. Inspect the review again.');
               if (input.decision==='yes') {
                 if (!q.canConfirm || !q.nativePoUnit || !q.conversion) return reject('Correct the native Material terms first.');
                    selections.unitEvidence={...selections.unitEvidence,[index]:confirmPurchasingUnit(q,{purchaseUnitsPerItem:1,nativePoUnit:q.nativePoUnit,inventoryUnitsPerPurchaseUnit:q.conversion})};
                   if (selections.unitInterpretationDeclined) { selections.unitInterpretationDeclined = {...selections.unitInterpretationDeclined}; delete selections.unitInterpretationDeclined[index]; }
                   acknowledgement=`Confirmed the purchase unit for ${q.materialName} on line ${index+1}.`;
                } else if (input.decision==='no' || input.decision==='correct') {
                  selections.unitInterpretationDeclined={...selections.unitInterpretationDeclined,[index]:shown.materialId};
               }
             }
           } else {
            const index=input.lineIndex;
            const displayed = prior.state.materialChoices?.find(line=>line.lineIndex===index);
            if (!displayed || !current.vendor || current.vendor.id!==prior.state.choiceVendorId || !current.materialChoices.some(line=>line.lineIndex===index)) return reject('Line is no longer awaiting a material choice.');
           const dismissed = selections.dismissedMaterials?.[index] ?? [];
           const choices = await interaction.choices(current.vendor.id,effective.lines[index]!,dismissed);
           if (input.action==='search') searchChoices=choices;
           else {
             const candidate=displayed.candidates.find(c=>c.materialId===input.materialId);
             if (!candidate || dismissed.includes(input.materialId) || !choices.some(c=>digest(c)===digest(candidate))) return reject('Material choice changed.');
             if (input.action==='select' && candidate.dimensionConflict) return reject('Choose a material matching the source dimensions.');
             const corrected=correctPurchasingReview(effective,selections,{lines:[{index,changes:{},materialChoice:input.action==='select' ? input.materialId : null}]});
             Object.assign(selections,corrected.selections);
             delete selections.separateFrom;
             if (input.action==='dismiss') {
               if(dismissed.length>=100) return reject('Too many dismissed candidates for this line.');
               selections.dismissedMaterials={...selections.dismissedMaterials,[index]:[...dismissed,input.materialId]};
            }
           }
          }
         }
         if (!sameSource && extracted && source.poNumber && !printedPoNumber(source.poNumber,extracted.text)) selections.unconfirmedPoNumber = true;
          if (effective.documentDate === null && !selections.defaultIssueDate && selections.target === 'draft') selections.defaultIssueDate = nativeDraftIssueDateDefault();
          const unchecked = extracted?.rasterPages?.filter(page => {
            const regions = extracted.pdfRasterPages?.find(p=>p.pageNumber===page)?.regions;
            return !regions?.length || regions.some(r=>r.kind!=='item_adjacent_candidate' || !source.lines.some(l=>l.vendorSku && r.candidateText.some(t=>t.trim()===l.vendorSku!.trim())));
          });
          const conflict = extracted && !extracted.complete && extracted.original.mimeType === 'application/pdf' ? readablePdfDiscrepancy(source,extracted.text) : null;
          const textReason = extracted ? conflict || purchasingAttestationReason(source,extracted.text,extracted.complete) : null;
          const visualGap = !textReason && extracted && (unchecked?.length ? `Check the image region on PDF page ${unchecked.join(', ')} for amounts or terms not present in the selectable text.` : purchasingAttestationReason(source,extracted.text,extracted.complete,extracted.rasterPages));
          const reason = extracted ? textReason || visualGap || null : cached!.reason;
         const facts = await resolvePurchasingReview(scope.organizationId,effective,selections,catalog,id,printedCurrency,nonUsd,extracted?.complete ? extracted.text : undefined,modelProposals);
        if (facts.targetPending) selections.targetPending = true;
        if (facts.target?.kind === "draft" && !context.permissions.includes("assistant.purchasing.create_draft_from_vendor_document")) return {status:"permission_denied"};
        const visualDigest = digest({original:file.original,source,effective});
           const sourceChecks = extracted ? {version:2 as const,complete:extracted.complete && !visualGap,conflict:!!conflict,rasterPages:extracted.rasterPages ?? [],currencyFromOriginal:true as const,printedCurrency,reason,needsAttestation:!!reason,verbatim:verifyPurchasingEvidence(source,extracted.text),discount:/\b(?:discount|coupon|rebate|store credit)\b/i.test(extracted.text)} : cached!;
          const discrepancy = (sourceChecks.complete || ('conflict' in sourceChecks && sourceChecks.conflict)) && sourceChecks.reason ? `${sourceChecks.reason} Review the source discrepancy before GO.` : null;
         const visualReason = !discrepancy && (sourceChecks.reason ?? (!effective.subtotal && !effective.total ? 'Neither a subtotal nor a total is available.' : null));
         const visualNeeded = !!visualReason;
         const verificationQuestion = visualReason ? `${visualReason} After comparing the transcription with the original, does it match? Tell me what to correct if it doesn't. This check does not approve a PO.` : '';
         const outstanding = context.task?.missingInformation;
          const answeringVerification = prior && req.mode === "resume_review" && prior.state.blockers[0] === verificationQuestion && outstanding?.length === 1 && outstanding[0] === verificationSubject(prior.state)
           && !facts.blockers.length && digest(prior.state.matches) === digest(facts.matches) && affirmsTranscription(context.goal);
          const corrected = interaction?.input.action==='select' || interaction?.input.action==='unit' || req.mode === "correct" && digest({effective,selections}) !== digest({effective:base.effective,selections:base.selections});
          const visualVerification = visualNeeded && cached && !corrected && (prior!.state.visualVerification === visualDigest || answeringVerification) ? visualDigest : null;
          if (discrepancy) facts.blockers.push(discrepancy);
          else if (visualNeeded && !visualVerification) facts.blockers.push(verificationQuestion);
        else if (!visualNeeded && !sourceChecks.verbatim) facts.blockers.unshift("The verbatim fields were not found in the extracted original. Supply a corrected readable original before GO.");
        if (facts.target?.kind === "draft" && sourceChecks.discount) facts.blockers.unshift("This source mentions a discount or credit. Do not silently drop it or represent it as a positive charge; review natively or associate the original to an existing PO.");
        let duplicate: {poNumber:string;purchaseOrderId:string;documentId:string}|null = null;
        if (facts.vendor) {
           const identity = await (deps.identity ?? (await import("../purchasing/vendorDocumentService")).readVendorDocumentIdentity)({organizationId:scope.organizationId,vendorId:facts.vendor.id,invoiceRef:effective.invoiceRef,sha256:file.original.sha256,attachmentId:id});
            if ((interaction || answeringTax) && identity.status!=='new') return reject('Document identity has changed. Inspect the review again.');
          if (identity.status === "conflict") facts.blockers.unshift("A different original or vendor identity conflicts with this document. Review the existing purchasing record.");
          if (identity.status === "duplicate") { duplicate=identity; facts.blockers.unshift(`Already associated with ${identity.poNumber}; no new PO or association is needed.`); }
        }
         const documentLabel = {estimate:"Estimate (not a final invoice)",order_confirmation:"Vendor order confirmation (not proof of payment or receipt of goods)",final:"Final vendor document",unknown:"Unclassified document"}[facts.kind];
          const currencyLabel=facts.currency?.label ?? `Document currency: ${printedCurrency ?? 'not printed'}; existing PO amounts are unchanged.`;
          const taxInterpretation = staffTaxAnswer?.basis==='interpretation' ? `Proposed tax: ${staffTaxAnswer.amount} USD from “${staffTaxAnswer.utterance}”. Confirm this interpretation when approving the draft.` : undefined;
           const selectionHistory=[...(sameSource ? prior!.state.selectionHistory ?? [] : [])];
           const patch=req.mode==='correct' ? req.changes : supported ? initialChoice : null;
           if (patch) {
             if(selectionHistory.length>=100) return reject('Start a new review to record further selections.');
              selectionHistory.push({basis:modelInterpreted?'model':'staff',fromVersion:prior?.state.version ?? 0,quote:initialChoice && !explicitDestination ? originalObjective! : currentMessage,changes:patch});
           }
           const destinationBasis=selectionHistory.filter(h=>h.changes.target).at(-1)?.basis;
           const summary = `${documentLabel} ${effective.invoiceRef ?? "(reference missing)"} from ${facts.vendor?.name ?? effective.vendorName ?? "unknown vendor"}: ${facts.targetPending ? "PO destination not yet selected" : `${destinationBasis==='staff'?'Staff-selected destination':'Proposed destination awaiting GO'}: ${(facts.target?.kind === "existing" || selections.target === "existing") ? `associate original to ${effective.poNumber ?? "the selected PO"}` : "prepare a draft PO and associate original"}`}. ${currencyLabel} No receiving or inventory changes.${taxInterpretation ? ` ${taxInterpretation}` : ''}`;
        const fmt = (s: string|null) => s ?? "not supplied";
        const parameters = [{label:"Original",value:file.original.fileName},{label:"Printed document title / classification",value:`${fmt(source.documentTitle)} / ${facts.kind}`},{label:"Vendor",value:fmt(effective.vendorName)},{label:"Matched vendor",value:fmt(facts.vendor?.name ?? null)},{label:"Vendor reference / PO number",value:`${fmt(effective.invoiceRef)} / ${fmt(effective.poNumber)}`},{label:"Date / currency",value:`${fmt(effective.documentDate)} / ${fmt(effective.currency)}`},
            ...effective.lines.map((l,i)=>({label:`Line ${i+1}`,value:`${fmt(l.vendorSku)} | ${fmt(l.description)} | ${fmt(l.quantity)} ${fmt(l.unit)} @ ${fmt(l.unitCost)}; extended ${fmt(l.lineTotal)}. ${facts.matches.filter(v=>v.startsWith(`Line ${i+1}:`)).join('\n') || "No match"}\nSource excerpt: ${l.excerpt}`})),
          {label:"Totals",value:`Subtotal ${fmt(effective.subtotal)}; tax ${fmt(effective.tax)}; freight ${fmt(effective.freight)}; other ${effective.otherCharges.map(c=>`${c.description}: ${fmt(c.amount)}`).join(", ") || "none listed"}; total ${fmt(effective.total)}`}];
           if (facts.target?.kind === 'draft' && facts.target.data.expectedTaxProvisional) parameters.push({label:'Expected tax',value:'Not stated on the confirmation. The tracking draft uses provisional tax for its expected total; no actual tax, receipt or payment is recorded.'});
           if(sourceChecks.rasterPages?.length) parameters.push({label:'PDF evidence',value:`Selectable text checked; image contents on pages ${sourceChecks.rasterPages.join(', ')} were not visually verified.`});
           parameters.push({label:'Printed currency',value:fmt(printedCurrency)},{label:'Applied currency',value:facts.currency?.basis ?? 'Not applied (existing PO)'},{label:'Currency provenance',value:currencyLabel},...(effective.otherSourceValues ?? []).map(c=>({label:`Additional source value: ${c.description}`,value:fmt(c.amount)})));
          if (!effective.documentDate && selections.defaultIssueDate && (selections.target === "draft" || (!effective.poNumber && selections.target !== "existing"))) parameters.push({label:"Draft PO issue date",value:`${selections.defaultIssueDate} (native PO default; not a date printed on the document)`});
         const materialHandoff = !duplicate && facts.missingMaterialLines.length && context.permissions.includes("assistant.materials.create")
           ? `No material matched for ${facts.missingMaterialLines.length === 1 ? "line" : "lines"} ${facts.missingMaterialLines.map(i=>i+1).join(", ")}. You can identify an existing material, or ask to review available Material setup options separately. Nothing will be created from this document.` : null;
         if (materialHandoff) parameters.push({label:"Material matching",value:materialHandoff});
        if (visualNeeded) parameters.unshift({label:"Transcription",value:visualVerification ? "Checked by staff against complete original; not machine-verified." : "Unverified transcription. Compare all fields against original."});
          const changes=(before:Record<string,unknown>,after:Record<string,unknown>,prefix:string) => Object.entries(before).filter(([k,v])=>!Array.isArray(v)&&digest(v)!==digest(after[k])).map(([k,v])=>({label:`Correction: ${prefix}${k}`,value:`Source: ${fmt(v as string|null)}; reviewed: ${fmt(after[k] as string|null)}`}));
          parameters.push(...changes(source,effective,"").filter(c=>!staffTaxAnswer || c.label!=='Correction: tax'),...source.lines.flatMap((l,i)=>changes(l,effective.lines[i]!,`line ${i+1} `)));
         if (staffTaxAnswer) parameters.unshift({label:'Staff tax reply / proposed tax',value:`Source: ${fmt(source.tax)}; staff reply: “${staffTaxAnswer.utterance}”; ${taxInterpretation ? 'model-proposed' : 'staff-supplied'} tax: ${staffTaxAnswer.amount} USD.`});
        const formatCharges=(charges:Evidence["otherCharges"])=>charges.map(c=>`${c.description}: ${fmt(c.amount)}`).join("; ") || "none listed";
        if(digest(source.otherCharges)!==digest(effective.otherCharges)) parameters.push({label:"Other charges corrected",value:`Source: ${formatCharges(source.otherCharges)}; reviewed: ${formatCharges(effective.otherCharges)}`});
         if (facts.target?.kind === "draft") parameters.push({label:"Native draft defaults",value:"Unissued; no receipts. Header charges use native value allocation including freight; recorded as expected, not actual costs."});
         // Native documentType selects reference validation; the reviewed business kind remains in state and the preview.
         const documentType: Review["documentType"] = facts.kind === 'order_confirmation' ? 'order_confirmation' : facts.kind === "estimate" ? "estimate" : "final";
          const review = facts.target && facts.vendor && facts.kind !== "unknown" && !facts.blockers.length ? {vendorId:facts.vendor.id,invoiceRef:effective.invoiceRef,documentType,documentDate:/^\d{4}-\d{2}-\d{2}$/.test(effective.documentDate ?? "") ? effective.documentDate : null,original:file.original,target:facts.target,reviewedMaterials:facts.reviewedMaterials,separateDraftConfirmed:!!facts.candidateNumbers.length && !!selections.separateFrom?.length,summary,parameters} : null;
        const version = (prior?.state.version ?? 0)+1;
           const offerDecision = req.mode!=='extract' && !duplicate && !review && context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document');
           const materialChoices = offerDecision ? facts.materialChoices.map(line=>searchChoices && interaction?.input.action==='search' && line.lineIndex===interaction.input.lineIndex ? {...line,candidates:searchChoices} : line) : [];
            const unit = offerDecision ? facts.unitQuestions.find(q=>facts.blockers[0]?.startsWith(`Line ${q.lineIndex+1}:`) && !facts.materialChoices.some(choice=>choice.lineIndex===q.lineIndex)) : undefined;
          const decision=interaction?.input.action==='unit' ? interaction.input.decision : undefined;
          const stage:PurchasingUnitDecision['stage'] = decision==='no' || decision==='correct' || (!decision && prior?.state.unitPrompt?.stage==='correction' && unit && prior.state.unitPrompt.factsFingerprint===unit.factsFingerprint) ? 'correction' : 'question';
           const unitPrompt=unit && {lineIndex:unit.lineIndex,materialId:unit.materialId,vendorId:facts.vendor!.id,factsFingerprint:unit.factsFingerprint,stage};
           if (unit) {
             const label = (value:string|null|undefined) => value?.trim() || 'Not configured';
             for (const [field,value] of Object.entries({Name:unit.materialName,Form:unit.materialForm,'Purchase unit':unit.purchaseUnit,'Inventory unit':unit.inventoryUnit,'Inventory units per purchase unit':unit.conversion,'Width (in)':unit.width,'Roll length (ft)':unit.rollLengthFt})) {
               parameters.push({label:`Material: ${field}`,value:label(value)});
             }
           }
             const field=offerDecision ? (facts.blockers[0]?.startsWith('A native PO may') ? 'separate' : nextField(facts.blockers[0],effective)) : undefined;
            const fieldPrompt:PurchasingState['fieldPrompt']=field && {field,factsFingerprint:fieldFacts(facts),catalogFingerprint:digest(facts.catalogLines),materialIds:facts.reviewedMaterials.map(m=>m.id)};
            const next = {source,effective,selections,sourceChecks,currency:facts.currency,candidateNumbers:facts.candidateNumbers,...(nonUsd && {nonUsd:true as const}),...(fieldPrompt && {fieldPrompt}),...(materialChoices.length && {materialChoices,choiceVendorId:facts.vendor!.id}),...(unitPrompt && {unitPrompt}),visualVerification,original:file.original,kind:facts.kind,matches:facts.matches,blockers:facts.blockers,review};
             const sourceRevisions=sameSource ? [...prior!.state.sourceRevisions ?? []] : [];
              if(req.mode==='revise_evidence' && resolvedAdditions) sourceRevisions.push({fromVersion:req.expectedVersion,additions:resolvedAdditions});
               for(const entry of selectionHistory) parameters.push({label:entry.basis==='staff'?'Staff selection':'Model proposal awaiting GO',value:`${entry.quote} | ${JSON.stringify(entry.changes)}`});
                 const snapshot = {...next,...(originalObjective && {originalObjective}),selectionContract:4 as const,...(selectionHistory.length && {selectionHistory}),...(sourceRevisions.length && {sourceRevisions}),...(staffTaxAnswer && {staffTaxAnswer}),...(modelProposals.length && {modelProposals}),...(facts.semanticUnitEvidence.length && {semanticUnitEvidence:facts.semanticUnitEvidence})};
          const unchanged = !interaction && prior && digest({...prior.state,version:0,fingerprint:""}) === digest({...snapshot,version:0,fingerprint:""});
         const state:PurchasingState = unchanged ? prior.state : {...snapshot,version,fingerprint:digest({scope,version,...snapshot})};
         const proposalId = unchanged ? prior.id : await (deps.saveState ?? (await store()).savePurchasingState)(scope,prior?.state.version ?? 0,state);
         if (req.mode==='extract') return {status:'succeeded',result:{status:'succeeded',data:{reviewKind:'vendor_purchasing',version:state.version,source,effective,original:file.original,originalObjective,target:null,coverage:sourceChecks,requiresGo:false}}};
            // Report provenance separately from the transcription and the native proposal.
            // None of these fields are accepted back as proof of a write or staff decision.
            const provenance = {
              original: {attachmentId:id, sha256:file.original.sha256, fileName:file.original.fileName},
              coverage: {complete:sourceChecks.complete === true, rasterPages:sourceChecks.rasterPages ?? [], reason:sourceChecks.reason ?? null, staffVerified:!!visualVerification},
               originalObjective, printedCurrency, sourceRevisions, staffTaxAnswer:staffTaxAnswer ?? null, selectionHistory,
              ...(context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document') && {materialUnits:{sourceCitations:facts.semanticUnitEvidence, recordedStaffConfirmations:selections.unitEvidence ?? {}}}),
            };
            const data = {reviewKind:"vendor_purchasing",version:state.version,kind:facts.kind,source,effective,provenance,currency:facts.currency,matches:facts.matches,blockers:facts.blockers,duplicate,response:summary,...(materialHandoff && {materialHandoff}),requiresGo:!!review};
           const result = {status:"succeeded" as const,data};
          if (!interaction && !duplicate && !review && sourceChecks.complete && missingSourceCheckpoint(source,reason) && !options.offered?.has(`source:${state.fingerprint}`)) {
            options.offered?.add(`source:${state.fingerprint}`);
             return {status:"succeeded",result:{status:"succeeded",data:{...data,evidenceRevision:{mode:'revise_evidence',expectedVersion:state.version,attachmentId:id,reason},next:'Inspect the original for the printed checkpoint. If omitted, submit its label, amount and a distinguishing original excerpt via revise_evidence. A before-tax checkpoint is not a final total. If the figures conflict, report the discrepancy.'}}};
          }
             // A failed citation is a human fallback for that line, not a veto on investigating other lines.
             const catalogLines = sourceChecks.complete && stage==='question' && !review && !duplicate && /^Line \d+:/.test(facts.blockers[0] ?? '') &&
               context.permissions.includes('assistant.purchasing.create_draft_from_vendor_document') ? facts.catalogLines.filter(({lineIndex,candidates})=>
                 candidates.length===1 && facts.unitQuestions.some(q=>q.lineIndex===lineIndex && q.canConfirm && selections.unitInterpretationDeclined?.[lineIndex]!==q.materialId) &&
                 !modelProposals.some(p=>p.lineIndex===lineIndex) && !facts.materialChoices.some(choice=>choice.lineIndex===lineIndex) &&
                 digest(source.lines[lineIndex])===digest(effective.lines[lineIndex])) : [];
             if (catalogLines.length && !options.offered?.has(state.fingerprint) && (!interaction || interaction.input.action!=='search' && interaction.input.action!=='dismiss')) {
               if (interaction) {
                 const message = [acknowledgement, 'The remaining material terms can be checked against the original. If preparation does not resume automatically, reply “Continue preparing this draft”. No PO has been created.'].filter(Boolean).join(' ');
                 return {status:'succeeded',result,presentation:{cards:[{kind:'missing_information',title:'Continue vendor document review',summary:message,sourceLinks:[],details:{reviewKind:'vendor_purchasing',continuePreparation:true,reviewId:proposalId,expectedVersion:state.version,sourceAttachmentId:id}}]}};
               }
               options.offered?.add(state.fingerprint);
                return {status:'succeeded',result:{...result,data:{...data,catalogLines,next:'Use one propose call for supported remaining lines with this version and original fragments; if unresolved, use resume_review for the staff question.'}}};
           }
         if (!review) parameters.push(...facts.blockers.map(value => ({label:"Still needed",value})));
          if (!review) {
             const blocker = facts.blockers[0];
              const materialLine = /^Line (\d+):/.exec(blocker ?? "");
              const activeChoice = materialLine && materialChoices.find(choice => choice.lineIndex === Number(materialLine[1]) - 1);
              const line = activeChoice && effective.lines[activeChoice.lineIndex];
                const unitQuestion = unit && `Line ${unit.lineIndex+1}: ${unit.materialName}. The supplier lists “${unit.supplierUnit}”. The Material lists ${unit.purchaseUnit ?? 'no purchase unit'}${unit.materialForm==='roll' ? `, ${unit.width ?? '?'} in wide by ${unit.rollLengthFt ?? '?'} ft long` : ''}, and ${unit.conversion ?? 'no conversion'} ${unit.inventoryUnit ?? '(unknown inventory unit)'} per purchase unit. ${stage==='correction' ? 'Review or correct the native Material, then resume to reload its saved terms.' : unit.canConfirm ? `Does one supplier ${unit.supplierUnit} mean one native ${unit.nativePoUnit} with that inventory conversion?` : 'The terms cannot be confirmed as shown. Review the native Material or choose a different match.'}`;
                  const fieldQuestion=field==='separate' ? blocker : field==='tax' ? 'How much tax did the vendor charge in USD? Enter 0 if none was charged.' : undefined;
                   const question = fieldQuestion ?? unitQuestion ?? (line && materialLine ? `Which existing material should line ${materialLine[1]} (${line.description ?? line.vendorSku ?? "description missing"}) use? Choose a match or search by name or SKU.${materialHandoff ? " If it is new, you can review Material setup options separately." : ""}` : blocker?.startsWith('Confirm freight') ? 'Freight is missing. Supply a complete original or enter the verified charge in native purchasing.' : blocker);
             const verifying = question === verificationQuestion;
                 if (req.mode === "resume_review" && unchanged && !verifying && blocker!==discrepancy && !unit && !field) return {status:"succeeded",result};
               const materialSelection:PurchasingMaterialSelection|undefined = activeChoice ? {reviewId:proposalId,expectedVersion:state.version,sourceAttachmentId:id,lines:[activeChoice]} : undefined;
               const unitDecision:PurchasingUnitDecision|undefined=unit && unitQuestion ? {reviewId:proposalId,expectedVersion:state.version,sourceAttachmentId:id,lineIndex:unit.lineIndex,materialId:unit.materialId,stage,question:unitQuestion,canConfirm:unit.canConfirm && stage==='question'} : undefined;
                const fieldDecision:PurchasingFieldDecision|undefined=field && fieldQuestion ? {reviewId:proposalId,expectedVersion:state.version,sourceAttachmentId:id,field,question:fieldQuestion} : undefined;
                 return {status:"succeeded",result,...(question && !duplicate && {pendingQuestion:{subject:field==='tax' ? taxSubject(state) : verifying ? verificationSubject(state) : "vendor_purchasing.review",question}}),presentation:{cards:[{kind:"missing_information",title:"Vendor document review",summary:[acknowledgement,question || summary].filter(Boolean).join(' '),details:{reviewKind:"vendor_purchasing",sourceAttachmentId:id,question,parameters,...(acknowledgement && {acknowledgement}),...(fieldDecision && {fieldDecision}),...(materialSelection && {materialSelection}),...(unitDecision && {unitDecision})},sourceLinks:[]}]}};
          }
        const existing = review.target.kind === "existing" ? {action:purchasingCommandNames[0],purchaseOrderId:review.target.purchaseOrderId} : {action:purchasingCommandNames[1]};
         return {status:"succeeded",result,presentation:{cards:[{kind:"action_proposal",title:"Review vendor purchasing document",summary:[acknowledgement,summary].filter(Boolean).join(' '),sourceLinks:[],details:{reviewKind:"vendor_purchasing",sourceAttachmentId:id,parameters,...(acknowledgement && {acknowledgement})},plan:{...existing,vendorId:review.vendorId,proposalId,proposalFingerprint:state.fingerprint}}]}};
      } catch { return reject("Vendor document review is unavailable or changed. Verify the original, review version and selected lines. No purchasing records were changed."); }
}
