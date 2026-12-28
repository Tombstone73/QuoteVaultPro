import { beforeEach, expect, jest, test } from '@jest/globals';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { OptionTreeV2 } from '@shared/optionTreeV2';

const dialect = new PgDialect();
const reads: Array<{ table: string; params: unknown[]; sql: string }> = [];
let rows: any[] = [];
let customer: any;
let portalUserId: string | null = 'portal-user';
const priceLineItem = jest.fn(async (_input: any) => ({ lineTotalCents: 10500 }));
const db: any = {
  select: () => {
    let table = '';
    const query: any = {
      from: (source: any) => { table = getTableName(source); return query; },
      innerJoin: () => query,
      leftJoin: () => query,
      where: (predicate: any) => {
        const compiled = dialect.sqlToQuery(predicate);
        reads.push({ table, params: compiled.params, sql: compiled.sql });
        return query;
      },
      orderBy: () => query,
      limit: (count: number) => count === 1 ? Promise.resolve(rows) : query,
      offset: async () => rows,
    };
    return query;
  },
  selectDistinct: () => {
    let table = '';
    const query: any = {
      from: (source: any) => { table = getTableName(source); return query; },
      innerJoin: () => query,
      leftJoin: () => query,
      where: (predicate: any) => {
        const compiled = dialect.sqlToQuery(predicate);
        reads.push({ table, params: compiled.params, sql: compiled.sql });
        return query;
      },
      orderBy: async () => [{ category: 'Signs' }],
    };
    return query;
  },
};
class PortalAccessError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
jest.unstable_mockModule('../db', () => ({ db }));
class ProductPricingReadError extends Error {
  code = 'PBV2_PRICING_UNAVAILABLE';
}
jest.unstable_mockModule('../services/pricing/PricingService', () => ({ priceLineItem, ProductPricingReadError }));
jest.unstable_mockModule('../services/portal.service', () => ({
  PortalAccessError,
  getPortalScope: () => ({ userId: portalUserId, organizationId: 'org-a', customerId: 'customer-a', customer }),
}));
const { mayShowStorefrontProduct, hasStorefrontPricing, projectStorefrontOptions, listPortalStorefrontProducts, getPortalStorefrontProduct, previewPortalStorefrontPrice, canPortalAccessStorefrontImage } = await import('../services/portalStorefront.service');

const tree: OptionTreeV2 = {
  schemaVersion: 2, rootNodeIds: ['root'],
  nodes: {
    root: { id: 'root', kind: 'group', label: 'Options' },
    sides: { id: 'sides', kind: 'question', label: 'Print Sides', input: { type: 'select', selectionKey: 'sides', required: true, defaultValue: 'single' }, choices: [
      { value: 'single', label: 'Single-Sided' }, { value: 'double', label: 'Double-Sided', priceDeltaCents: 500 },
    ] },
    grommets: { id: 'grommets', kind: 'question', label: 'Grommets', ui: { helpText: 'Choose a location.' }, input: { type: 'select', selectionKey: 'grommets', defaultValue: 'none' }, choices: [
      { value: 'none', label: 'None' }, { value: 'top', label: 'Top 2 Corners', priceDeltaCents: 50 },
    ], visibility: { rules: [{ type: 'equals', selectionKey: 'sides', value: 'double' }] } },
    internal: { id: 'internal', kind: 'computed', label: 'Material cost', pricingImpact: [{ mode: 'addFlat', amountCents: 12345 }] },
  },
  edges: [{ fromNodeId: 'root', toNodeId: 'sides' }, { fromNodeId: 'root', toNodeId: 'grommets' }, { fromNodeId: 'root', toNodeId: 'internal' }],
};

function product(overrides: Record<string, unknown> = {}) {
  return {
    id: 'product-a', name: 'Yard Sign', description: 'A printed sign', category: 'Signs', thumbnailUrls: ['https://example.com/sign.png'],
    measurementMode: 'dimensions_required', pricingProfileConfig: null, pbv2ActiveTreeVersionId: 'tree-a',
    isActive: true, storefrontVisible: true, portalOrderable: false, artworkPolicy: 'not_required',
    isTaxable: true, productTypeId: null, requiresProofApproval: false, activeTreeStatus: 'ACTIVE', treeJson: tree,
    ...overrides,
  };
}

beforeEach(() => {
  rows = [product()];
  reads.length = 0;
  customer = { pricingTier: 'default', productVisibilityMode: 'default' };
  portalUserId = 'portal-user';
  priceLineItem.mockClear();
});

