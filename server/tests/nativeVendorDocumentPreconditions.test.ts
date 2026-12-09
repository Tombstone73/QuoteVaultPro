import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { materials, purchaseOrders, purchaseOrderVendorDocuments, users, userOrganizations, vendors } from '@shared/schema';
import type { VendorDocumentInput } from '../services/purchasing/vendorDocumentService';

// Exercise the native guard decisions without a connection. Real row locking,
// concurrency and rollback are covered by the separate PostgreSQL suite.
const tables = new Map<object, object[]>();
const locks: [object, string][] = [];
let stored: Record<string, unknown> | undefined;
const tx = {
  select: () => ({from(table: object) {
    const read = () => tables.get(table) ?? [];
    return {innerJoin() { return this; }, where() { return this; }, orderBy() { return this; }, limit() { return read(); },
      for(mode: string) { locks.push([table, mode]); return read(); }, then(resolve: (value: object[])=>void) { resolve(read()); }};
  }}), execute: jest.fn(), insert: () => ({values(row: Record<string, unknown>) { stored = row; return {returning: () => [{documentId:'doc'}]}; }}),
};
const create = jest.fn(async () => ({id:'new-po', poNumber:'PO-1'}));
jest.unstable_mockModule('../db', () => ({db: {transaction: (run:(t: typeof tx)=>unknown) => run(tx)}}));
jest.unstable_mockModule('../storage/accounting.repo', () => ({AccountingRepository: class { createPurchaseOrderInTransaction = create; recordPurchaseOrderActivity = jest.fn(); }}));
jest.unstable_mockModule('../services/customerPortalAccessService', () => ({isPortalCustomerIdentity: (user: typeof users.$inferSelect) => user.accountType === 'PORTAL_CUSTOMER'}));
let applyVendorDocument: typeof import('../services/purchasing/vendorDocumentService').applyVendorDocument;
beforeAll(async () => { ({applyVendorDocument} = await import('../services/purchasing/vendorDocumentService')); });
const bytes = Buffer.from('Native estimate original');
const terms = {id:'material', conversion:'12.000000', minimum:'2.000000', purchaseUnit:'box', inventoryUnit:'ea'};
const input: VendorDocumentInput = {organizationId:'org',userId:'buyer',vendorId:'vendor', invoiceRef:null,documentType:'estimate',
  target:{kind:'draft',data:{vendorId:'vendor',issueDate:new Date(),lineItems:[{materialId:'material',description:'Test',quantityOrdered:'2',unitCost:'10'}]}},
  original:{attachmentId:'upload',bytes,sha256:createHash('sha256').update(bytes).digest('hex'),fileName:'estimate.txt',mimeType:'text/plain'}, reviewedMaterials:[terms]};

beforeEach(() => {
  tables.clear(); locks.length = 0; stored = undefined; create.mockClear();
  tables.set(userOrganizations,[{orgRole:'owner'}]); tables.set(vendors,[{active:true}]); tables.set(materials,[{...terms, active:true}]);
});
describe('native vendor document transaction guards', () => {
  test('no-ref estimate retains null identity, checks callback on locked transaction, and never invents an invoice key', async () => {
    await expect(applyVendorDocument(input, async current => {
      expect(current).toBe(tx); expect(locks).toEqual([[userOrganizations,'share'],[vendors,'update'],[materials,'update']]);
      expect(stored).toBeUndefined(); expect(create).not.toHaveBeenCalled();
    })).resolves.toMatchObject({outcome:'created'});
    expect(stored).toMatchObject({invoiceRef:null,invoiceKey:null,originalBytes:bytes});
  });
  test('only estimates may omit reference', async () => {
    await expect(applyVendorDocument({...input,documentType:'final'})).rejects.toThrow(/requires a vendor reference/);
    expect(create).not.toHaveBeenCalled();
  });
  test.each([{minimum:'1.000000'}, {conversion:'1.000000'}, {purchaseUnit:'each'}, {inventoryUnit:'each'}, {inventoryUnit:'square_foot'}, {active:false}])('rejects changed reviewed material: %o', async delta => {
    tables.set(materials,[{...terms, active:true, ...delta}]);
    await expect(applyVendorDocument(input)).rejects.toMatchObject({code:'VENDOR_DOCUMENT_CONFLICT'});
    expect(create).not.toHaveBeenCalled(); expect(stored).toBeUndefined();
  });
  test('rejects incomplete terms or callback failure before domain writes', async () => {
    await expect(applyVendorDocument({...input,reviewedMaterials:[]}, async()=>{})).rejects.toThrow(/Missing reviewed material/);
    await expect(applyVendorDocument(input, async()=>{throw new Error('review superseded');})).rejects.toThrow('review superseded');
    expect(create).not.toHaveBeenCalled(); expect(stored).toBeUndefined();
  });
  test('requires a current owner/admin and an active vendor', async () => {
    tables.set(userOrganizations,[{orgRole:'employee'}]);
    await expect(applyVendorDocument(input)).rejects.toMatchObject({statusCode:403});
    tables.set(userOrganizations,[{orgRole:'admin'}]); tables.set(vendors,[{active:false}]);
    await expect(applyVendorDocument(input)).rejects.toThrow(/inactive/);
    expect(create).not.toHaveBeenCalled();
  });
  test('existing candidate blocks guessed draft, explicit separate draft is allowed', async () => {
    tables.set(purchaseOrders,[{id:'candidate'}]);
    await expect(applyVendorDocument(input)).rejects.toThrow(/existing vendor PO/);
    expect(create).not.toHaveBeenCalled();
    await expect(applyVendorDocument({...input,separateDraftConfirmed:true})).resolves.toMatchObject({outcome:'created'});
  });
  test('no-ref replay is a duplicate by hash; another vendor conflicts', async () => {
    const saved = {documentId:'old-doc',purchaseOrderId:'saved',poNumber:'PO-2',vendorId:input.vendorId,invoiceKey:null,sha256:input.original.sha256};
    tables.set(purchaseOrderVendorDocuments,[saved]);
    await expect(applyVendorDocument(input)).resolves.toMatchObject({outcome:'duplicate',documentId:'old-doc'});
    tables.set(purchaseOrderVendorDocuments,[{...saved,vendorId:'different'}]);
    await expect(applyVendorDocument(input)).rejects.toMatchObject({code:'VENDOR_DOCUMENT_CONFLICT'});
    expect(create).not.toHaveBeenCalled(); expect(stored).toBeUndefined();
  });
});
