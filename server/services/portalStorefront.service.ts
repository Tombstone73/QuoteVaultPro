import { unsupportedPortalPricingFields } from '@shared/portalPermissions';
import { and, arrayContains, eq, exists, ilike, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { OptionNodeV2, OptionTreeV2 } from '@shared/optionTreeV2';
import { customerVisibleProducts, pbv2TreeVersions, products } from '@shared/schema';
import { filterPbv2ChoicesForRuntime, getRenderablePbv2QuestionNodeIds, sortPbv2Choices } from '@shared/pbv2OrderEntryRuntime';
import { resolveRuntimeVisibility } from '@shared/optionTreeV2Runtime';
import { getPbv2FixedDimensions } from '@shared/pbv2/fixedDimensions';
import { db } from '../db';
import { priceLineItem, ProductPricingReadError } from './pricing/PricingService';
import { getPortalScope, PortalAccessError } from './portal.service';

type StorefrontChoice = { value: string; label: string; description: string | null };
export type PortalProductPriceErrorCode = 'PRODUCT_PRICING_NOT_CONFIGURED' | 'ACCOUNT_PRICING_UNAVAILABLE' | 'CONFIGURATION_CANNOT_BE_PRICED' | 'TEMPORARY_PRICING_FAILURE';

export class PortalProductPriceError extends PortalAccessError {
  constructor(statusCode: number, readonly code: PortalProductPriceErrorCode, message: string, readonly referenceId?: string) {
    super(statusCode, message);
  }
}

export function classifyCanonicalPortalPricingError(error: unknown): Pick<PortalProductPriceError, 'statusCode' | 'code' | 'message'> {
  const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : '';
  const message = error instanceof Error ? error.message : '';
  if (error instanceof ProductPricingReadError || /PBV2 tree (?:metadata missing|base pricing .*not configured)|This product needs base pricing configured/.test(message)) {
    return { statusCode: 422, code: 'PRODUCT_PRICING_NOT_CONFIGURED', message: 'Product pricing is not configured.' };
  }
  if (code === 'PBV2_PRICING_MATRIX_ERROR' || code === 'PBV2_FORMULA_ERROR' || code.startsWith('PBV2_E_')
    || /^(?:width|height|quantity) must be a positive number$|^Invalid pricing output$/.test(message)) {
    return { statusCode: 422, code: 'CONFIGURATION_CANNOT_BE_PRICED', message: 'This configuration cannot be priced.' };
  }
  return { statusCode: 503, code: 'TEMPORARY_PRICING_FAILURE', message: 'Pricing is temporarily unavailable.' };
}

function logPortalPricingFailure(error: unknown, referenceId: string) {
  const exception = error as { name?: unknown; code?: unknown; cause?: { code?: unknown }; stack?: unknown } | null;
  const safeCode = (value: unknown) => typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : undefined;
  const stackLine = typeof exception?.stack === 'string' ? exception.stack.split('\n').slice(1).find((line) => line.includes(' at ')) : undefined;
  console.error('[Portal Product Calculator pricing] calculation failed', {
    referenceId,
    stage: 'canonical_pricing',
    errorName: typeof exception?.name === 'string' ? exception.name.slice(0, 64) : 'unknown',
    errorCode: safeCode(exception?.code),
    causeCode: safeCode(exception?.cause?.code),
    source: stackLine?.trim().slice(0, 240),
  });
}
export type StorefrontOption = {
  key: string;
  label: string;
  type: string;
  required: boolean;
  helpText: string | null;
  choices: StorefrontChoice[];
  min: number | null;
  max: number | null;
  step: number | null;
};

export type StorefrontProduct = {
  id: string;
  name: string;
  description: string;
  category: string | null;
  thumbnailUrls: string[];
  measurementMode: string;
  pricingProfileConfig: unknown;
  pbv2ActiveTreeVersionId: string | null;
  portalOrderable: boolean;
  artworkPolicy: 'not_required' | 'required';
  isTaxable: boolean;
  productTypeId: string | null;
  requiresProofApproval: boolean;
  activeTreeStatus: string | null;
  treeJson: Record<string, unknown> | null;
};

function safeImageUrl(urls: string[]): string | null {
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    // Product thumbnail uploads are commonly stored as authenticated,
    // same-origin object paths rather than absolute CDN URLs.
    if (raw.startsWith('/objects/') && !raw.includes('..') && !/[?#\\]/.test(raw)) return raw;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return parsed.toString();
    } catch { /* Ignore invalid thumbnail metadata. */ }
  }
  return null;
}

function safeImageUrls(urls: string[]): string[] {
  return urls.flatMap((url) => {
    const safe = safeImageUrl([url]);
    return safe ? [safe] : [];
  });
}

function hasEditorPricingOverride(product: Pick<StorefrontProduct, 'pricingProfileConfig'>): boolean {
  const config = product.pricingProfileConfig as { pbv2Override?: { enabled?: boolean } } | null;
  return config?.pbv2Override?.enabled === true;
}

export function mayShowStorefrontProduct(product: {
  isActive: boolean;
  storefrontVisible: boolean;
}): boolean {
  return product.isActive === true && product.storefrontVisible === true;
}

export function hasStorefrontPricing(product: Pick<StorefrontProduct, 'pbv2ActiveTreeVersionId' | 'activeTreeStatus' | 'pricingProfileConfig'>): boolean {
  return Boolean(product.pbv2ActiveTreeVersionId && product.activeTreeStatus === 'ACTIVE')
    && !hasEditorPricingOverride(product);
}

function safeText(value: unknown, max = 400): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function nodeMap(tree: OptionTreeV2): Record<string, OptionNodeV2> {
  if (Array.isArray((tree as any).nodes)) {
    return Object.fromEntries((tree as any).nodes.filter((node: any) => node?.id).map((node: any) => [node.id, node]));
  }
  return tree.nodes ?? {};
}

function selectionKey(node: OptionNodeV2): string {
  return node.input?.selectionKey || node.key || node.id;
}

function optionEntries(tree: OptionTreeV2) {
  const nodes = nodeMap(tree);
  return getRenderablePbv2QuestionNodeIds(tree).map((id, index) => ({
    publicKey: `option_${index + 1}`,
    node: nodes[id],
  })).filter((entry) => Boolean(entry.node));
}

function selectedValue(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) && 'value' in value
    ? (value as { value: unknown }).value : value;
}

