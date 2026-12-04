import { afterEach, beforeAll, expect, jest, test } from '@jest/globals';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { assistantContextEnvelopeSchema, purchasingFieldDecisionSchema, purchasingUnitDecisionSchema } from '@shared/assistantContracts';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';
import { extractAssistantAttachment } from '../services/assistantAttachmentExtraction';
import { OpenAiCompatibleBugReviewProvider } from '../services/ai/providers/configuredProvider';
import { createApplicationOperationTools } from '../services/assistant/applicationOperationTools';
import { createAssistantAttachmentAnalysisTools } from '../services/assistant/attachmentAnalysisTools';
import { createVendorPurchasingBinding, purchasingTextCoverage, runPurchasingReview, type PurchasingState } from '../services/assistant/vendorPurchasingBinding';
import { resolvePurchasingReview, type Catalog } from '../services/assistant/vendorPurchasingPreparation';
import type { AssistantOperatorSemanticTool } from '../services/assistant/operatorToolExecutor';

const scope = { organizationId: 'synthetic-shop', userId: 'synthetic-staff' };
const attachmentId = '00000000-0000-4000-8000-000000000042';
const operation = 'purchasing.prepare_vendor_document';
const endpoint = 'https://api.openai.com/v1/chat/completions';
const permissions = ['assistant.internal_staff', 'assistant.purchasing.attach_vendor_document', 'assistant.purchasing.create_draft_from_vendor_document'];
const applyVendorDocument = jest.fn(async () => { throw new Error('GO must never execute'); });
const original = jest.fn<() => Promise<{fileRecordId:string; fileName:string; mimeType:string; buffer:Buffer}>>();
jest.unstable_mockModule('../services/assistantImageAttachments', () => ({ readAssistantOriginal: original }));
const getAllOrdersPaginated = jest.fn(async () => ({ totalCount: 1, page: 1, pageSize: 1, totalPages: 1, hasNext: false, hasPrev: false,
  items: [{ order: { id: 'ord-7', orderNumber: 'SO-7', status: 'new', createdAt: '2026-12-02', total: '19.50' }, customer: { id: 'customer-7', companyName: 'Example Studio' } }] }));
jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule('../services/purchasing/vendorDocumentService', () => ({ applyVendorDocument }));
beforeAll(async () => {
  const { OrdersRepository } = await import('../storage/orders.repo');
  jest.unstable_mockModule('../storage/orders.repo', () => ({ OrdersRepository: class extends OrdersRepository { getAllOrdersPaginated = getAllOrdersPaginated as unknown as InstanceType<typeof OrdersRepository>['getAllOrdersPaginated']; } }));
});
const getCustomerSummary = jest.fn(async (org: string, id: string) => org === scope.organizationId && id === 'customer-7' ? {
  id, companyName:'Example Studio', isActive:true, status:'active', paymentTerms:'net_30', route:`/customers/${id}`, freshness:'2026-12-02T00:00:00Z', contacts:[], recentActivity:[] } : null);
jest.unstable_mockModule('../storage/assistantSearchCustomer.repo', () => ({ ASSISTANT_SEARCH_MAX_RESULTS_PER_CATEGORY:5,
  DrizzleAssistantSearchCustomerRepository:class { getCustomerSummary = getCustomerSummary; } }));
afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

type Step = { tool: string; status?: 'rejected'; args: Record<string, unknown> | ((previous: any) => Record<string, unknown>) };
// Only provider decisions and repository IO are scripted. Replay outputs must be
// from the real registered tools, not hand-written tool-result messages.
type Continuation = {task:NonNullable<AssistantOperatorTrustedContext['task']>; history:{role:'user'|'assistant';content:string}[]};
async function turn(goal: string, steps: Step[], tools: AssistantOperatorSemanticTool[], finish: string, prior?:Continuation) {
  const { ConfiguredAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
  const { AssistantOperatorRuntime } = await import('../services/assistant/operatorRuntime');
  const { createAssistantOperatorToolExecutor } = await import('../services/assistant/operatorToolExecutor');
  const decision = new ConfiguredAssistantOperatorDecisionProvider(scope.organizationId, new OpenAiCompatibleBugReviewProvider(), {
    resolveProvider: async () => ({ enabled: true, provider: 'openai', model: 'gpt-4o-mini', endpoint, mode: 'printershero_managed',
      source: 'printershero_managed_env', settings: null, feature: 'assistant', apiKey: 'not-a-key' }),
  });
  jest.spyOn(console, 'info').mockImplementation(() => {});
  const wire = jest.spyOn(globalThis, 'fetch');
  const bytes: number[] = [];
  wire.mockImplementation(async (url, init) => {
    expect(String(url)).toBe(endpoint);
    const raw = String(init?.body), body = JSON.parse(raw), i = bytes.length;
    bytes.push(Buffer.byteLength(raw));
    if (prior && i === 0) for (const message of prior.history) expect(raw).toContain(message.content);
    const outputs = body.messages.filter((m: any) => m.role === 'tool');
    expect(outputs.map((m: any) => m.tool_call_id)).toEqual(steps.slice(0, i).map((_, j) => `call_${j}`));
    outputs.forEach((output:any,j:number) => expect(JSON.parse(output.content).status).toBe(steps[j]!.status ?? 'succeeded'));
    const step = steps[i], args = typeof step?.args === 'function' ? step.args(JSON.parse(outputs.at(-1).content).data) : step?.args;
    const fn = step && body.tools.find((t: any) => t.function.name === step.tool || t.function.description.startsWith(`${step.tool}:`))?.function;
    if (step) expect(fn).toBeDefined();
    return Response.json({ choices: [{ index: 0, finish_reason: step ? 'tool_calls' : 'stop', message: step ? { role: 'assistant', content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: fn.name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: finish } }] });
  });
  const runtime = new AssistantOperatorRuntime(decision, createAssistantOperatorToolExecutor(undefined, tools), 8);
  const result = await runtime.run({ goal, taskId: 'fixture-task', conversationMessages:prior?.history, trustedContext: { goal, scope, conversationId: 'fixture-chat', correlationId: 'fixture-turn',task:prior?.task,
    actor: { userId: scope.userId, email: null }, permissions, context: assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/assistant',
      pageTitle: 'Assistant', capturedAt: '2026-12-01T00:00:00Z', unsavedChanges: false }) } });
  const expectedCalls=steps.filter(s=>s.tool!=='operator_ask_user');
  if (result.observations.length !== expectedCalls.length) {
    const data=result.observations.at(-1)?.result?.data as {blockers?:string[]}|undefined;
    throw new Error(`Operator stopped after ${result.observations.length}/${expectedCalls.length} tool calls: ${result.status}: ${result.response}; blockers: ${data?.blockers?.join(' ')}`);
  }
  expect(result.observations.map(o => [o.toolName, o.status])).toEqual(expectedCalls.map(s => [s.tool, s.status ?? 'succeeded']));
  console.log('Synthetic native operator', { goal, status: result.status, toolCalls: steps.length, providerCalls: bytes.length, requestBytes: bytes, totalBytes: bytes.reduce((a,b) => a+b,0) });
  expect(applyVendorDocument).not.toHaveBeenCalled();
  return { result, bytes };
}

