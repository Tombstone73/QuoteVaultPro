import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Fixed, reviewed excerpts only. Request inputs never become paths or selectors.
const excerpts = {
  matrix: [
    ['shared/productOptionPricingMatrix.ts', 'export type ProductOptionPricingMatrixRow', 'export type ProductOptionPricingMatrixErrorCode'],
    ['shared/productOptionPricingMatrix.ts', 'function resolveMatrixVariableValue', '/**'],
    ['shared/tests/productOptionPricingMatrix.test.ts', 'test("projects matrix base_price cells', 'test("extracts top-level pricingMatrix'],
  ],
  preview: [
    ['server/operations/productSandboxPreview.ts', 'export const productPricingCase', 'function rejectedPricing'],
    ['server/tests/pricingPreviewValidation.test.ts', "test('accepts and normalizes a valid payload", "test('invalid preview payload"],
  ],
};

export function buildPbv2PricingReference(root = process.cwd()) {
  return Object.fromEntries(Object.entries(excerpts).map(([topic, entries]) => [topic, entries.map(([path, anchor, next]) => {
    const source = readFileSync(resolve(root, path), 'utf8').replaceAll('\r\n', '\n');
    const start = source.indexOf(anchor);
    const end = source.indexOf(next, start + anchor.length);
    if (start < 0 || end < 0) throw new Error('Approved PBV2 excerpt has changed in ' + path);
    const excerpt = source.slice(start, end).trimEnd();
    if (excerpt.length > 2400) throw new Error('Approved PBV2 excerpt exceeded its bound in ' + path);
    const startLine = source.slice(0, start).split('\n').length;
    return { path, startLine, endLine: startLine + excerpt.split('\n').length - 1,
      digest: createHash('sha256').update(excerpt).digest('hex'), excerpt };
  })]));
}