/** Project only display controls. Never serialize PBV2 pricing rules or tree JSON. */
export function projectStorefrontOptions(tree: OptionTreeV2, selections: Record<string, unknown> = {}) {
  const entries = optionEntries(tree);
  const selected = Object.fromEntries(Object.entries(selections).map(([key, value]) => [key, { value: selectedValue(value) }]));
  const runtime = resolveRuntimeVisibility(tree, { schemaVersion: 2, selected });
  const visibleNodeIds = new Set(runtime.visibleNodeIds);
  const visibleChoiceIds = new Set(runtime.visibleChoiceIds);
  const options: StorefrontOption[] = [];
  const effectiveSelections: Record<string, unknown> = {};
  for (const { publicKey, node } of entries) {
    if (!visibleNodeIds.has(node.id) || !node.input) continue;
    const type = String(node.input.type || '').toLowerCase();
    const choices = filterPbv2ChoicesForRuntime(node.id, sortPbv2Choices(node.choices), visibleChoiceIds)
      .map((choice) => ({ value: String(choice.value), label: safeText(choice.label, 120) || String(choice.value), description: safeText(choice.description, 300) }));
    const limits = node.input.constraints?.number;
    options.push({
      key: publicKey,
      label: safeText(node.label, 120) || 'Option',
      type,
      required: node.input.required === true,
      helpText: safeText(node.ui?.helpText || node.description, 400),
      choices,
      min: Number.isFinite(limits?.min) ? limits!.min! : null,
      max: Number.isFinite(limits?.max) ? limits!.max! : null,
      step: Number.isFinite(limits?.step) ? limits!.step! : null,
    });
    const value = runtime.effectiveSelections[selectionKey(node)];
    if (value !== undefined) effectiveSelections[publicKey] = value;
  }
  return { options, effectiveSelections, entries, runtime };
}