test('catalog visibility is active and explicit while pricing readiness is independent', () => {
  expect(mayShowStorefrontProduct(product())).toBe(true);
  for (const patch of [{ storefrontVisible: false }, { isActive: false }]) expect(mayShowStorefrontProduct(product(patch))).toBe(false);
  for (const patch of [
    { activeTreeStatus: 'DRAFT' }, { pbv2ActiveTreeVersionId: null, treeJson: null },
    { pricingProfileConfig: { pbv2Override: { enabled: true, versionId: 'draft-tree' } } },
  ]) {
    expect(mayShowStorefrontProduct(product(patch))).toBe(true);
    expect(hasStorefrontPricing(product(patch))).toBe(false);
  }
});

test('ordering approval is separate from catalog visibility and pricing', async () => {
  rows = [product()];
  expect((await listPortalStorefrontProducts({ query: {} } as any)).items[0]).toMatchObject({ pricingAvailable: true, orderable: false });
  rows = [product({ portalOrderable: true })];
  expect((await listPortalStorefrontProducts({ query: {} } as any)).items[0]).toMatchObject({ pricingAvailable: true, orderable: true });
});

test('customer-safe DTO omits PBV2 rules, price impacts, and internal nodes', () => {
  const initial = projectStorefrontOptions(tree);
  expect(initial.options.map((option) => option.label)).toEqual(['Print Sides']);
  expect(initial.effectiveSelections).toEqual({ option_1: 'single' });
  const expanded = projectStorefrontOptions(tree, { sides: 'double' });
  expect(expanded.options.map((option) => option.label)).toEqual(['Print Sides', 'Grommets']);
  expect(expanded.options[1].helpText).toBe('Choose a location.');
  expect(JSON.stringify(expanded.options)).not.toMatch(/priceDeltaCents|pricingImpact|Material cost|treeJson/);
});

test('catalog thumbnails accept only safe same-origin objects or HTTPS URLs', async () => {
  rows = [product({ thumbnailUrls: ['/objects/uploads/sign.png'] })];
  expect((await listPortalStorefrontProducts({ query: {} } as any)).items[0].imageUrl).toBe('/objects/uploads/sign.png');
  rows = [product({ thumbnailUrls: ['/objects/../api/admin', 'javascript:alert(1)'] })];
  expect((await listPortalStorefrontProducts({ query: {} } as any)).items[0].imageUrl).toBeNull();
});

test('detail gallery returns all customer-safe images in saved primary order', async () => {
  rows = [product({ thumbnailUrls: ['/objects/uploads/first.webp', 'javascript:alert(1)', 'https://example.com/second.png'] })];
  const detail = await getPortalStorefrontProduct({} as any, 'product-a');
  expect(detail?.imageUrl).toBe('/objects/uploads/first.webp');
  expect(detail?.imageUrls).toEqual(['/objects/uploads/first.webp', 'https://example.com/second.png']);
});

test('portal image access requires an assigned image on a visible product in the customer tenant', async () => {
  expect(await canPortalAccessStorefrontImage({} as any, '/objects/uploads/sign.png')).toBe(true);
  expect(reads[0].params).toContain('org-a');
  expect(reads[0].sql).toMatch(/thumbnail_urls.*@>/);
  expect(reads[0].sql).toContain('storefront_visible');
  customer.productVisibilityMode = 'linked-only';
  reads.length = 0;
  expect(await canPortalAccessStorefrontImage({} as any, '/objects/uploads/sign.png')).toBe(true);
  expect(reads.some((read) => read.params.includes('customer-a'))).toBe(true);
  rows = [];
  expect(await canPortalAccessStorefrontImage({} as any, '/objects/uploads/sign.png')).toBe(false);
  expect(await canPortalAccessStorefrontImage({} as any, 'https://other.example/image.png')).toBe(false);
});

test('catalog and detail reads are organization-scoped and return only projected fields', async () => {
  const catalog = await listPortalStorefrontProducts({ query: {} } as any);
  expect(catalog.items).toEqual([{ id: 'product-a', name: 'Yard Sign', description: 'A printed sign', category: 'Signs', imageUrl: 'https://example.com/sign.png', pricingAvailable: true, orderable: false }]);
  expect(catalog).toMatchObject({ categories: ['Signs'], hasMore: false, page: 0 });
  expect(reads[0].params).toContain('org-a');
  expect(reads[0].sql).toContain('storefront_visible');
  expect(reads[1].params).toContain('org-a');
  const detail = await getPortalStorefrontProduct({} as any, 'product-a');
  expect(detail?.defaults.selections).toEqual({ option_1: 'single' });
  expect(detail).not.toHaveProperty('treeJson');
  expect(reads[2].params).toContain('org-a');
  expect(reads[2].params).toContain('product-a');
});

