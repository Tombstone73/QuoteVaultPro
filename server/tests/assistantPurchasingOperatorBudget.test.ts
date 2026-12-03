import { afterEach, expect, jest, test } from '@jest/globals';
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
afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

type Step = { tool: string; args: Record<string, unknown> };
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
    const step = steps[i];
    const fn = step && body.tools.find((t: any) => t.function.description.startsWith(`${step.tool}:`))?.function;
    if (step) expect(fn).toBeDefined();
    return Response.json({ choices: [{ index: 0, finish_reason: step ? 'tool_calls' : 'stop', message: step ? { role: 'assistant', content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: fn.name, arguments: JSON.stringify(step.args) } }] } : { role: 'assistant', content: finish } }] });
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
  ['Cascade Supply', 'Please turn this confirmation into a draft purchase order.', 'CS-FILM-7', 'CS-LAM-4'],
])('%s: two lines through inspection and native preparation', async (vendorName, goal, film, laminate) => {
  const lines = [[film, 'Film', '2', '238.00', '476.00'], [laminate, 'Laminate', '3', '163.98', '491.94']].map(([vendorSku, name, quantity, unitCost, lineTotal]) => {
    const description = vendorName === 'GRIMCO' ? (name === 'Film' ? 'Briteline 70/30 Precision Perf 54 in x 150 ft' : 'Briteline eSeries IM2201/IM2203 54 in x 50 yd') : `${name} 54 in x 150 ft`;
    const unit = vendorName === 'GRIMCO' ? 'item' : 'reel';
    const relation = unit === 'item' ? '' : ' one full roll per reel;';
    return { vendorSku, description, quantity, unit, unitCost, lineTotal, excerpt: `${vendorSku} ${description};${relation} ${quantity} ${unit} @ ${unitCost} = ${lineTotal}` };
  });
  const reference = vendorName === 'GRIMCO' ? '36374766' : 'CONF-42';
  const evidence = { documentTitle: 'Order Confirmation', vendorName, invoiceRef: reference, documentDate: '2026-12-01', poNumber: null, currency: 'USD',
    subtotal: '967.94', tax: '0.00', freight: '0.00', total: '967.94', otherCharges: [], lines };
  const text = [`${vendorName} Order Confirmation ${reference} 2026-12-01 USD`, ...lines.map(l => l.excerpt), 'Subtotal 967.94 Tax 0.00 Freight 0.00 Total 967.94'].join('\n');
  const fileName = 'confirmation.txt', buffer = Buffer.from(text);
  const extracted = await extractAssistantAttachment(buffer, fileName);
  original.mockResolvedValue({ fileRecordId: 'fixture-original', fileName, mimeType: 'text/plain', buffer });
  const readFile = jest.fn(async () => ({ extracted, attachment: { id: attachmentId, fileName, mimeType: 'text/plain' as const, sizeBytes: buffer.length } }));
  const saved: PurchasingState[] = [];
  const binding = createVendorPurchasingBinding({ attachmentIds: [attachmentId] }, { readState: async () => null,
    saveState: async (_scope, _version, state) => { saved.push(state); return 'fixture-review'; }, identity: async () => ({ status: 'new' }),
    catalog: { currency: async () => 'USD', vendors: async (org,name) => org === scope.organizationId && name === vendorName ? [{ id: 'vendor', name }] : [], orders: async () => [],
      materials: async (org,vendor,sku) => org === scope.organizationId && vendor === 'vendor' ? lines.filter(l => l.vendorSku === sku).map(l => ({ id: `mat-${l.vendorSku}`, name: l.description,
         sku: `INTERNAL-${l.vendorSku}`, vendorSku: l.vendorSku, skuMatch: 'vendor', preferredVendorId: vendor, type: 'roll', materialForm: 'roll', width: '54', rollLengthFt: '150', purchaseUnit: sku === film ? 'each' : 'roll', inventoryUnit: 'square_foot', conversion: '675' })) : [] } });
  // On the ac7ee07f9 baseline only, select its published extraction contract.
  // Both versions inspect byte-identical originals and call the same three tools.
  const baseline = process.env.PURCHASING_OPERATOR_BASELINE === 'ac7ee07f9';
  const args = { mode: 'extract', target: 'draft', attachmentId, evidence: baseline ? evidence : { ...evidence, lines: lines.map(line => ({ ...line,
    unitInterpretation: { meaning: 'one_full_roll_per_supplier_unit', sourceQuote: line.excerpt } })) } };
  const steps = [{ tool: 'application.operations', args: { operation } }, { tool: 'attachments.inspect', args: { attachmentId } },
    { tool: 'application.prepare_change', args: { operation, arguments: args } }];
  const { result, bytes } = await turn(goal, steps, [...createApplicationOperationTools([binding]), ...createAssistantAttachmentAnalysisTools({ readFile })], 'Review the purchasing details. Nothing has been applied.');
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(original).toHaveBeenCalledWith({ ...scope, conversationId:'fixture-chat' },attachmentId);
  expect(saved).toHaveLength(1);
  expect(saved[0]!.source).toMatchObject(evidence);
  expect(result.observations[0]!.result?.data).toMatchObject({ name: operation, inputSchema: expect.any(Object), nextTool: 'application.prepare_change' });
  expect(result.observations[1]!.result?.data).toMatchObject({ text });
  if (baseline) {
    expect(bytes).toHaveLength(3);
    expect(result).toMatchObject({ status: 'awaiting_input' });
    expect(saved[0]!.blockers).toHaveLength(2);
    expect(saved[0]!.review).toBeNull();
    return;
  }
  expect(saved[0]!.blockers).toEqual([]);
  expect(bytes).toHaveLength(4); // Includes final assistant synthesis, absent on a blocked turn.
  expect(Math.max(...bytes)).toBeLessThan(80_000); // UTF-8 HTTP request bodies, not model token counts.
  expect(result).toMatchObject({ status: 'completed' });
  expect(saved[0]).toMatchObject({ blockers: [], review: { vendorId:'vendor', target: { kind:'draft', data: { taxTotal:'0.00', shippingTotal:'0.00', lineItems:
    lines.map(l => ({ materialId:`mat-${l.vendorSku}`, quantityOrdered:l.quantity, unitCost:l.unitCost, vendorSku:l.vendorSku })) } } } });
  expect(result.observations[2]).toMatchObject({ result:{ data:{ requiresGo:true } }, presentation:{ cards:[{ kind:'action_proposal', plan:{
    action:'purchasing.create_draft_from_vendor_document', vendorId:'vendor', proposalId:'fixture-review', proposalFingerprint:saved[0]!.fingerprint } }] } });
  expect(saved[0]!.fingerprint).toMatch(/^[a-f0-9]{64}$/);
});

test('unrelated customer / order lookup uses the same operator and native read', async () => {
  const { result, bytes } = await turn('Who placed SO-7 and how much was it?', [{ tool: 'orders.search', args: { query: 'SO-7', limit: 1 } }], [], 'Example Studio placed SO-7 for 19.50.');
  expect(bytes).toHaveLength(2);
  expect(getAllOrdersPaginated).toHaveBeenCalledWith(scope.organizationId, expect.objectContaining({ search: 'SO-7', pageSize: 1 }));
  expect(result).toMatchObject({ status: 'completed', observations: [{ result: { data: { orders: [{ orderNumber: 'SO-7', customer: { name: 'Example Studio' }, total: 19.5 }] } } }] });
});
