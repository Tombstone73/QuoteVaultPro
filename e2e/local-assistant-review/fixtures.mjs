// Wire snapshots from the authorized conversation detail, not presenter view models.
const id = n => `31dbf155-8fb4-4e44-bb90-${String(n).padStart(12, '0')}`;
export const chat = { id: id(1), title: 'Local review', status: 'active', updatedAt: '2026-12-05T12:00:00Z' };
const vendorId = id(2), materialId = id(3), sourceId = id(4);
const invoiceInput = {
  sourceId, vendorId, invoiceRef: 'INV-4175', documentType: 'final', documentDate: '2026-12-03', separateDraftConfirmed: true,
  target: { kind: 'draft', data: { vendorId, issueDate: '2026-12-03', taxTotal: '0.00', lineItems: [
    { description: 'Artwork setup', quantityOrdered: '1', unitCost: '15.00', materialId: null },
    { description: 'Satin wall film', quantityOrdered: '2', unitCost: '44.50', materialId, vendorSku: 'WALL-54' },
  ] } },
};
function fixture(n, question, operation, input, details, summary, effects) {
  const turnId = id(n), revision = 'c3'.repeat(32);
  const snapshot = { version: details.accounting ? '2' : '1', revision, input, effects, preview: { summary, details } };
  const plan = { action: 'native.reviewed_operation', operation, snapshot, proposalId: id(n+1), proposalFingerprint: 'ab'.repeat(32) };
  const card = { kind: 'action_proposal', title: operation, summary, sourceLinks: [], plan, proposal: { ...plan, turnId } };
  const message = (id, role, content, structuredCards) => ({ id, role, turnId, content, structuredCards, createdAt: chat.updatedAt });
  return { question, operation, turnId, summary, messages: [message(id(n+2), 'user', question, []), message(id(n+3), 'assistant', summary, [card])],
    plan: { id: id(n+4), turnId, normalizedAction: plan.action, planVersion: 1, status: 'awaiting_confirmation', confirmationAvailable: true, riskLevel: 'high',
      preview: { title: operation, summary, nativeReview: { operation, input, details, revision }, sideEffects: effects.map(description => ({ description })), affectedRecords: [] } },
  };
}
const invoiceDetails = {
  source: { attachmentId: sourceId, fileName: 'December-invoice.pdf', mimeType: 'application/pdf', sha256: 'c3'.repeat(32), sizeBytes: 12345 },
  vendor: { id: vendorId, name: 'Alder Print Supply', isActive: true, paymentTerms: null }, existing: null, identity: { status: 'new' },
  materials: [{ id: materialId, conversion: '1', minimum: '1', purchaseUnit: 'roll', inventoryUnit: 'roll', preferredVendorId: vendorId }], review: invoiceInput,
};
const args = ['Create a tracking draft with this original. No issue, receipt or payment.', ['vendor_document.attach_original', 'purchase_order.create_only_if_draft_target']];
export const legacy = fixture(10, 'Prepare the invoice as a tracking draft.', 'purchase_orders.apply_vendor_document', invoiceInput, invoiceDetails, ...args);
const { separateDraftConfirmed, ...canonical } = invoiceInput;
const lines = canonical.target.data.lineItems.map((line, i) => ({ ...line, materialName: i ? 'Satin wall film roll' : null, materialSku: i ? 'FILM-54' : null, purchaseUnit: i ? 'roll' : null, materialKind: i ? 'Catalog material' : 'Free text', lineTotal: i ? '89.00' : '15.00' }));
export const invoice = fixture(40, legacy.question, 'purchase_orders.apply_vendor_document', canonical, { ...invoiceDetails, review: canonical,
  materials: [{...invoiceDetails.materials[0], name: 'Satin wall film roll', sku: 'FILM-54', vendorSku: 'WALL-54'}], separateDraft: { required: false, candidates: [] },
  accounting: { subtotal: '104.00', grandTotal: '104.00', taxTotal: '0.00', shippingTotal: null, expectedTaxProvisional: false, otherCharges: [], lines },
}, ...args);
const credit = { customerId: id(30), amount: 5, type: 'credit', reason: 'Artwork allowance' };
export const balance = fixture(20, 'Prepare the balance adjustment.', 'customers.adjust_balance', credit, { ...credit, before: '20.00', after: '25.00' },
  'Adjust balance for River Graphics', ['Insert adjustment history and update the customer balance.']);
