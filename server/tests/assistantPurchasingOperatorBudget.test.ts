import { afterEach, expect, jest, test } from '@jest/globals';
import { PDFDocument } from 'pdf-lib';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import { extractAssistantAttachment } from '../services/assistantAttachmentExtraction';
import { OpenAiCompatibleBugReviewProvider } from '../services/ai/providers/configuredProvider';
import { createApplicationOperationTools } from '../services/assistant/applicationOperationTools';
import { createAssistantAttachmentAnalysisTools } from '../services/assistant/attachmentAnalysisTools';
import { createVendorPurchasingBinding, type PurchasingState } from '../services/assistant/vendorPurchasingBinding';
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
jest.unstable_mockModule('../storage/orders.repo', () => ({ OrdersRepository: class { getAllOrdersPaginated = getAllOrdersPaginated; } }));
const getCustomerSummary = jest.fn(async (org: string, id: string) => org === scope.organizationId && id === 'customer-7' ? {
  id, companyName:'Example Studio', isActive:true, status:'active', paymentTerms:'net_30', route:`/customers/${id}`, freshness:'2026-12-02T00:00:00Z', contacts:[], recentActivity:[] } : null);
jest.unstable_mockModule('../storage/assistantSearchCustomer.repo', () => ({ ASSISTANT_SEARCH_MAX_RESULTS_PER_CATEGORY:5,
  DrizzleAssistantSearchCustomerRepository:class { getCustomerSummary = getCustomerSummary; } }));
afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

type Step = { tool: string; args: Record<string, unknown> | ((previous: any) => Record<string, unknown>) };
// Only provider decisions and repository IO are scripted. Replay outputs must be
// from the real registered tools, not hand-written tool-result messages.
async function turn(goal: string, steps: Step[], tools: AssistantOperatorSemanticTool[], finish: string) {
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
    const outputs = body.messages.filter((m: any) => m.role === 'tool');
    expect(outputs.map((m: any) => m.tool_call_id)).toEqual(steps.slice(0, i).map((_, j) => `call_${j}`));
    for (const output of outputs) expect(JSON.parse(output.content).status).toBe('succeeded');
    const step = steps[i], args = typeof step?.args === 'function' ? step.args(JSON.parse(outputs.at(-1).content).data) : step?.args;
    const fn = step && body.tools.find((t: any) => t.function.description.startsWith(`${step.tool}:`))?.function;
    if (step) expect(fn).toBeDefined();
    return Response.json({ choices: [{ index: 0, finish_reason: step ? 'tool_calls' : 'stop', message: step ? { role: 'assistant', content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: fn.name, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: finish } }] });
  });
  const runtime = new AssistantOperatorRuntime(decision, createAssistantOperatorToolExecutor(undefined, tools), 8);
  const result = await runtime.run({ goal, taskId: 'fixture-task', trustedContext: { goal, scope, conversationId: 'fixture-chat', correlationId: 'fixture-turn',
    actor: { userId: scope.userId, email: null }, permissions, context: assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/assistant',
      pageTitle: 'Assistant', capturedAt: '2026-12-01T00:00:00Z', unsavedChanges: false }) } });
  expect(result.observations.map(o => [o.toolName, o.status])).toEqual(steps.map(s => [s.tool, 'succeeded']));
  console.log('Synthetic native operator', { goal, status: result.status, toolCalls: steps.length, providerCalls: bytes.length, requestBytes: bytes, totalBytes: bytes.reduce((a,b) => a+b,0) });
  expect(applyVendorDocument).not.toHaveBeenCalled();
  return { result, bytes };
}