test('portal scope is required before catalog reads', async () => {
  portalUserId = null;
  await expect(listPortalStorefrontProducts({ query: {} } as any)).rejects.toMatchObject({ statusCode: 403 });
  expect(reads).toHaveLength(0);
});

test('unpublished and overridden products remain browsable without pricing data or preview calls', async () => {
  for (const patch of [
    { pbv2ActiveTreeVersionId: null, activeTreeStatus: null, treeJson: null },
    { activeTreeStatus: 'DRAFT' },
    { pricingProfileConfig: { pbv2Override: { enabled: true } } },
  ]) {
    rows = [product(patch)];
    const catalog = await listPortalStorefrontProducts({ query: {} } as any);
    expect(catalog.items[0].pricingAvailable).toBe(false);
    const detail = await getPortalStorefrontProduct({} as any, 'product-a');
    expect(detail).toMatchObject({ pricingAvailable: false, options: [], defaults: { selections: {} } });
    expect(JSON.stringify(detail)).not.toMatch(/treeJson|pricingProfileConfig|pbv2Override/);
    await expect(previewPortalStorefrontPrice({ body: { quantity: 1 } } as any, 'product-a')).rejects.toMatchObject({ statusCode: 422 });
    expect(priceLineItem).not.toHaveBeenCalled();
  }
});

test('catalog search and category are tenant-scoped before page limits', async () => {
  rows = Array.from({ length: 101 }, (_, index) => product({ id: `product-${index}` }));
  const result = await listPortalStorefrontProducts({ query: { search: 'yard', category: 'Signs', page: '2' } } as any);
  expect(result.items).toHaveLength(100);
  expect(result.hasMore).toBe(true);
  expect(result.page).toBe(2);
  expect(reads[0].params).toEqual(expect.arrayContaining(['org-a', '%yard%', 'Signs']));
  expect(reads[1].params).toContain('org-a');
});

test('linked-only customers require the matching customer/product relation', async () => {
  customer.productVisibilityMode = 'linked-only';
  await listPortalStorefrontProducts({ query: {} } as any);
  expect(reads.some((read) => read.params.includes('customer-a'))).toBe(true);
  expect(reads.every((read) => read.params.includes('org-a') || read.params.includes('customer-a'))).toBe(true);
});

test('price preview delegates to the same server priceLineItem input as Quote/Order, without writes', async () => {
  const result = await previewPortalStorefrontPrice({ body: { quantity: 100, widthIn: 24, heightIn: 18, selections: { option_1: 'double', option_2: 'top' } } } as any, 'product-a');
  expect(priceLineItem).toHaveBeenCalledWith({ organizationId: 'org-a', productId: 'product-a', quantity: 100, widthIn: 24, heightIn: 18, pbv2ExplicitSelections: { sides: 'double', grommets: 'top' }, pbv2TreeVersionIdOverride: 'tree-a', accountPricing: customer });
  expect(result?.totalCents).toBe(10500);
  expect(result?.unitPriceCents).toBe(105);
  expect(result).not.toHaveProperty('pbv2SnapshotJson');
});

test('fixed dimensions use the published tree and custom dimensions require valid input', async () => {
  rows = [product({ treeJson: { ...tree, meta: { fixedDimensions: { widthIn: 24, heightIn: 18 } } } })];
  const detail = await getPortalStorefrontProduct({} as any, 'product-a');
  expect(detail).toMatchObject({ dimensionsRequired: false, fixedDimensions: { widthIn: 24, heightIn: 18 } });
  await previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 999, heightIn: 999, selections: {} } } as any, 'product-a');
  expect(priceLineItem).toHaveBeenCalledWith(expect.objectContaining({ widthIn: 24, heightIn: 18, pbv2TreeVersionIdOverride: 'tree-a' }));

  rows = [product()];
  priceLineItem.mockClear();
  await expect(previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 0, heightIn: 18 } } as any, 'product-a'))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(priceLineItem).not.toHaveBeenCalled();
});

test('invalid product option fails before canonical pricing', async () => {
  await expect(previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 24, heightIn: 18, selections: { option_1: 'unknown' } } } as any, 'product-a'))
    .rejects.toMatchObject({ statusCode: 400, message: 'Invalid product option' });
  expect(priceLineItem).not.toHaveBeenCalled();
});