const reported = 'I just purchased this stuff. I need a PO written for it to track it.';
// Rasterize locally before embedding: neither SVG markup nor the printed strings
// in these images enter the PDF text layer.
function raster(width:number,height:number,content:string) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/>${content}</svg>`)).png().toBuffer();
}
test.each([
  ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '', 'rejected correction then read original'],
  ...['0.00', ''].map(reply => ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', reply, 'postfixed omitted checkpoint']),
  ...['0.00', ''].map(reply => ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', reply, 'postfixed supplier rows']),
  ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '', 'fresh'],
  ['Cascade Supply', 'Please turn this confirmation into a draft purchase order.', 'CS-PAPER-7', 'CS-BLUE-4', '', 'fresh'],
  ...['raster-only total', 'omitted raster closing amount', 'image-only financial footer', 'scanned second page', 'omitted printed tax'].map(layout => ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '', layout]),
  ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '', 'footer metadata'],
  ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '', 'footer metadata plus omitted charge'],
  ['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', '0', 'footer metadata and unit Yes'],
  ...["It's tax free", '0.00'].flatMap(answer=>['fresh','legacy tax first'].map(order=>['GRIMCO', reported, 'BL-PP541507030', 'IM2201-54', answer, order])),
])('%s: %s (%s, %s); staff tax reply: "%s" (%s)', async (vendorName, goal, film, laminate, reply, order) => {
  const rejectFirst = order === 'rejected correction then read original';
  const revise = rejectFirst || order === 'postfixed omitted checkpoint';
  const postfixed = revise || order === 'postfixed supplier rows';
  const lines = [[film, 'Film', '2', '238.00', '476.00'], [laminate, 'Laminate', '3', '163.98', '491.94']].map(([vendorSku, name, quantity, unitCost, lineTotal]) => {
    if (postfixed) {
      const descriptionRows = name === 'Film' ? ['Briteline 70/30 Precision Perf', `54" x 150'`] : ['Briteline eSeries IM2201/IM2203', '54" x 50 yd'];
      const printed = [vendorSku, ...descriptionRows, `$${unitCost} /item ${quantity} /qty $${lineTotal} /total`];
      return {vendorSku, description:descriptionRows.join(' '), quantity, unit:'item', unitCost, lineTotal, excerpt:printed.join(' '), printed};
    }
    const description = vendorName === 'GRIMCO' ? (name === 'Film' ? 'Briteline 70/30 Precision Perf 54 in x 150 ft' : 'Briteline eSeries IM2201/IM2203 54 in x 50 yd') : `Coated ${name === 'Film' ? 'Ivory' : 'Blue'} Cover`;
    const unit = vendorName === 'GRIMCO' ? 'item' : 'carton';
    const packaging = unit === 'item' ? '' : '12 sheets per carton';
    const printed = [vendorSku, description, ...(packaging ? [packaging] : []), `${quantity} ${unit} @ ${unitCost} = ${lineTotal}`];
    return { vendorSku, description, quantity, unit, unitCost, lineTotal, excerpt: printed.join(' '), printed };
  });
  const reference = vendorName === 'GRIMCO' ? '36374766' : 'CONF-42';
  const printedTax=order.startsWith('footer metadata') && !reply; // Isolate completeness from provisional-tax policy.
  // Exercise the still-required final invoice tax control separately from tracking confirmations.
  const evidence = { documentTitle: reply && !postfixed ? 'Invoice' : 'Order Confirmation', vendorName, invoiceRef: reference, documentDate: '2026-12-01', poNumber: null, currency: null,
    subtotal: '967.94', tax: printedTax?'1.25':null, freight: '0.00', total: printedTax?'969.19':null, otherCharges: [], otherSourceValues:reply && !postfixed ? [] : [{description:'Total before tax',amount:'967.94'}],
    lines:lines.map(({printed, ...line}) => line) };
  const scanned = order === 'scanned second page', rasterTotal = order === 'raster-only total';
  const missingClose = order === 'omitted raster closing amount';
  const hiddenFooter = order === 'image-only financial footer';
  if (missingClose || revise) evidence.otherSourceValues=[];
  if (rasterTotal) Object.assign(evidence, { tax:'1.25', total:'969.19' });
  // Generated searchable PDF, not a supplier original. Each product occupies
  // several visual rows. Ordinary PDFs are flattened per page by production extraction.
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(new Date('2026-12-01T00:00:00Z'));
  pdf.setModificationDate(new Date('2026-12-01T00:00:00Z'));
  const photo=await pdf.embedPng(await raster(96,64,`<defs><linearGradient id="roll" x2="0" y2="1"><stop stop-color="#586d81"/><stop offset="35%" stop-color="#eef5fa"/><stop offset="100%" stop-color="#526475"/></linearGradient></defs>
    <rect x="18" y="10" width="60" height="44" fill="url(#roll)"/><ellipse cx="78" cy="32" rx="11" ry="22" fill="#e0d2b9"/><ellipse cx="78" cy="32" rx="5" ry="11" fill="#806749"/>`));
  for (let index=0;index<lines.length;index++) {
    const line=lines[index]!;
    const page = pdf.addPage([612,792]);
    if (postfixed || !reply) page.drawImage(photo,{x:485,y:postfixed ? (index===0 ? 485 : 570) : 540,width:72,height:48});
    const rows = [`${vendorName} | ${evidence.documentTitle}`, `Confirmation ${reference}    Date: 2026-12-01`,
      ...(index === 0 ? ['Bill to: Example Studio, 172 Sample Lane, Reno NV 89502', 'Ship to: Receiving, 63 Fixture Road, Sparks NV 89431',
        'Shipping method: Ground delivery to receiving dock', 'Payment method: VISA **** 4821'] : ['Ship to: Example Studio receiving dock']),
      'Product code / description                 Quantity / price / amount', ...line.printed,
      ...(index === 0 ? ['Continued on next page'] : ['Merchandise subtotal $967.94', 'Shipping $0.00', ...((reply && !postfixed) || missingClose ? [] : ['Total before tax $967.94'])]),
      ...(index===1 && printedTax ? ['Sales tax $1.25','Total $969.19'] : []),
      ...(index===1 && (rasterTotal || order==='omitted printed tax') ? ['Sales tax $1.25'] : []),
      ...(order.startsWith('footer metadata') ? index===0 ? ['Account number: **** 8174', 'Card ending in 4821', 'Phone: 800.555.0146'] :
        ['Shipping notice: Ground delivery', 'Tracking number: 785120438691', 'Ship to: Receiving, 63 Fixture Road, Sparks NV 89431',
          ...(order.endsWith('omitted charge') ? ['Handling fee: $12.80'] : [])] : []), `Page ${index+1} of 2`];
    if (index===1 && scanned) {
      const scan=await raster(612,792,rows.map((row,i)=>`<text x="42" y="${48+i*31}" font-size="14">${row}</text>`).join(''));
      page.drawImage(await pdf.embedPng(scan),{x:0,y:0,width:612,height:792});
    } else {
      rows.forEach((row,i) => page.drawText(row,{x:42,y:744-i*31,size:11}));
      if (index===1 && (rasterTotal || missingClose)) {
        const strip=await raster(240,32,'<text x="4" y="24" font-size="20">Total $969.19</text>');
        page.drawImage(await pdf.embedPng(strip),{x:42,y:100,width:180,height:24});
      }
      if (index===1 && hiddenFooter) {
        const strip=await raster(240,64,'<text x="4" y="24" font-size="20">Sales tax $1.25</text><text x="4" y="52" font-size="20">Grand total $969.19</text>');
        page.drawImage(await pdf.embedPng(strip),{x:42,y:100,width:180,height:48});
      }
    }
  }
  const fileName = 'confirmation.pdf', buffer = Buffer.from(await pdf.save());
  const extracted = await extractAssistantAttachment(buffer, fileName);
  expect(extracted).toMatchObject({mimeType:'application/pdf',pageCount:2,scannedPageNumbers:scanned ? [2] : []});
  const coverage=purchasingTextCoverage(extracted);
  const imagePages=reply && !postfixed ? [] : [1,2];
  expect(extracted.coverageLimitations).toEqual(imagePages.map(pageNumber=>({code:'pdf_raster_content',pageNumber})));
  expect(coverage.rasterPages).toEqual(imagePages);
  if (scanned) expect(coverage.complete).toBe(false);
  const text = extracted.text;
  if (postfixed) {
    expect(text).toContain('$238.00 /item 2 /qty $476.00 /total');
    expect(text).toContain('$163.98 /item 3 /qty $491.94 /total');
    expect(text).not.toMatch(/\bUSD\b/i);
    expect(extracted.pdfRasterPages).toMatchObject(lines.map((l,i)=>({pageNumber:i+1,regions:[{kind:'item_adjacent_candidate',candidateText:expect.arrayContaining([l.vendorSku])}]})));
  }
  expect(text).toMatch(/\[PDF page 1\][\s\S]*4821/);
  expect(text.includes('Merchandise subtotal $967.94')).toBe(!scanned);
  expect(text.includes('Total before tax $967.94')).toBe((postfixed || !reply) && !scanned && !missingClose);
  if (rasterTotal || missingClose) expect(text).not.toContain('969.19');
  if (order==='omitted printed tax') expect(text).toContain('Sales tax $1.25');
  if (hiddenFooter) {
    expect(text).toContain('Merchandise subtotal $967.94 Shipping $0.00 Total before tax $967.94');
    expect(text).not.toMatch(/sales tax|grand total|1\.25|969\.19/i);
  }
  if (order.startsWith('footer metadata')) expect(text).toMatch(/476\.00.*Account number: \*\*\*\* 8174.*Card ending in 4821[\s\S]*491\.94.*Shipping notice: Ground delivery.*Tracking number: 785120438691.*89431/);
  expect(text).not.toMatch(/\bTax\s*[:$]?\s*0\.00/i);
  lines.forEach((line,index)=>expect(text.includes(line.excerpt)).toBe(index===0 || !scanned));
  original.mockResolvedValue({ fileRecordId: 'fixture-original', fileName, mimeType: 'application/pdf', buffer });
  const readFile = jest.fn(async () => ({ extracted, attachment: { id: attachmentId, fileName, mimeType: 'application/pdf' as const, sizeBytes: buffer.length } }));
  const saved: PurchasingState[] = [];
  const scoped = {...scope,conversationId:'fixture-chat'};
  const catalog:Catalog={ currency: async () => 'USD', vendors: async (org,name) => org === scope.organizationId && name === vendorName ? [{ id: 'vendor', name }] : [], orders: async () => [],
      materials: async (org,vendor,sku) => org === scope.organizationId && vendor === 'vendor' ? lines.filter(l => l.vendorSku === sku).map(l => ({ id: `mat-${l.vendorSku}`, name: l.description,
           sku: `INTERNAL-${l.vendorSku}`, vendorSku: l.vendorSku, skuMatch: 'vendor', preferredVendorId: vendor, ...(vendorName === 'GRIMCO' ? {type:'roll',materialForm:'roll',width:'54',rollLengthFt:'150',purchaseUnit:sku === film ? 'each' : 'roll',inventoryUnit:'square_foot',conversion:'675'} : {type:'sheet',materialForm:'sheet',purchaseUnit:'case',inventoryUnit:'sheet',conversion:'12'}) })) : [] };
  if (postfixed) {
    // Native catalog records exist independently of the provider's transcription.
    const rolls = [
      {id:'mat-BL-PP541507030', name:'Precision perforated film', sku:'PERF-54', vendorSku:'BL-PP541507030', purchaseUnit:'each'},
      {id:'mat-IM2201-54', name:'Clear laminate', sku:'LAM-54', vendorSku:'IM2201-54', purchaseUnit:'roll'},
    ];
    catalog.materials=async (org,vendor,sku) => org===scope.organizationId && vendor==='vendor' ? rolls.filter(r=>r.vendorSku===sku).map(r=>({...r,
      skuMatch:'vendor', preferredVendorId:'vendor', type:'roll', materialForm:'roll', width:'54', rollLengthFt:'150', inventoryUnit:'square_foot', conversion:'675'})) : [];
  }
  const deps:NonNullable<Parameters<typeof createVendorPurchasingBinding>[1]>={ catalog, readState: async reader => {expect(reader).toEqual(scoped);return saved.length ? {id:'fixture-review',state:saved[saved.length-1]!} : null;},
    saveState: async (writer, version, state) => { expect(writer).toEqual(scoped);expect(version).toBe(saved.length);saved.push(state); return 'fixture-review'; }, identity: async () => ({ status: 'new' }) };
  // Exercise the injected-reader path for the regression; controls retain the production original reader.
  if (hiddenFooter) deps.readOriginal=async (reader,id)=>{
    expect(reader).toEqual(scoped); expect(id).toBe(attachmentId);
    return {original:{attachmentId:id,fileRecordId:'fixture-original',fileName,mimeType:extracted.mimeType,sha256:createHash('sha256').update(buffer).digest('hex')},text,...purchasingTextCoverage(extracted)};
  };
  const options={ attachmentIds: [attachmentId], ...(revise && {offered:new Set<string>()}) };
  const binding = createVendorPurchasingBinding(options, deps);
  const args = { mode: 'prepare', target:'draft', staffQuote:goal, attachmentId, evidence };
  const steps:Step[] = [{ tool: 'application.operations', args: { operation } }, { tool: 'attachments.inspect', args: { attachmentId } },
    { tool: 'application.prepare_change', args: { operation, arguments: args } }];
  const propose:Step={tool:'application.prepare_change', args: data => ({operation, arguments:{mode:'propose', expectedVersion:data.version,
     proposals:lines.flatMap((l,i) => {
       if (order==='footer metadata and unit Yes' && i===0) return [];
      const entry=data.catalogLines.find((row:any)=>row.lineIndex===i);
       expect(entry?.candidates).toMatchObject([{id:`mat-${l.vendorSku}`,vendorSku:l.vendorSku}]);
      const [candidate]=entry.candidates;
      return [{lineIndex:i,materialId:candidate.id,purchaseUnit:candidate.purchaseUnit,quantity:l.quantity,unitCost:l.unitCost,
        sourceAttachmentId:attachmentId,references:l.printed.map(quote=>({quote}))}];
     })}})};
  const clickFirst=order==='footer metadata and unit Yes';
  const tools=[...createApplicationOperationTools([binding]), ...createAssistantAttachmentAnalysisTools({ readFile })];
  if (revise) {
    let handoff:{mode:'revise_evidence';expectedVersion:number;attachmentId:string};
    let secondPage:number;
    // Use the inspected document's character range, not its fixture buffer or a page-relative quote.
    steps[2]!.args=inspection=>{
      secondPage=inspection.startCharacter + inspection.text.indexOf('[PDF page 2]');
      expect(secondPage).toBeGreaterThan(inspection.startCharacter);
      return {operation,arguments:args};
    };
    const captureHandoff=(data:any)=>{
      expect(data).toMatchObject({requiresGo:false,source:{tax:null,otherSourceValues:[]},version:expect.any(Number)});
      expect(data.evidenceRevision).toMatchObject({mode:'revise_evidence',expectedVersion:data.version,attachmentId,reason:expect.stringMatching(/before tax/i)});
      const {mode,expectedVersion,attachmentId:id}=data.evidenceRevision;
      handoff={mode,expectedVersion,attachmentId:id};
    };
    const badCorrection:Step={tool:'application.prepare_change',status:'rejected',args:data=>{
      captureHandoff(data);
      return {operation,arguments:{...handoff,additions:[{description:'Total before tax',amount:'976.94',quote:'Total before tax $976.94'}]}};
    }};
    const reread:Step={tool:'attachments.inspect',args:data=>{
      if (!rejectFirst) captureHandoff(data);
      else expect(saved).toHaveLength(1);
      return {attachmentId:handoff.attachmentId,startCharacter:secondPage};
    }};
    const revision:Step={tool:'application.prepare_change',args:inspection=>{
      expect(inspection).toMatchObject({startCharacter:secondPage,omittedAfter:0,visualInspectionPerformed:false});
      const checkpoint=/(total before tax)\s+\$([\d,]+\.\d{2})/i.exec(inspection.text);
      if (!checkpoint) throw new Error('No printed checkpoint in page-two inspection');
      const [quote,description,amount]=checkpoint;
      return {operation,arguments:{...handoff,additions:[{description,amount,quote,offset:inspection.startCharacter+checkpoint.index}]}};
    }};
    // A new turn can resume citation review without supplying any missing tax.
    const first=reply ? await turn(goal,[...steps,{tool:'application.prepare_change',args:{operation,arguments:{mode:'resume_review'}}},propose],tools,'Nothing has been applied.') : null;
    const resolvedUnits=first && saved.at(-1)!.semanticUnitEvidence;
    if (first) expect(resolvedUnits).toHaveLength(2);
    const continuation=first && {history:[{role:'user' as const,content:goal},{role:'assistant' as const,content:first.result.response},{role:'user' as const,content:reply}],
      task:{id:'fixture-task',domain:'purchasing' as const,canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:first.result.missingInformation}};
    const priorData=first?.result.observations.at(-1)?.result?.data as {version:number}|undefined;
    const prepare:Step[]=priorData ? [{tool:'application.prepare_change',args:{operation,arguments:{mode:'resume_review'}}}] : steps;
    const resumedTools=first ? [...createApplicationOperationTools([createVendorPurchasingBinding(options,deps)]),...createAssistantAttachmentAnalysisTools({readFile})] : tools;
    const resumed=await turn(reply || goal,[...prepare,...(rejectFirst ? [badCorrection] : []),reread,revision,...(first ? [] : [propose])],resumedTools,'Review the draft before GO.',continuation ?? undefined);
    if (rejectFirst) expect(resumed.result.observations[prepare.length]).toMatchObject({status:'rejected',failureCategory:'business_validation',warning:expect.stringContaining('additions.0.')});
    const final=saved.at(-1)!;
    expect(saved.find(s=>s.version===handoff!.expectedVersion)).toMatchObject({source:{tax:null,otherSourceValues:[]},effective:{tax:null,otherSourceValues:[]},review:null});
    expect(final.sourceRevisions).toEqual([{fromVersion:handoff!.expectedVersion,additions:[{description:'Total before tax',amount:'967.94',quote:'Total before tax $967.94',offset:text.indexOf('Total before tax $967.94')}]}]);
    expect(saved.slice(0,-1).every(s=>s.review===null)).toBe(true);
    expect(final).toMatchObject({source:{...evidence,otherSourceValues:[{description:'Total before tax',amount:'967.94'}]},effective:{tax:null,total:null},blockers:[],
      semanticUnitEvidence:lines.map((l,i)=>({lineIndex:i,materialId:`mat-${l.vendorSku}`})),review:{target:{kind:'draft',data:{taxTotal:'0.00',shippingTotal:'0.00',lineItems:lines.map(l=>({vendorSku:l.vendorSku,quantityOrdered:l.quantity,unitCost:l.unitCost}))}}}});
    expect(final.review?.target.kind==='draft' && final.review.target.data.expectedTaxProvisional).toBe(true);
    if (first) expect(final.semanticUnitEvidence).toEqual(resolvedUnits);
    expect(resumed.result.observations.at(-1)).toMatchObject({result:{data:{requiresGo:true}},presentation:{cards:[{kind:'action_proposal',plan:{proposalFingerprint:final.fingerprint}}]}});
    expect([...(first?.result.observations ?? []),...resumed.result.observations].some(o=>o.presentation?.cards.some(c=>c.kind==='missing_information' && c.details?.unitDecision))).toBe(false);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(applyVendorDocument).not.toHaveBeenCalled();
    return;
  }
  const stopAtExtract=scanned || rasterTotal || missingClose || hiddenFooter || order==='legacy tax first';
  if (clickFirst) steps.push({tool:'application.prepare_change',args:{operation,arguments:{mode:'resume_review'}}});
  else if (!stopAtExtract) steps.push(propose);
  const { result, bytes } = await turn(goal, steps, tools, 'Review the purchasing details. Nothing has been applied.');
  expect(readFile).toHaveBeenCalledTimes(1);
  if (!hiddenFooter) expect(original).toHaveBeenCalledWith({ ...scope, conversationId:'fixture-chat' },attachmentId);
  if (!clickFirst) expect(saved).toHaveLength(stopAtExtract ? 1 : 2);
  const state=saved[saved.length-1]!;
  expect(state.source).toMatchObject(evidence);
  expect(result.observations[0]!.result?.data).toMatchObject({ name: operation, inputSchema: expect.any(Object), nextTool: 'application.prepare_change' });
  expect(result.observations[1]!.result?.data).toMatchObject({ text, pageCount:2, visualInspectionPerformed:false, coverage:'partial', omittedAfter:0 });
  expect(saved[0]!.review).toBeNull();
  expect(state.sourceChecks?.rasterPages).toEqual(imagePages);
  if (scanned || rasterTotal || missingClose || hiddenFooter || order==='omitted printed tax') {
    expect(state.review).toBeNull();
    expect(state.sourceChecks?.provisionalTaxEligible).not.toBe(true);
    const blocker = scanned ? /complete original/i : hiddenFooter || missingClose ? /pages? 2\b/i : rasterTotal ? /verbatim fields were not found|pages? 2\b/i : /tax/i;
    expect(state.blockers.join(' ')).toMatch(blocker);
    if (hiddenFooter) {
      expect(state.visualVerification).toBeNull();
      expect(state.sourceChecks?.complete).toBe(false);
      expect(state.blockers.join(' ')).toMatch(/inspect|visual|original/i);
      expect(state.blockers.join(' ')).not.toMatch(/pages? 1\b/i);
    }
    if (rasterTotal) expect(state.sourceChecks?.verbatim).toBe(false);
    expect(result.observations.at(-1)!.result?.data).toMatchObject({requiresGo:false});
    expect(result.observations.flatMap(o=>o.presentation?.cards ?? []).some(c=>c.kind==='action_proposal')).toBe(false);
    return;
  }
  for (const revision of saved) expect(revision.blockers.join(' ')).not.toMatch(/after comparing the transcription|does (?:this transcription|it) match/i);
  if (order.endsWith('omitted charge')) {
    expect(state.review).toBeNull();
    expect(state.blockers.join(' ')).toMatch(/amount|charge|fee/i);
    expect(state.blockers.join(' ')).not.toMatch(/does this transcription match/i);
    expect(result.observations[3]!.result?.data).toMatchObject({requiresGo:false});
    expect(result.observations[3]!.presentation?.cards.some(c=>c.kind==='action_proposal')).not.toBe(true);
    return;
  }
  if (clickFirst) {
    // Inspect exposes the supported legacy unit card, not a provider-supplied Yes.
    const card=result.observations[3]!.presentation!.cards[0]!;
    const unit=purchasingUnitDecisionSchema.parse(card.kind==='missing_information' && card.details?.unitDecision);
    expect(unit).toMatchObject({lineIndex:0,materialId:`mat-${film}`,canConfirm:true,stage:'question',expectedVersion:state.version});
    const {reviewId,expectedVersion,sourceAttachmentId,lineIndex,materialId}=unit;
    const clicked=await runPurchasingReview(options,deps,{mode:'resume_review'},{scope,conversationId:scoped.conversationId,permissions,goal:''},{
      input:{action:'unit',decision:'yes',reviewId,expectedVersion,sourceAttachmentId,lineIndex,materialId}, choices:async()=>{throw new Error('Not a material search');}});
    expect(clicked.status).toBe('succeeded');
    const afterClick=saved[saved.length-1]!;
    expect(clicked.pendingQuestion).toBeUndefined();
    expect(clicked.presentation?.cards).toMatchObject([{kind:'missing_information',details:{continuePreparation:true,reviewId,sourceAttachmentId,expectedVersion:afterClick.version}}]);
    expect(Object.keys(afterClick.selections.unitEvidence!)).toEqual(['0']);
    const investigating=await turn('Continue preparing this draft',[{tool:'application.prepare_change',args:{operation,arguments:{mode:'resume_review'}}},propose],tools,'');
    expect(investigating.result.observations[0]).toMatchObject({result:{data:{requiresGo:false,version:afterClick.version,catalogLines:[{lineIndex:1,candidates:[{id:`mat-${laminate}`,purchaseUnit:'roll'}]}]}}});
    const pending=saved[saved.length-1]!;
    expect(pending.blockers).toEqual([expect.stringMatching(/^Confirm tax/)]);
    expect(investigating.result).toMatchObject({status:'awaiting_input',response:expect.stringMatching(/how much tax/i),missingInformation:[`vendor_purchasing.tax:${pending.version}:${pending.fingerprint}`]});
    const taxCard=investigating.result.observations[1]!.presentation!.cards[0]!;
    const tax=purchasingFieldDecisionSchema.parse(taxCard.kind==='missing_information' && taxCard.details?.fieldDecision);
    expect(tax).toMatchObject({field:'tax',expectedVersion:pending.version,reviewId,sourceAttachmentId,question:investigating.result.response});
    const resumed=await turn(reply,[{tool:'application.prepare_change',args:{operation,arguments:{mode:'correct',expectedVersion:tax.expectedVersion,changes:{header:{tax:'0.00'}}}}}],tools,'Review the draft before GO.',{
      history:[{role:'user',content:goal},{role:'assistant',content:tax.question},{role:'user',content:reply}],
      task:{id:'fixture-task',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:investigating.result.missingInformation}});
    const final=saved[saved.length-1]!;
    expect(final).toMatchObject({blockers:[],visualVerification:null,source:{tax:null},effective:{tax:'0.00'},selections:{unitEvidence:afterClick.selections.unitEvidence},
      semanticUnitEvidence:[{lineIndex:1,materialId:`mat-${laminate}`}],staffTaxAnswer:{utterance:reply},review:{target:{kind:'draft',data:{taxTotal:'0.00',shippingTotal:'0.00',lineItems:lines.map(l=>({materialId:`mat-${l.vendorSku}`,quantityOrdered:l.quantity,unitCost:l.unitCost}))}}}});
    expect(resumed.result.status).toBe('completed');
    expect(resumed.result.observations[0]).toMatchObject({result:{data:{requiresGo:true}},presentation:{cards:[{kind:'action_proposal',plan:{action:'purchasing.create_draft_from_vendor_document',proposalFingerprint:final.fingerprint}}]}});
    expect(applyVendorDocument).not.toHaveBeenCalled();
    return;
  }
  if (order === 'legacy tax first') {
    // Rehydrate an older prompt from the actual extracted revision. Fresh extraction
    // offers catalog candidates first; no current or historical model proposal is seeded.
    expect(state.modelProposals).toBeUndefined();
    expect(state.semanticUnitEvidence).toBeUndefined();
    const taxBlocker=state.blockers.find(b=>b.startsWith('Confirm tax'));
    expect(taxBlocker).toBeDefined();
    const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_k,x)=>x && typeof x==='object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])) : x)).digest('hex');
    const {fingerprint:_hash,unitPrompt:_unit,...snapshot}=state;
    const facts=await resolvePurchasingReview(scoped.organizationId,evidence,state.selections,catalog,attachmentId,state.sourceChecks!.printedCurrency!,false,text);
    const legacy={...snapshot,blockers:[taxBlocker!],fieldPrompt:{field:'tax' as const,materialIds:facts.reviewedMaterials.map(m=>m.id),
      factsFingerprint:digest([facts.vendor,facts.matches,facts.reviewedMaterials,facts.currency])}};
    saved[0]={...legacy,fingerprint:digest({scope:scoped,...legacy})};
    const question='How much tax did the vendor charge in USD? Enter 0 if none was charged.';
    if (reply==="It's tax free") {
      const before=saved[0];
      const attempted=await runPurchasingReview(options,deps,{mode:'correct',expectedVersion:state.version,changes:{header:{tax:'0.00'}}},
        {scope,conversationId:scoped.conversationId,goal:reply,permissions,task:{id:'fixture-task',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:['vendor_purchasing.review']}});
      expect(attempted.status).toBe('rejected'); expect(saved).toEqual([before]); return;
    }
    const resumed=await turn(reply,[{tool:'application.prepare_change',args:{operation,arguments:{mode:'correct',expectedVersion:state.version,changes:{header:{tax:'0.00'}}}}},propose],tools,'Review the draft. Nothing has been applied.',{
      history:[{role:'user',content:goal},{role:'assistant',content:question},{role:'user',content:reply}],
      task:{id:'fixture-task',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:[`vendor_purchasing.tax:${state.version}:${saved[0]!.fingerprint}`]}});
    expect(resumed.bytes).toHaveLength(3);
    const [corrected,proposed]=resumed.result.observations;
    expect(corrected).toMatchObject({result:{data:{version:2,requiresGo:false,catalogLines:lines.map((l,i)=>({lineIndex:i,candidates:[{id:`mat-${l.vendorSku}`,vendorSku:l.vendorSku}]}))}}});
    expect(corrected!.pendingQuestion).toBeUndefined();
    expect(saved[1]).toMatchObject({source:evidence,effective:{tax:'0.00'},review:null,staffTaxAnswer:{utterance:reply,amount:'0.00',questionVersion:1}});
    expect(saved[1]!.modelProposals).toBeUndefined();
    const final=saved[2]!;
    expect(final).toMatchObject({version:3,source:evidence,blockers:[],staffTaxAnswer:saved[1]!.staffTaxAnswer,semanticUnitEvidence:lines.map((l,i)=>({lineIndex:i,materialId:`mat-${l.vendorSku}`})),
      review:{target:{kind:'draft',data:{taxTotal:'0.00',lineItems:lines.map(l=>({materialId:`mat-${l.vendorSku}`,quantityOrdered:l.quantity,unitCost:l.unitCost}))}}}});
    expect(final.review?.target.kind==='draft' && final.review.target.data.expectedTaxProvisional).not.toBe(true);
    expect(proposed).toMatchObject({result:{data:{requiresGo:true}},presentation:{cards:[{kind:'action_proposal',plan:{action:'purchasing.create_draft_from_vendor_document',proposalFingerprint:final.fingerprint}}]}});
    expect(resumed.result.status).toBe('completed');
    expect(readFile).toHaveBeenCalledTimes(1);
    return;
  }
  if (reply && !postfixed) {
    expect(result).toMatchObject({status:'awaiting_input',clarification:'single_field'});
    expect(result.missingInformation).toEqual([`vendor_purchasing.tax:${state.version}:${state.fingerprint}`]);
    expect(bytes).toHaveLength(4);
    expect(state.review).toBeNull();
    expect(state.blockers).toEqual([expect.stringMatching(/^Confirm tax/)]);
    expect(state.semanticUnitEvidence).toHaveLength(2);
    const card=result.observations[3]!.presentation!.cards[0]!;
    const field=purchasingFieldDecisionSchema.parse(card.kind==='missing_information' && card.details?.fieldDecision);
    expect(field).toMatchObject({field:'tax',sourceAttachmentId:attachmentId,reviewId:'fixture-review',expectedVersion:state.version,question:result.response});
    expect(state.fieldPrompt).toMatchObject({field:'tax',factsFingerprint:expect.stringMatching(/^[a-f0-9]{64}$/)});
    if (reply==="It's tax free") {
      const attempted=await runPurchasingReview(options,deps,{mode:'correct',expectedVersion:field.expectedVersion,changes:{header:{tax:'0.00'}}},
        {scope,conversationId:scoped.conversationId,goal:reply,permissions,task:{id:'fixture-task',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:result.missingInformation}});
      expect(attempted.status).toBe('rejected'); expect(saved.at(-1)).toBe(state); return;
    }
    const resumed=await turn(reply,[{tool:'application.prepare_change',args:{operation,arguments:{mode:'correct',expectedVersion:field.expectedVersion,changes:{header:{tax:'0.00'}}}}}],tools,'The draft is ready for your review.',
      {history:[{role:'user',content:goal},{role:'assistant',content:result.response},{role:'user',content:reply}],
        task:{id:'fixture-task',domain:'purchasing',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:result.missingInformation}});
    expect(resumed.result.status).toBe('completed');
    const final=saved[2]!;
    expect(final).toMatchObject({blockers:[],source:evidence,effective:{...evidence,tax:'0.00'},staffTaxAnswer:{utterance:reply,questionVersion:field.expectedVersion,amount:'0.00'},semanticUnitEvidence:state.semanticUnitEvidence,
      review:{target:{kind:'draft',data:{taxTotal:'0.00',lineItems:lines.map(l=>({materialId:`mat-${l.vendorSku}`,quantityOrdered:l.quantity,unitCost:l.unitCost}))}}}});
    expect(final.review?.target.kind==='draft' && final.review.target.data.expectedTaxProvisional).not.toBe(true);
    expect(resumed.result.observations[0]).toMatchObject({result:{data:{requiresGo:true}},presentation:{cards:[{kind:'action_proposal',plan:{action:'purchasing.create_draft_from_vendor_document',proposalFingerprint:final.fingerprint}}]}});
    expect(readFile).toHaveBeenCalledTimes(1);
    return;
  }
  expect(state.blockers).toEqual([]);
  expect(state.semanticUnitEvidence).toHaveLength(lines.length);
  for (const proof of state.semanticUnitEvidence!) {
    const line=lines[proof.lineIndex]!;
    expect(proof).toMatchObject({sourceAttachmentId:attachmentId, materialId:`mat-${line.vendorSku}`});
    expect(proof.references.map(r=>r.quote)).toEqual(line.printed);
    for (const {quote,offset} of proof.references) expect(text.slice(offset,offset+quote.length)).toBe(quote);
  }
  expect(bytes).toHaveLength(5);
  expect(Math.max(...bytes)).toBeLessThan(80_000); // UTF-8 HTTP request bodies, not model token counts.
  expect(result).toMatchObject({ status: 'completed' });
  if (printedTax) {
    expect(state.review?.target).not.toHaveProperty('data.expectedTaxProvisional', true);
    expect(state).toMatchObject({source:evidence,effective:evidence,visualVerification:null,review:{target:{kind:'draft',data:{taxTotal:'1.25',shippingTotal:'0.00',otherCharges:[],lineItems:lines.map(l=>({materialId:`mat-${l.vendorSku}`,quantityOrdered:l.quantity,unitCost:l.unitCost}))}}}});
    expect(result.observations[3]).toMatchObject({presentation:{cards:[{kind:'action_proposal',plan:{action:'purchasing.create_draft_from_vendor_document',proposalFingerprint:state.fingerprint}}]}});
    return;
  }
  expect(state).toMatchObject({ source:{tax:null,total:null},effective:{tax:null,total:null}, currency:{tenant:'USD',printed:'$'},review:{target:{kind:'draft',data:{taxTotal:'0.00',expectedTaxProvisional:true}}} });
  expect(state.staffTaxAnswer).toBeUndefined();
  expect(result.observations[3]).toMatchObject({result:{data:{requiresGo:true}},presentation:{cards:[{kind:'action_proposal'}]}});
  expect(state.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  if (postfixed && reply) {
    const corrected=await runPurchasingReview(options,deps,{mode:'correct',expectedVersion:state.version,changes:{header:{tax:'0.00'}}},{scope,conversationId:scoped.conversationId,permissions,goal:reply});
    const final=saved.at(-1)!;
    expect(final).toEqual(state);
    expect(corrected.status).toBe('rejected');
  }
});

