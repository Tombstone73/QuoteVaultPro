import { purchasingAttestationReason, resolvePurchasingReview, type Evidence } from '../services/assistant/vendorPurchasingPreparation';

const row = { vendorSku: 'S-2', description: 'Paper', quantity: '2', unit: 'roll', unitCost: '10.00', lineTotal: '20.00', excerpt: 'S-2 Paper 2 roll @ 10.00 = 20.00' };
const evidence: Evidence = { vendorName: 'Example', documentTitle: 'Order Confirmation', invoiceRef: null, documentDate: null, poNumber: null, currency: null, subtotal: '20.00', tax: null, freight: '0.00', total: null, otherCharges: [], lines: [row] };
const source = ['Example Order Confirmation', row.excerpt, 'Subtotal $20.00', 'Shipping $0.00'];
const metadata = ['Shipping notice: Ground delivery', 'Tracking number: 785120438691', 'Ship to: Receiving, 63 Fixture Road, Sparks NV 89431', 'Card ending in 4821', 'Phone: 800.555.0146', 'Page 1 of 1'];

test.each([' ', '\n'])('reconciled confirmation with administrative footer (separator %j)', separator => {
  const text = [...source, ...metadata].join(separator);
  expect(purchasingAttestationReason(evidence, text, true)).toBeNull();
});

test.each(['', '7', '$7', 'Local supplement 7', 'Billed separately', 'Shipping fee TBD'])('does not infer tax from a footer: %s', async footer => {
  const facts=await resolvePurchasingReview('org',evidence,{target:'draft',materials:{}},{vendors:async()=>[{id:'v',name:'Example'}],materials:async()=>[],orders:async()=>[],currency:async()=>'USD'},'source',null,false,[...source,...metadata,footer].join(' '));
  expect(evidence.tax).toBeNull(); expect(facts.blockers).not.toContainEqual(expect.stringMatching(/Confirm tax/)); expect(facts.target).toBeNull();
});