export function decodeSelections(tree: OptionTreeV2, raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new PortalAccessError(400, 'Invalid product options');
  const incoming = raw as Record<string, unknown>;
  const entries = optionEntries(tree);
  if (Object.keys(incoming).length > entries.length || entries.length > 100) throw new PortalAccessError(400, 'Invalid product options');
  const byPublicKey = new Map(entries.map((entry) => [entry.publicKey, entry.node]));
  const decoded: Record<string, unknown> = {};
  for (const [publicKey, value] of Object.entries(incoming)) {
    const node = byPublicKey.get(publicKey);
    if (!node) throw new PortalAccessError(400, 'Invalid product options');
    // Bound raw data before runtime visibility evaluation. Validate against the
    // input type only after hidden descendants have been discarded.
    if (!(typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
      || (typeof value === 'string' && value.length <= 500)
      || (Array.isArray(value) && value.length <= 30 && value.every((item) => typeof item === 'string' && item.length <= 500)))) {
      throw new PortalAccessError(400, 'Invalid product option');
    }
    decoded[selectionKey(node)] = value;
  }
  // A previously visible child may become hidden when a parent choice changes.
  // Drop stale children before the canonical evaluator sees them, then re-run
  // visibility because a dropped child can in turn hide another option.
  for (let pass = 0; pass < entries.length; pass += 1) {
    const projected = projectStorefrontOptions(tree, decoded);
    const visible = new Map(projected.options.map((option) => [option.key, option]));
    let removed = false;
    for (const { publicKey, node } of entries) {
      const key = selectionKey(node);
      if (!(key in decoded)) continue;
      const option = visible.get(publicKey);
      const value = decoded[key];
      const invalidChoice = option && (
        (['select', 'radio'].includes(option.type) && !option.choices.some((choice) => choice.value === value))
        || (option.type === 'multiselect' && (!Array.isArray(value) || !value.every((item) => option.choices.some((choice) => choice.value === item))))
      );
      if (invalidChoice) throw new PortalAccessError(400, 'Invalid product option');
      if (!option) { delete decoded[key]; removed = true; }
    }
    if (!removed) break;
  }
  for (const { node } of entries) {
    const key = selectionKey(node);
    if (!(key in decoded)) continue;
    const value = decoded[key];
    const type = String(node.input?.type || '').toLowerCase();
    if (['select', 'radio'].includes(type)) {
      if (typeof value !== 'string' || !node.choices?.some((choice) => choice.value === value)) throw new PortalAccessError(400, 'Invalid product option');
    } else if (type === 'multiselect') {
      if (!Array.isArray(value) || value.length > 30 || !value.every((item) => typeof item === 'string' && node.choices?.some((choice) => choice.value === item))) throw new PortalAccessError(400, 'Invalid product option');
    } else if (['boolean', 'checkbox'].includes(type)) {
      if (typeof value !== 'boolean') throw new PortalAccessError(400, 'Invalid product option');
    } else if (type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new PortalAccessError(400, 'Invalid product option');
    } else if (['text', 'textarea'].includes(type)) {
      if (typeof value !== 'string' || value.length > 500) throw new PortalAccessError(400, 'Invalid product option');
    } else {
      throw new PortalAccessError(400, 'Invalid product option');
    }
  }
  return decoded;
}

function card(product: Pick<StorefrontProduct, 'id' | 'name' | 'description' | 'category' | 'thumbnailUrls' | 'pricingProfileConfig' | 'pbv2ActiveTreeVersionId' | 'activeTreeStatus' | 'portalOrderable'>) {
  return { id: product.id, name: product.name, description: product.description.slice(0, 300), category: product.category, imageUrl: safeImageUrl(product.thumbnailUrls), pricingAvailable: hasStorefrontPricing(product), orderable: product.portalOrderable && hasStorefrontPricing(product) };
}

export async function loadVisibleProduct(req: Request, productId: string, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) {
  const scope = getPortalScope(req);
  if (!scope.userId) throw new PortalAccessError(403, 'Portal customer scope is required');
  const linkedOnly = scope.customer.productVisibilityMode === 'linked-only';
  const store = tx ?? db;
  const query = store.select({
    id: products.id, name: products.name, description: products.description, category: products.category,
    thumbnailUrls: products.thumbnailUrls, measurementMode: products.measurementMode,
    pricingProfileConfig: products.pricingProfileConfig, pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId,
    isActive: products.isActive, storefrontVisible: products.storefrontVisible, portalOrderable: products.portalOrderable,
    artworkPolicy: products.artworkPolicy, isTaxable: products.isTaxable, productTypeId: products.productTypeId,
    requiresProofApproval: products.requiresProofApproval,
    activeTreeStatus: pbv2TreeVersions.status, treeJson: pbv2TreeVersions.treeJson,
  }).from(products).leftJoin(pbv2TreeVersions, and(
    eq(pbv2TreeVersions.id, products.pbv2ActiveTreeVersionId),
    eq(pbv2TreeVersions.organizationId, scope.organizationId),
    eq(pbv2TreeVersions.productId, products.id),
  )).where(and(
    eq(products.id, productId), eq(products.organizationId, scope.organizationId),
    eq(products.isActive, true), eq(products.storefrontVisible, true),
    ...(linkedOnly ? [exists(store.select({ id: customerVisibleProducts.productId }).from(customerVisibleProducts).where(and(
      eq(customerVisibleProducts.customerId, scope.customerId), eq(customerVisibleProducts.productId, products.id),
    )))] : []),
  )).limit(1);
  const [row] = await (tx ? query.for('share', { of: products }) : query);
  if (!row || !mayShowStorefrontProduct(row)) return null;
  return row;
}

