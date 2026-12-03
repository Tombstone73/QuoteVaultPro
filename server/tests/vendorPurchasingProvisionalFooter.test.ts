import { purchasingAttestationReason, supportsProvisionalTax, type Evidence } from '../services/assistant/vendorPurchasingPreparation';

const row = { vendorSku: 'S-2', description: 'Paper', quantity: '2', unit: 'roll', unitCost: '10.00', lineTotal: '20.00', excerpt: 'S-2 Paper 2 roll @ 10.00 = 20.00' };
const evidence: Evidence = { vendorName: 'Example', documentTitle: 'Order Confirmation', invoiceRef: null, documentDate: null, poNumber: null, currency: null, subtotal: '20.00', tax: null, freight: '0.00', total: null, otherCharges: [], lines: [row] };
const source = ['Example Order Confirmation', row.excerpt, 'Subtotal $20.00', 'Shipping $0.00'];
const metadata = ['Shipping notice: Ground delivery', 'Tracking number: 785120438691', 'Ship to: Receiving, 63 Fixture Road, Sparks NV 89431', 'Card ending in 4821', 'Phone: 800.555.0146', 'Page 1 of 1'];

test.each(metadata)('accepts attested metadata without treating it as a price: %s', field => {
  expect(supportsProvisionalTax(evidence, [...source, field].join(' '))).toBe(true);
});

test.each([' ', '\n'])('reconciled confirmation with administrative footer (separator %j)', separator => {
  const text = [...source, ...metadata].join(separator);
  expect(purchasingAttestationReason(evidence, text, true)).toBeNull();
  expect(supportsProvisionalTax(evidence, text)).toBe(true);
});

test.each(['7', '7.00', '$7', 'Local supplement 7', 'Billed separately', 'Shipping fee TBD', 'Card ending in 4821 $7', 'Card ending in 4821 7', 'Phone: 800.555.0146 7', 'Tracking number: 785120438691 7'])('does not discard unexplained footer: %s', footer => {
  expect(supportsProvisionalTax(evidence, [...source, ...metadata, footer].join(' '))).toBe(false);
});
