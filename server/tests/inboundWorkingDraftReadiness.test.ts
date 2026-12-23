import { describe, expect, test } from '@jest/globals';
import { inboundOrderParsedDraftSchema, inboundOrderArtworkLinkSchema, inboundOrderReviewDraftPayloadSchema } from '@shared/inboundOrdersApi';
import { inboundArtworkPagesForPrepress, inboundArtworkAllocation, inboundDecisionResolvedByCurrentDraft, inboundReviewDraftProblems, validateInboundProductConfiguration, validateInboundReviewDraft, type InboundProductConfiguration } from '@shared/inboundOrderReadiness';
import { inboundArtworkSizeReview, inboundPdfFileIdentity } from '@shared/inboundPdfSizeAnalysis';

const configuration: InboundProductConfiguration = { productId: 'active-product', productName: 'Synthetic area print',
  requiresEnteredDimensions: true, fixedDimensions: null, activeTreeVersionId: 'active-tree', treeJson: null,
  requiredOptions: [], suggestedSelections: { schemaVersion: 2, selected: {} }, suggestions: [] };
function draft() {
  return inboundOrderReviewDraftPayloadSchema.parse({ reviewedCustomerJson: { selectedCustomerId: 'customer' }, reviewedOrderJson: { jobLabel: 'Campaign stickers' },
    reviewedArtworkJson: { status: 'to_follow' }, reviewedLineItemsJson: [{ selectedProductId: 'active-product', quantity: 125,
      width: 2, height: 2, dimensionsUnit: 'in', pbv2TreeVersionId: 'active-tree',
      pricingReviewJson: { priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 16500, priceOverrideSource: 'staff' } }],
    missingDecisionsJson: ['product', 'quantity', 'dimensions'].map(field => ({ field: `lineItems.0.${field}`, label: `${field} missing`, reason: 'Historical AI observation', severity: 'blocking' })) });
}
describe('canonical working-draft readiness', () => {
  test('file quantities stay separate from order readiness and never supply a missing sales quantity', () => {
    const current = draft();
    const line = current.reviewedLineItemsJson[0];
    line.quantity = 9;
    line.quantitySource = 'staff_selected';
    current.reviewedArtworkJson.status = 'supplied';
    line.artworkLinks = [inboundOrderArtworkLinkSchema.parse({fileId:'nine', filename:'nine.pdf', productionQuantity:null})];
    current.missingDecisionsJson = [{...current.missingDecisionsJson[0],
      field:'lineItems.0.productionQuantity',label:'Production quantity',reason:'Allocation incomplete'}];
    for (const allocation of [null,1,9]) {
      line.artworkLinks[0].productionQuantity = allocation;
      expect(inboundArtworkAllocation(line)?.valid).toBe(allocation === 9);
      expect(inboundDecisionResolvedByCurrentDraft(current,current.missingDecisionsJson[0])).toBe(allocation === 9);
      expect(inboundReviewDraftProblems(current)).toEqual([]);
      expect(line.quantity).toBe(9);
    }
    line.quantity = null;
    expect(inboundReviewDraftProblems(current).filter(problem => problem.target !== 'pricing')).toEqual([expect.objectContaining({target:'quantity',lineIndex:0})]);
  });
  test('only assigned artwork sampled by the saved interpretation can move page review to Prepress', () => {
    const current = draft();
    const line = current.reviewedLineItemsJson[0];
    current.reviewedArtworkJson.status = 'supplied';
    line.artworkLinks = [inboundOrderArtworkLinkSchema.parse({fileId:'art', filename:'banner.pdf', classification:'ARTWORK'})];
    current.missingDecisionsJson = [{...current.missingDecisionsJson[0], field:'source.visualCoverage'}];
    const sampled = {type:'PDF_ATTACHMENT', sourceId:'art', label:'banner.pdf', documentType:'artwork_reference',
      finalClassification:'ARTWORK', warnings:[{code:'pdf_visual_coverage_limited',message:'Sampled'}]};
    const withEvidence = (...items: unknown[]) => ({...current, reviewInterpretation:inboundOrderParsedDraftSchema.parse({
      customer:{},order:{},evidence:{items},
    })});
    const artwork = withEvidence(sampled);
    expect(inboundReviewDraftProblems(artwork)).toEqual([]);
    expect(inboundReviewDraftProblems(artwork, undefined, 'quote')).toMatchObject([{target:'page-review'}]);
    expect(inboundArtworkPagesForPrepress(artwork)).toMatchObject([{sourceId:'art'}]);
    for (const input of [current, withEvidence(), withEvidence({...sampled,sourceId:'different'}),
      withEvidence({...sampled,finalClassification:'REFERENCE'}), withEvidence({...sampled,documentType:'unknown'})]) {
      expect(inboundReviewDraftProblems(input)).toMatchObject([{target:'page-review'}]);
    }
    const mixed = withEvidence(sampled, {...sampled,sourceId:'po',finalClassification:'PO',documentType:'purchase_order'});
    line.quantity = null;
    expect(inboundReviewDraftProblems(artwork)).toContainEqual(expect.objectContaining({target:'quantity',lineIndex:0}));
    expect(inboundReviewDraftProblems(mixed)).toEqual(expect.arrayContaining([
      expect.objectContaining({target:'quantity',lineIndex:0}), expect.objectContaining({target:'page-review'}),
    ]));
    line.quantity = 125;
    current.missingDecisionsJson[0].status = 'resolved';
    expect(inboundArtworkPagesForPrepress(artwork)).toEqual([]);
  });
  test('either order identifier can satisfy default readiness; quotes do not require either', () => {
    const current = draft();
    expect(inboundReviewDraftProblems(current)).toEqual([]);
    current.reviewedOrderJson.jobLabel = ' \t\n ';
    const incomplete = inboundOrderReviewDraftPayloadSchema.parse(current);
    expect(incomplete.reviewedOrderJson.jobLabel).toBe('');
    expect(inboundReviewDraftProblems(incomplete)).toEqual([{ label: 'Enter a Job Label or customer PO.', target: 'jobLabel', lineIndex: null, fieldPath: 'reviewedOrderJson.jobLabel' }]);
    expect(inboundReviewDraftProblems(incomplete, undefined, 'quote')).toEqual([]);
    incomplete.reviewedOrderJson.poNumber = 'PO-123';
    expect(inboundReviewDraftProblems(incomplete)).toEqual([]);
    expect(inboundReviewDraftProblems(incomplete, undefined, 'order', 'label_required')).toMatchObject([{ target: 'jobLabel' }]);
    expect(inboundReviewDraftProblems(current, undefined, 'order', 'po_required')).toMatchObject([{ target: 'po', fieldPath: 'reviewedOrderJson.poNumber' }]);
  });
  test('three-sticker corrections resolve parsed-field aliases, due date and shipping without acknowledging history', () => {
    const current = draft();
    current.reviewedLineItemsJson[0].quantity = 3;
    current.reviewedOrderJson.dueDate = '2026-11-09';
    current.reviewedOrderJson.fulfillmentType = 'pickup';
    current.missingDecisionsJson = ['lineItems[0].productName', 'lineItems[0].quantity', 'lineItems[0].dimensions', 'order.requestedDueDate', 'order.shippingMethod'].map(field => ({
      field, label: `${field} needs confirmation`, reason: 'Not found during parsing', severity: 'blocking', status: 'still_blocking', resolutionNote: null,
    }));
    expect(validateInboundReviewDraft(current)).toEqual([]);
    expect(current.missingDecisionsJson.every(item => item.status === 'still_blocking')).toBe(true);
    current.reviewedOrderJson.fulfillmentType = 'unknown';
    expect(validateInboundReviewDraft(current).join(' ')).toContain('order.shippingMethod');
    current.reviewedLineItemsJson[0].selectedProductId = null;
    expect(validateInboundReviewDraft(current).join(' ')).toContain('select a product');
  });
  test('option observations use active configuration, while arbitrary requirements and real source conflicts stay unresolved', () => {
    const current = draft();
    const decision = { field: 'reviewedLineItemsJson[0].options', label: 'Confirm product options', reason: 'Missing options' };
    expect(inboundDecisionResolvedByCurrentDraft(current, decision)).toBe(false);
    expect(inboundDecisionResolvedByCurrentDraft(current, decision, [configuration])).toBe(true);
    expect(inboundDecisionResolvedByCurrentDraft(current, decision, [{ ...configuration, activeTreeVersionId: 'changed' }])).toBe(false);
    for (const field of ['lineItems.0.polePocketDetails', 'lineItems.0.grommetQuantity', 'source.lineItems[0].quantity']) {
      expect(inboundDecisionResolvedByCurrentDraft(current, { ...decision, field })).toBe(false);
    }
    expect(inboundDecisionResolvedByCurrentDraft(current, { ...decision, field: 'lineItems.0.quantity', reason: 'Source documents disagree about quantity' })).toBe(false);
    current.reviewedLineItemsJson.push({ ...current.reviewedLineItemsJson[0], quantity: null });
    expect(inboundDecisionResolvedByCurrentDraft(current, { ...decision, field: 'quantity' })).toBe(false);
    expect(inboundReviewDraftProblems(current).some(problem => problem.target === 'quantity' && problem.lineIndex === 1)).toBe(true);
    expect(inboundDecisionResolvedByCurrentDraft(current, { ...decision, field: 'lineItems[0].quantity' })).toBe(true);
  });
  test('sender ambiguity requires deliberate confirmation and historical contact observations clear from the current draft', () => {
    const current = draft();
    current.reviewedCustomerJson.senderMatch = { email: 'qa@example.invalid', status: 'ambiguous', candidates: [] };
    const selected = current.reviewedCustomerJson.selectedCustomerId;
    current.missingDecisionsJson = [{ field: 'customer.contact', label: 'Contact missing', reason: 'Historical AI finding', severity: 'blocking', status: 'still_blocking', resolutionNote: null }];
    expect(validateInboundReviewDraft(current)).toEqual([]);
    current.reviewedCustomerJson.selectedCustomerId = null;
    expect(validateInboundReviewDraft(current).join(' ')).toContain('multiple customer/contact relationships');
    current.reviewedCustomerJson.selectedCustomerId = selected;
    current.reviewedCustomerJson.selectedCustomerSource = 'staff_selected';
    current.reviewedCustomerJson.selectedContactId = 'confirmed-contact';
    expect(validateInboundReviewDraft(current)).toEqual([]);
  });
  test('three stickers corrected by staff clear historical field aliases, due date and shipping', () => {
    const current = draft();
    current.reviewedLineItemsJson[0].quantity = 3;
    current.reviewedOrderJson.dueDate = '2026-11-09';
    current.reviewedOrderJson.shipMethod = 'UPS Ground';
    current.missingDecisionsJson = ['product', 'line_items[0].finished_dimensions', 'quantity_confirmation', 'order.due_date', 'shipping_method'].map(field => ({
      field, label: `${field} missing`, reason: 'Historical AI observation', severity: 'blocking', status: 'still_blocking', resolutionNote: null,
    }));
    expect(current.missingDecisionsJson.map(decision => inboundDecisionResolvedByCurrentDraft(current, decision))).toEqual([true, true, true, true, true]);
    expect(validateInboundReviewDraft(current)).toEqual([]);
  });
  test('global findings require every line; indexed aliases cannot resolve a different line', () => {
    const current = draft();
    current.reviewedLineItemsJson.push({ ...structuredClone(current.reviewedLineItemsJson[0]), quantity: null, width: null, selectedProductId: null });
    const decision = (field: string) => ({ field, label: 'Missing field', reason: 'Historical observation' });
    for (const field of ['quantity_confirmation', 'product', 'finished_dimensions', 'reviewedLineItemsJson[1].quantity', 'line_items[1].product']) {
      expect(inboundDecisionResolvedByCurrentDraft(current, decision(field))).toBe(false);
    }
    expect(inboundDecisionResolvedByCurrentDraft(current, decision('line_items[0].quantity_confirmation'))).toBe(true);
    expect(inboundDecisionResolvedByCurrentDraft(current, { ...decision('custom.business_decision'), label: 'Confirm quantity discount' })).toBe(false);
    expect(validateInboundReviewDraft({ ...current, missingDecisionsJson: [{ ...decision('lineItems.0.options.special_finishing'), label: 'Choose unsupported finishing', severity: 'blocking', status: 'still_blocking', resolutionNote: null }] }).join(' ')).toContain('Choose unsupported finishing');
    expect(inboundDecisionResolvedByCurrentDraft(current, decision('order.due_date'))).toBe(false);
    expect(inboundDecisionResolvedByCurrentDraft(current, decision('shipping_method'))).toBe(false);
    current.reviewedOrderJson.fulfillmentType = 'pickup';
    expect(inboundDecisionResolvedByCurrentDraft(current, decision('shipping_method'))).toBe(true);
  });
  test('active PBV2 configuration clears fixed-size findings and owns required-options validation', () => {
    const current = draft(); const line = current.reviewedLineItemsJson[0]; line.width = null; line.height = null;
    const fixed = { ...configuration, requiresEnteredDimensions: false, fixedDimensions: { widthIn: 24, heightIn: 18, unit: 'in' as const } };
    const decision = { field: 'line_items[0].finished_dimensions', label: 'Missing size', reason: 'Historical observation' };
    expect(inboundDecisionResolvedByCurrentDraft(current, decision, [fixed])).toBe(true);
    expect(inboundDecisionResolvedByCurrentDraft(current, decision, [configuration])).toBe(false);
    const options = { ...decision, field: 'line_items[0].required_options' };
    expect(inboundDecisionResolvedByCurrentDraft(current, options)).toBe(false);
    expect(inboundDecisionResolvedByCurrentDraft(current, options, [fixed])).toBe(true);
    expect(inboundDecisionResolvedByCurrentDraft(current, options, [{ ...fixed, activeTreeVersionId: 'new-tree' }])).toBe(false);
    const conflict = { ...decision, reason: 'PO and email source documents disagree' };
    expect(inboundDecisionResolvedByCurrentDraft(current, conflict, [fixed])).toBe(false);
  });
  test('current product, quantity and finished dimensions supersede historical observations without erasing history', () => {
    const current = draft(); const history = structuredClone(current.missingDecisionsJson);
    expect(validateInboundReviewDraft(current)).toEqual([]);
    expect(validateInboundProductConfiguration(current.reviewedLineItemsJson[0], configuration, 0)).toEqual([]);
    expect(current.missingDecisionsJson).toEqual(history);
    current.reviewedLineItemsJson[0].selectedProductId = null;
    expect(validateInboundReviewDraft(current).join(' ')).toContain('select a product');
    current.reviewedLineItemsJson[0].quantity = null;
    expect(validateInboundReviewDraft(current).join(' ')).toContain('quantity is required');
  });
  test('invalid finished size, stale trees and unavailable catalog products remain actionable; fixed products derive their size', () => {
    const line = draft().reviewedLineItemsJson[0]; line.width = null;
    expect(validateInboundProductConfiguration(line, configuration, 0).join(' ')).toContain('width and height');
    expect(validateInboundProductConfiguration(line, null, 0).join(' ')).toContain('active product');
    expect(validateInboundProductConfiguration(line, { ...configuration, activeTreeVersionId: 'new-tree' }, 0).join(' ')).toContain('options changed');
    expect(validateInboundProductConfiguration(line, { ...configuration, requiresEnteredDimensions: false, fixedDimensions: { widthIn: 24, heightIn: 18, unit: 'in' } }, 0)).toEqual([]);
  });
  test('actual source conflicts and unrelated required decisions remain blocking after staff field correction', () => {
    const current = draft();
    const conflict = { field: 'evidence.reconciliation', label: 'Conflicting PO evidence', reason: 'Source documents disagree', severity: 'blocking' as const, status: 'still_blocking' as const, resolutionNote: null };
    current.missingDecisionsJson.push(conflict);
    expect(inboundDecisionResolvedByCurrentDraft(current, conflict)).toBe(false);
    expect(validateInboundReviewDraft(current).join(' ')).toContain('Conflicting PO evidence');
    const pdfObservation = { ...conflict, field: 'evidence.dimensions', label: 'PDF page size differs from finished size', reason: 'PDF artwork has bleed' };
    current.missingDecisionsJson = [pdfObservation];
    expect(validateInboundReviewDraft(current)).toEqual([]);
    current.reviewedLineItemsJson[0].width = null;
    expect(validateInboundProductConfiguration(current.reviewedLineItemsJson[0], configuration, 0).join(' ')).toContain('width and height');
  });
  test.each([[2.25, 2, 2, 2, true], [25, 37, 24, 36, true], [2, 2, 2, 2, false]])('PDF %s × %s and finished %s × %s are nonblocking metadata', (pdfWidth, pdfHeight, widthIn, heightIn, discrepancy) => {
    const file = { id: 'file', fileRecordId: 'record', checksum: 'checksum', sizeBytes: 20, status: 'available', sourceFilename: 'art.pdf', metadataJson: {} };
    file.metadataJson = { pdfSizeAnalysis: { status: 'succeeded', fileIdentity: inboundPdfFileIdentity(file), uniformPageSize: true,
      effectiveWidthInches: pdfWidth, effectiveHeightInches: pdfHeight } };
    expect(inboundArtworkSizeReview(file, { widthIn, heightIn })).toMatchObject({ discrepancy, blocking: false,
      pdfDimensions: { widthIn: pdfWidth, heightIn: pdfHeight }, finishedDimensions: { widthIn, heightIn } });
    expect(inboundArtworkSizeReview({ ...file, checksum: 'changed' }, { widthIn, heightIn })).toBeNull();
    expect(inboundArtworkSizeReview({ ...file, status: 'quarantined' }, { widthIn, heightIn })).toBeNull();
  });
});