/** Allow portal customers to read only images assigned to products visible to them. */
export async function canPortalAccessStorefrontImage(req: Request, objectUrl: string): Promise<boolean> {
  const scope = getPortalScope(req);
  if (!scope.userId || !objectUrl.startsWith('/objects/')) return false;
  const linkedOnly = scope.customer.productVisibilityMode === 'linked-only';
  const [row] = await db.select({ id: products.id }).from(products).where(and(
    eq(products.organizationId, scope.organizationId), eq(products.isActive, true),
    eq(products.storefrontVisible, true), arrayContains(products.thumbnailUrls, [objectUrl]),
    ...(linkedOnly ? [exists(db.select({ id: customerVisibleProducts.productId }).from(customerVisibleProducts).where(and(
      eq(customerVisibleProducts.customerId, scope.customerId), eq(customerVisibleProducts.productId, products.id),
    )))] : []),
  )).limit(1);
  return Boolean(row);
}

export async function listPortalStorefrontProducts(req: Request, filters: {search?: unknown; category?: unknown; page?: unknown} = req.query) {
  const scope = getPortalScope(req);
  if (!scope.userId) throw new PortalAccessError(403, 'Portal customer scope is required');
  const search = String(filters.search || '').trim().slice(0, 80);
  const category = String(filters.category || '').trim().slice(0, 100);
  const requestedPage = Number(filters.page ?? 0);
  const page = Number.isSafeInteger(requestedPage) && requestedPage >= 0 && requestedPage <= 100000 ? requestedPage : 0;
  const pageSize = 100;
  const linkedOnly = scope.customer.productVisibilityMode === 'linked-only';
  const eligible = and(
    eq(products.organizationId, scope.organizationId), eq(products.isActive, true),
    eq(products.storefrontVisible, true),
    ...(linkedOnly ? [exists(db.select({ id: customerVisibleProducts.productId }).from(customerVisibleProducts).where(and(
      eq(customerVisibleProducts.customerId, scope.customerId), eq(customerVisibleProducts.productId, products.id),
    )))] : []),
  );
  const treeJoin = and(
    eq(pbv2TreeVersions.id, products.pbv2ActiveTreeVersionId),
    eq(pbv2TreeVersions.organizationId, scope.organizationId),
    eq(pbv2TreeVersions.productId, products.id),
  );
  const rows = await db.select({
    id: products.id, name: products.name, description: products.description, category: products.category,
    thumbnailUrls: products.thumbnailUrls, pricingProfileConfig: products.pricingProfileConfig,
    pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId, isActive: products.isActive,
    storefrontVisible: products.storefrontVisible, portalOrderable: products.portalOrderable, activeTreeStatus: pbv2TreeVersions.status,
  }).from(products).leftJoin(pbv2TreeVersions, treeJoin).where(and(
    eligible,
    ...(search ? [or(ilike(products.name, `%${search}%`), ilike(products.description, `%${search}%`), ilike(products.category, `%${search}%`))] : []),
    ...(category ? [eq(products.category, category)] : []),
  )).orderBy(products.name, products.id).limit(pageSize + 1).offset(page * pageSize);
  const categoryRows = await db.selectDistinct({ category: products.category })
    .from(products).where(eligible).orderBy(products.category);
  return {
    items: rows.slice(0, pageSize).filter(mayShowStorefrontProduct).map(card),
    categories: categoryRows.map((row) => row.category).filter((value): value is string => Boolean(value)),
    hasMore: rows.length > pageSize,
    page,
  };
}

export async function getPortalStorefrontProduct(req: Request, productId: string) {
  const product = await loadVisibleProduct(req, productId);
  if (!product) return null;
  if (!hasStorefrontPricing(product)) return {
    ...card(product), treeVersionId: null, artworkRequired: product.artworkPolicy === 'required', imageUrls: safeImageUrls(product.thumbnailUrls), measurementMode: null, dimensionsRequired: false,
    fixedDimensions: null, defaults: { quantity: 1, widthIn: null, heightIn: null, selections: {} }, options: [],
  };
  const tree = product.treeJson as OptionTreeV2;
  const fixedDimensions = getPbv2FixedDimensions(tree);
  const projected = projectStorefrontOptions(tree);
  const dimensionsRequired = product.measurementMode !== 'quantity_only' && !fixedDimensions;
  return {
    ...card(product),
    treeVersionId: product.pbv2ActiveTreeVersionId,
    artworkRequired: product.artworkPolicy === 'required',
    imageUrls: safeImageUrls(product.thumbnailUrls),
    measurementMode: product.measurementMode,
    dimensionsRequired,
    fixedDimensions: fixedDimensions ? { widthIn: fixedDimensions.widthIn, heightIn: fixedDimensions.heightIn } : null,
    defaults: { quantity: 1, widthIn: fixedDimensions?.widthIn ?? null, heightIn: fixedDimensions?.heightIn ?? null, selections: projected.effectiveSelections },
    options: projected.options,
  };
}