test.each([
  ['GRIMCO', 'Prepare a new draft PO to track this purchase.', 'BL-PP541507030', 'IM2201-54'],
  ['Cascade Supply', 'Please turn this confirmation into a draft purchase order.', 'CS-PAPER-7', 'CS-BLUE-4'],
])('%s: two lines through inspection and native preparation', async (vendorName, goal, film, laminate) => {
  const lines = [[film, 'Film', '2', '238.00', '476.00'], [laminate, 'Laminate', '3', '163.98', '491.94']].map(([vendorSku, name, quantity, unitCost, lineTotal]) => {
    const description = vendorName === 'GRIMCO' ? (name === 'Film' ? 'Briteline 70/30 Precision Perf 54 in x 150 ft' : 'Briteline eSeries IM2201/IM2203 54 in x 50 yd') : `Coated ${name === 'Film' ? 'Ivory' : 'Blue'} Cover`;
    const unit = vendorName === 'GRIMCO' ? 'item' : 'carton';
    const packaging = unit === 'item' ? '' : '12 sheets per carton';
    const printed = [vendorSku, description, ...(packaging ? [packaging] : []), `${quantity} ${unit} @ ${unitCost} = ${lineTotal}`];
    return { vendorSku, description, quantity, unit, unitCost, lineTotal, excerpt: printed.join(' '), printed };
  });
  const reference = vendorName === 'GRIMCO' ? '36374766' : 'CONF-42';
  const evidence = { documentTitle: 'Order Confirmation', vendorName, invoiceRef: reference, documentDate: '2026-12-01', poNumber: null, currency: null,
    subtotal: '967.94', tax: null, freight: '0.00', total: null, otherCharges: [], otherSourceValues:[{description:'Total before tax',amount:'967.94'}],
    lines:lines.map(({printed, ...line}) => line) };
  // Generated searchable PDF, not a supplier original. Each product occupies
  // several visual rows. Ordinary PDFs are flattened per page by production extraction.
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(new Date('2026-12-01T00:00:00Z'));
  pdf.setModificationDate(new Date('2026-12-01T00:00:00Z'));
  lines.forEach((line, index) => {
    const page = pdf.addPage([612,792]);
    const rows = [`${vendorName} | Order Confirmation`, `Confirmation ${reference}    Date: 2026-12-01`,
      ...(index === 0 ? ['Bill to: Example Studio, 172 Sample Lane, Reno NV 89502', 'Ship to: Receiving, 63 Fixture Road, Sparks NV 89431',
        'Shipping method: Ground delivery to receiving dock', 'Payment method: VISA **** 4821'] : ['Ship to: Example Studio receiving dock']),
      'Product code / description                 Quantity / price / amount', ...line.printed,
      ...(index === 0 ? ['Continued on next page'] : ['Merchandise subtotal $967.94', 'Shipping $0.00', 'Total before tax $967.94']), `Page ${index+1} of 2`];
    rows.forEach((row,i) => page.drawText(row,{x:42,y:744-i*31,size:11}));
  });
  const fileName = 'confirmation.pdf', buffer = Buffer.from(await pdf.save());
  const extracted = await extractAssistantAttachment(buffer, fileName);
  expect(extracted).toMatchObject({mimeType:'application/pdf',pageCount:2,scannedPageNumbers:[]});
  const text = extracted.text;
  expect(text).toMatch(/\[PDF page 1\][\s\S]*4821[\s\S]*\[PDF page 2\][\s\S]*Total before tax \$967.94/);
  expect(text).not.toMatch(/\bTax\s*[:$]?\s*0\.00/i);
  for (const line of lines) expect(text).toContain(line.excerpt);
  original.mockResolvedValue({ fileRecordId: 'fixture-original', fileName, mimeType: 'application/pdf', buffer });
  const readFile = jest.fn(async () => ({ extracted, attachment: { id: attachmentId, fileName, mimeType: 'application/pdf' as const, sizeBytes: buffer.length } }));
  const saved: PurchasingState[] = [];
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] }, { readState: async () => saved.length ? {id:'fixture-review',state:saved[saved.length-1]!} : null,
    saveState: async (_scope, _version, state) => { saved.push(state); return 'fixture-review'; }, identity: async () => ({ status: 'new' }),
    catalog: { currency: async () => 'USD', vendors: async (org,name) => org === scope.organizationId && name === vendorName ? [{ id: 'vendor', name }] : [], orders: async () => [],
      materials: async (org,vendor,sku) => org === scope.organizationId && vendor === 'vendor' ? lines.filter(l => l.vendorSku === sku).map(l => ({ id: `mat-${l.vendorSku}`, name: l.description,
          sku: `INTERNAL-${l.vendorSku}`, vendorSku: l.vendorSku, skuMatch: 'vendor', preferredVendorId: vendor, ...(vendorName === 'GRIMCO' ? {type:'roll',materialForm:'roll',width:'54',rollLengthFt:'150',purchaseUnit:sku === film ? 'each' : 'roll',inventoryUnit:'square_foot',conversion:'675'} : {type:'sheet',materialForm:'sheet',purchaseUnit:'case',inventoryUnit:'sheet',conversion:'12'}) })) : [] } });
  // Replays on 7ec528518 use its published schema; the originals do not change.
  const baseline = process.env.PURCHASING_OPERATOR_BASELINE === '7ec528518';
  const args = { mode: 'extract', target: 'draft', attachmentId, ...(baseline ? {} : {readCatalog:true}), evidence: baseline && vendorName === 'GRIMCO' ? { ...evidence, lines: evidence.lines.map(line => ({ ...line,
    unitInterpretation: { meaning: 'one_full_roll_per_supplier_unit', sourceQuote: line.excerpt } })) } : evidence };
  const steps:Step[] = [{ tool: 'application.operations', args: { operation } }, { tool: 'attachments.inspect', args: { attachmentId } },
    { tool: 'application.prepare_change', args: { operation, arguments: args } }];
  if (!baseline) steps.push({tool:'application.prepare_change', args: data => ({operation, arguments:{mode:'propose', expectedVersion:data.version,
    proposals:lines.map((l,i) => {
      const entry=data.catalogLines.find((row:any)=>row.lineIndex===i);
      expect(entry.candidates).toHaveLength(1);
      const [candidate]=entry.candidates;
      return {lineIndex:i,materialId:candidate.id,purchaseUnit:candidate.purchaseUnit,quantity:l.quantity,unitCost:l.unitCost,
        sourceAttachmentId:attachmentId,references:l.printed.map(quote=>({quote}))};
    })}})});
  const { result, bytes } = await turn(goal, steps, [...createApplicationOperationTools([binding]), ...createAssistantAttachmentAnalysisTools({ readFile })], 'Review the purchasing details. Nothing has been applied.');
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(original).toHaveBeenCalledWith({ ...scope, conversationId:'fixture-chat' },attachmentId);
  expect(saved).toHaveLength(baseline ? 1 : 2);
  const state=saved[saved.length-1]!;
  expect(state.source).toMatchObject(evidence);
  expect(result.observations[0]!.result?.data).toMatchObject({ name: operation, inputSchema: expect.any(Object), nextTool: 'application.prepare_change' });
  expect(result.observations[1]!.result?.data).toMatchObject({ text, pageCount:2, visualInspectionPerformed:false, coverage:'partial', omittedAfter:0 });
  if (baseline) {
    expect(bytes).toHaveLength(3);
    expect(result).toMatchObject({ status: 'awaiting_input' });
    expect(saved[0]!.blockers.length).toBeGreaterThan(0);
    expect(saved[0]!.review).toBeNull();
    return;
  }
  expect(saved[0]!.review).toBeNull();
  expect(state.blockers).toEqual([]);
  expect(state.semanticUnitEvidence).toHaveLength(lines.length);
  for (const proof of state.semanticUnitEvidence!) {
    const line=lines[proof.lineIndex]!;
    expect(proof).toMatchObject({sourceAttachmentId:attachmentId, materialId:`mat-${line.vendorSku}`});
    expect(proof.references.map(r=>r.quote)).toEqual(line.printed);
    for (const {quote,offset} of proof.references) expect(text.slice(offset,offset+quote.length)).toBe(quote);
  }
  expect(bytes).toHaveLength(5); // Includes catalog result and final assistant synthesis.
  expect(Math.max(...bytes)).toBeLessThan(80_000); // UTF-8 HTTP request bodies, not model token counts.
  expect(result).toMatchObject({ status: 'completed' });
  expect(state).toMatchObject({ source:{tax:null,total:null},effective:{tax:null,total:null}, currency:{tenant:'USD',printed:null}, blockers: [], review: { vendorId:'vendor',
    parameters:expect.arrayContaining([expect.objectContaining({label:'Expected tax (provisional)',value:expect.stringContaining('not verified zero')})]),
    target: { kind:'draft', data: { expectedTaxProvisional:true, taxTotal:'0.00', shippingTotal:'0.00', otherCharges:[], lineItems:
    lines.map(l => ({ materialId:`mat-${l.vendorSku}`, quantityOrdered:l.quantity, unitCost:l.unitCost, vendorSku:l.vendorSku })) } } } });
  expect(result.observations[3]).toMatchObject({ result:{ data:{ requiresGo:true } }, presentation:{ cards:[{ kind:'action_proposal', plan:{
    action:'purchasing.create_draft_from_vendor_document', vendorId:'vendor', proposalId:'fixture-review', proposalFingerprint:state.fingerprint } }] } });
  expect(state.fingerprint).toMatch(/^[a-f0-9]{64}$/);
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