test('hidden stale child selections are stripped before canonical pricing', async () => {
  await previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 24, heightIn: 18, selections: { option_1: 'single', option_2: 'top' } } } as any, 'product-a');
  expect(priceLineItem).toHaveBeenCalledWith(expect.objectContaining({ pbv2ExplicitSelections: { sides: 'single' } }));
});

test('newly revealed required options are returned without calculating a premature price', async () => {
  const conditionalTree = structuredClone(tree);
  const grommets = conditionalTree.nodes.grommets;
  if (!grommets || !grommets.input) throw new Error('Missing test option');
  grommets.input.required = true;
  delete grommets.input.defaultValue;
  rows = [product({ treeJson: conditionalTree })];

  const incomplete = await previewPortalStorefrontPrice({ body: { quantity: 100, widthIn: 24, heightIn: 18, selections: { option_1: 'double' } } } as any, 'product-a');
  expect(incomplete).toMatchObject({ priceAvailable: false, unitPriceCents: null, totalCents: null });
  expect(incomplete?.options.map((option) => option.label)).toEqual(['Print Sides', 'Grommets']);
  expect(priceLineItem).not.toHaveBeenCalled();

  const complete = await previewPortalStorefrontPrice({ body: { quantity: 100, widthIn: 24, heightIn: 18, selections: { option_1: 'double', option_2: 'top' } } } as any, 'product-a');
  expect(complete?.priceAvailable).toBe(true);
  expect(priceLineItem).toHaveBeenCalledTimes(1);
});

test('margin-dependent pricing routes to the staff Quote workflow', async () => {
  customer.defaultMarginPercent = '10';
  await expect(previewPortalStorefrontPrice({ body: { quantity: 1 } } as any, 'product-a')).rejects.toMatchObject({ statusCode: 422, code: 'ACCOUNT_PRICING_UNAVAILABLE' });
  expect(priceLineItem).not.toHaveBeenCalled();
});

test('canonical account pricing applies one adjustment and preserves the published PBV2 floor', async () => {
  const { resolvePbv2AccountAdjustment } = await import('../services/pricing/pbv2AccountPricing');
  const discounts = { pricingTier: 'default', defaultDiscountPercent: '25', defaultMarkupPercent: null, defaultMarginPercent: null };
  expect(resolvePbv2AccountAdjustment(discounts, 1500, 1400)).toMatchObject({
    rule: 'discount', percent: 25, publishedTotalCents: 1500, sellingTotalCents: 1400,
  });
  expect(resolvePbv2AccountAdjustment({ ...discounts, defaultMarkupPercent: '15' }, 1500, 1400)).toMatchObject({
    rule: 'markup', percent: 15, sellingTotalCents: 1725,
  });
  expect(resolvePbv2AccountAdjustment({ ...discounts, defaultMarginPercent: '25' }, 1500, 1400)).toBeUndefined();
});

test('missing published pricing is a permanent safe state', async () => {
  rows = [product({ pbv2ActiveTreeVersionId: null, activeTreeStatus: null, treeJson: null })];
  await expect(previewPortalStorefrontPrice({ body: { quantity: 1 } } as any, 'product-a')).rejects.toMatchObject({ statusCode: 422, code: 'PRODUCT_PRICING_NOT_CONFIGURED' });
  expect(priceLineItem).not.toHaveBeenCalled();
});

test('canonical pricing configuration failure is classified without exposing rules', async () => {
  priceLineItem.mockImplementationOnce(async () => { throw new Error('PBV2 tree base pricing (meta.pricingV2.base) not configured. Internal rule.'); });
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 24, heightIn: 24, selections: {} } } as any, 'product-a'))
      .rejects.toMatchObject({ statusCode: 422, code: 'PRODUCT_PRICING_NOT_CONFIGURED', message: 'Product pricing is not configured.' });
    expect(JSON.stringify(spy.mock.calls)).not.toContain('Internal rule');
  } finally { spy.mockRestore(); }
});

test('unknown canonical failure is temporary and has a traceable safe reference', async () => {
  priceLineItem.mockImplementationOnce(async () => { throw Object.assign(new Error('Sensitive database detail'), { code: '08006' }); });
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(previewPortalStorefrontPrice({ body: { quantity: 1, widthIn: 24, heightIn: 24, selections: {} } } as any, 'product-a'))
      .rejects.toMatchObject({ statusCode: 503, code: 'TEMPORARY_PRICING_FAILURE', message: 'Pricing is temporarily unavailable.', referenceId: expect.any(String) });
    expect(JSON.stringify(spy.mock.calls)).toContain('08006');
    expect(JSON.stringify(spy.mock.calls)).not.toContain('Sensitive database detail');
  } finally { spy.mockRestore(); }
});