export async function previewPortalStorefrontPrice(req: Request, productId: string) {
  return pricePortalStorefrontConfiguration(req, productId, req.body);
}

/** Shared public-option validation and canonical pricing for preview and checkout. */
export async function pricePortalStorefrontConfiguration(req: Request, productId: string, rawConfiguration: unknown) {
  const scope = getPortalScope(req);
  const product = await loadVisibleProduct(req, productId);
  if (!product) return null;
  if (!hasStorefrontPricing(product)) throw new PortalProductPriceError(422, 'PRODUCT_PRICING_NOT_CONFIGURED', 'Product pricing is not configured.');
  // Staff PBV2 Quote/Order pricing does not currently apply these customer
  // commercial fields. Fail closed instead of displaying a misleading price.
  const customer = scope.customer;
  const unsupportedFields = unsupportedPortalPricingFields(customer);
  if (unsupportedFields.length) {
    throw new PortalProductPriceError(422, 'ACCOUNT_PRICING_UNAVAILABLE', `Pricing is unavailable for this account (${unsupportedFields.join(', ')}). Contact the shop for a Quote.`);
  }
  const body = rawConfiguration && typeof rawConfiguration === 'object' && !Array.isArray(rawConfiguration) ? rawConfiguration as Record<string, unknown> : {};
  const quantity = Number(body.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000) throw new PortalAccessError(400, 'Enter a valid quantity.');
  const tree = product.treeJson as OptionTreeV2;
  const fixedDimensions = getPbv2FixedDimensions(tree);
  const needsDimensions = product.measurementMode !== 'quantity_only' && !fixedDimensions;
  const widthIn = fixedDimensions?.widthIn ?? (needsDimensions ? Number(body.widthIn) : undefined);
  const heightIn = fixedDimensions?.heightIn ?? (needsDimensions ? Number(body.heightIn) : undefined);
  if (needsDimensions && (!Number.isFinite(widthIn) || !Number.isFinite(heightIn) || widthIn! <= 0 || heightIn! <= 0 || widthIn! > 10000 || heightIn! > 10000)) {
    throw new PortalAccessError(400, 'Enter valid dimensions.');
  }
  const selections = decodeSelections(tree, body.selections);
  const projected = projectStorefrontOptions(tree, selections);
  const missing = projected.options.filter((option) => {
    if (!option.required) return false;
    const value = projected.effectiveSelections[option.key];
    if (option.type === 'boolean' || option.type === 'checkbox') return value !== true;
    if (option.type === 'multiselect') return !Array.isArray(value) || value.length === 0;
    return value == null || value === '';
  });
  // A parent choice can reveal a required child that the initial detail DTO
  // could not include. Return the updated safe controls before pricing it.
  if (missing.length) return {
    priceAvailable: false,
    unitPriceCents: null,
    totalCents: null,
    options: projected.options,
    effectiveSelections: projected.effectiveSelections,
  };
  try {
    const priced = await priceLineItem({
      organizationId: scope.organizationId, productId: product.id, quantity,
      widthIn, heightIn, pbv2ExplicitSelections: selections,
      pbv2TreeVersionIdOverride: product.pbv2ActiveTreeVersionId ?? undefined,
    });
    if (!Number.isSafeInteger(priced.lineTotalCents) || priced.lineTotalCents < 0) throw new Error('Invalid pricing output');
    return {
      priceAvailable: true,
      unitPriceCents: Math.round(priced.lineTotalCents / quantity),
      totalCents: priced.lineTotalCents,
      options: projected.options,
      effectiveSelections: projected.effectiveSelections,
    };
  } catch (error) {
    const referenceId = randomUUID();
    logPortalPricingFailure(error, referenceId);
    const classified = classifyCanonicalPortalPricingError(error);
    throw new PortalProductPriceError(classified.statusCode, classified.code, classified.message, referenceId);
  }
}