test('follows the order customer into the customer-owned terms, through two authorized reads', async () => {
  const { result, bytes } = await turn('Who placed SO-7, how much was it and what are their payment terms?', [
    { tool: 'orders.search', args: { query: 'SO-7', limit: 1 } }, {tool:'customers.get_summary', args: data => ({customerId:data.orders[0].customer.id})}], [],
    'Example Studio placed SO-7 for 19.50; their terms are Net 30.');
  expect(bytes).toHaveLength(3);
  expect(getAllOrdersPaginated).toHaveBeenCalledWith(scope.organizationId, expect.objectContaining({ search: 'SO-7', pageSize: 1 }));
  expect(getCustomerSummary).toHaveBeenCalledWith(scope.organizationId, 'customer-7', expect.any(Number));
  expect(result).toMatchObject({ status: 'completed', observations: [{ result: { data: { orders: [{ orderNumber: 'SO-7', customer: { name: 'Example Studio' }, total: 19.5 }] } } },
    { result: { data:{paymentTerms:'Net 30'} } }] });
});

test('an ordinal reply selects a customer from the two actual order results', async () => {
  getAllOrdersPaginated.mockResolvedValueOnce({totalCount:2,page:1,pageSize:2,totalPages:1,hasNext:false,hasPrev:false,items:[
    {order:{id:'ord-6',orderNumber:'SO-6',status:'new',createdAt:'2026-12-01',total:'72.00'},customer:{id:'customer-6',companyName:'Other Studio'}},
    {order:{id:'ord-7',orderNumber:'SO-7',status:'new',createdAt:'2026-12-02',total:'19.50'},customer:{id:'customer-7',companyName:'Example Studio'}}]});
  const goal='Which payment terms apply to the customer on the Studio order?';
  const first=await turn(goal,[{tool:'orders.search',args:{query:'Studio',limit:2,sort:'order_number_asc'}},
    {tool:'operator_ask_user',args:data=>({question:`Which order: ${data.orders.map((o:any)=>o.orderNumber).join(' or ')}?`,missingInformation:['order_selection']})}],[], '');
  expect(first.result).toMatchObject({status:'awaiting_input',response:'Which order: SO-6 or SO-7?',missingInformation:['order_selection']});
  const read=first.result.observations[0]!.result!;
  const rows=(read.data as {orders:{customer:{id:string}}[]}).orders;
  const reply='The second one.';
  const follow=await turn(reply,[{tool:'customers.get_summary',args:{customerId:rows[1]!.customer.id}}],[],'Example Studio has Net 30 terms.',{
    task:{id:'fixture-task',domain:'orders',canonicalProductIntentProposalId:null,entityReferences:[],missingInformation:first.result.missingInformation,
      trustedObservations:[{toolName:'orders.search',data:read.data,capturedAt:read.provenance!.freshness.capturedAt}]},
    history:[{role:'user',content:goal},{role:'assistant',content:first.result.response},{role:'user',content:reply}]});
  expect(getAllOrdersPaginated).toHaveBeenCalledTimes(1);
  expect(getCustomerSummary).toHaveBeenCalledWith(scope.organizationId, 'customer-7', expect.any(Number));
  expect(follow.result).toMatchObject({status:'completed',observations:[{result:{data:{paymentTerms:'Net 30'}}}]});
  expect(original).not.toHaveBeenCalled();
});
