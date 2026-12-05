import { beforeAll, expect, jest, test } from "@jest/globals";
import { getTableName } from "drizzle-orm";

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule("../emailService", () => ({ emailService: { sendEmail: jest.fn() } }));
const syncBullet = jest.fn(async () => ({ changed: false }));
jest.unstable_mockModule('../services/productionBulletReconciliationService', () => ({ synchronizeCompletedProductionBulletInTransaction: syncBullet }));
jest.unstable_mockModule("../services/billingInvoiceAutomation", () => ({
  BillingInvoiceAutomationService: class { constructor() { throw new Error('Historical recovery must not create terminal billing automation'); } },
  billingInvoiceAutomationService: {
    ensureOrderBackedInvoiceForOrderTrigger: jest.fn(),
  },
}));

let FulfillmentService: typeof import("../services/fulfillment/service").FulfillmentService;

beforeAll(async () => {
  ({ FulfillmentService } = await import("../services/fulfillment/service"));
});

function selectChain(rows: any[]) {
  return {
    from: () => ({
      where: () => ({
        limit: async () => rows,
      }),
    }),
  };
}

function selectRowsChain(rows: any[]) {
  const filtered = { orderBy: async () => rows, limit: async () => rows, then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject) };
  return {
    from: () => ({
      innerJoin: () => ({ where: () => filtered }),
      where: async () => rows,
    }),
  };
}

test("historical reconciliation completes fulfilled-only backlog without billing automation", async () => {
  const events: any[] = [];
  const audits: any[] = [];
  const orderUpdates: any[] = [];
  const lockedSelectChain = (rows: any[]) => {
    const query: any = { from: () => query, innerJoin: () => query, where: () => query, orderBy: () => query, for: () => query,
      limit: async () => rows, then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject) };
    return query;
  };
  const fakeTx = {
    execute: async () => ({ rows: [] }),
    select: () => lockedSelectChain([{
      state: "production_complete",
      status: "in_production",
      canceledAt: null,
      fulfillmentStatus: "pending",
      routingTarget: "fulfillment",
    }]),
    update: () => ({
      set: (values: any) => {
        orderUpdates.push(values);
        return { where: async () => undefined };
      },
    }),
    insert: () => ({
      values: async (values: any) => {
        if (values.eventType) events.push(values);
        if (values.actionType) audits.push(values);
      },
    }),
  };
  const fakeDb = {
    select: jest.fn()
      .mockImplementationOnce(() => selectChain([{
        id: "order-1",
        state: "production_complete",
        status: "in_production",
        canceledAt: null,
        fulfillmentStatus: "pending",
        routingTarget: "fulfillment",
      }]))
      // The actor resolver safely produces a nullable audit actor when the
      // session identity has no corresponding persisted user record.
      .mockImplementationOnce(() => selectChain([])),
    transaction: async (callback: any) => callback(fakeTx),
  };
  const dashboardRepo = {
    listLineEligibility: jest.fn(async () => [{
      id: "line-1",
      orderId: "order-1",
      projection: {
        requiresFulfillment: true,
        orderedQuantity: 2,
        productionCompleteQuantity: 2,
        fulfilledQuantity: 0,
        remainingQuantity: 2,
      },
    }]),
    reconcileAdministrativeFulfillment: jest.fn(async () => ({
      ok: true,
      allocations: [{ lineItemId: "line-1", quantity: 2 }],
      remainingQuantity: 0,
      physicallyFulfilledQuantity: 0,
      administrativelyReconciledQuantity: 2,
    })),
  };
  const billingAutomationService = {
    ensureOrderBackedInvoiceForOrderTrigger: jest.fn(async () => {
      throw new Error("historical reconciliation must not invoke billing");
    }),
  };
  const service = new FulfillmentService({
    dbInstance: fakeDb as any,
    dashboardRepo: dashboardRepo as any,
    shipmentRepo: {} as any,
    pickupRepo: {} as any,
    billingAutomationService: billingAutomationService as any,
    autoCloseReconciler: jest.fn(async () => null),
  });

  await expect(service.reconcileHistoricalFulfillment("org-1", {
    orderId: "order-1",
    actorUserId: "session-user-1",
    actorUserName: "Operator",
    reason: "historical_backlog_cleanup",
  })).resolves.toMatchObject({ alreadyCompleted: false, remainingFulfillmentQuantity: 0, previousRemainingFulfillmentQuantity: 2 });

  expect(dashboardRepo.reconcileAdministrativeFulfillment).toHaveBeenCalledWith("org-1", expect.objectContaining({
    orderId: "order-1", reason: "historical_backlog_cleanup",
  }), expect.anything());
  expect(orderUpdates).toEqual([expect.objectContaining({ fulfillmentStatus: "delivered", routingTarget: null })]);
  expect(events).toEqual([expect.objectContaining({
    eventType: "FULFILLMENT_HISTORICAL_RECONCILED",
    payloadJson: expect.objectContaining({ remainingFulfillmentQuantity: 2, billingAutomationSuppressed: true }),
  })]);
  expect(audits).toEqual([expect.objectContaining({ actionType: "ORDER_HISTORICAL_FULFILLMENT_RECONCILED" })]);
  expect(billingAutomationService.ensureOrderBackedInvoiceForOrderTrigger).not.toHaveBeenCalled();
  expect(syncBullet).toHaveBeenCalledWith(fakeTx, expect.objectContaining({ orderId: 'order-1', source: 'close_job_override' }));
});

test("historical reconciliation preview identifies a physical order that needs production bootstrap", async () => {
  const fakeDb = {
    select: jest.fn()
      .mockImplementationOnce(() => selectChain([{
        id: "order-1",
        state: "open",
        status: "new",
        canceledAt: null,
        fulfillmentStatus: "pending",
      }]))
      .mockImplementationOnce(() => selectRowsChain([{
        id: "line-1", lineItemRole: "standalone", productionBypassed: false,
        requiresProductionJob: true, workflowIntent: "standard_production",
        workflowState: "new", lifecycleStatus: "new",
      }]))
      .mockImplementationOnce(() => selectRowsChain([]))
      .mockImplementationOnce(() => selectRowsChain([])), // no active repack draft
  };
  const service = new FulfillmentService({
    dbInstance: fakeDb as any,
    dashboardRepo: {
      listLineEligibility: jest.fn(async () => [{
        id: "line-1",
        orderId: "order-1",
        projection: {
          requiresFulfillment: true,
          orderedQuantity: 5,
          productionRequired: true,
          productionCompleteQuantity: 0,
          fulfilledQuantity: 0,
          remainingQuantity: 5,
        },
      }]),
    } as any,
    shipmentRepo: {} as any,
    pickupRepo: {} as any,
  });

  await expect(service.getHistoricalFulfillmentReconciliationPreview("org-1", "order-1")).resolves.toMatchObject({
    productionStarted: false,
    activeProductionJobCount: 0,
    requiresProductionBootstrap: true,
    remainingProductionQuantity: 5,
    remainingFulfillmentQuantity: 5,
  });
});

test("historical reconciliation preview requires bootstrap for an unowned line even when another line has active production", async () => {
  const fakeDb = {
    select: jest.fn()
      .mockImplementationOnce(() => selectChain([{
        id: "order-1", state: "open", status: "in_production", canceledAt: null, fulfillmentStatus: "pending",
      }]))
      .mockImplementationOnce(() => selectRowsChain([
        { id: "line-active", lineItemRole: "standalone", productionBypassed: false, requiresProductionJob: true, workflowIntent: "standard_production", workflowState: "in_production", lifecycleStatus: "in_progress" },
        { id: "line-missing", lineItemRole: "standalone", productionBypassed: false, requiresProductionJob: true, workflowIntent: "standard_production", workflowState: "new", lifecycleStatus: "new" },
      ]))
      .mockImplementationOnce(() => selectRowsChain([
        { lineItemId: "line-active", stationKey: "flatbed", status: "in_progress" },
       ]))
      .mockImplementationOnce(() => selectRowsChain([])), // no active repack draft
  };
  const service = new FulfillmentService({
    dbInstance: fakeDb as any,
    dashboardRepo: {
      listLineEligibility: jest.fn(async () => [
        { id: "line-active", orderId: "order-1", projection: { requiresFulfillment: true, productionRequired: true, orderedQuantity: 1, productionCompleteQuantity: 0, fulfilledQuantity: 0, remainingQuantity: 1 } },
        { id: "line-missing", orderId: "order-1", projection: { requiresFulfillment: true, productionRequired: true, orderedQuantity: 1, productionCompleteQuantity: 0, fulfilledQuantity: 0, remainingQuantity: 1 } },
      ]),
    } as any,
    shipmentRepo: {} as any,
    pickupRepo: {} as any,
  });

  await expect(service.getHistoricalFulfillmentReconciliationPreview("org-1", "order-1")).resolves.toMatchObject({
    productionStarted: true,
    activeProductionJobCount: 1,
    requiresProductionBootstrap: true,
    productionBootstrapLineCount: 1,
    remainingProductionQuantity: 2,
  });
});

test("preview detects Order 20577's bypassed line with an active Roll owner and blocks close", async () => {
  const tableRows: Record<string, any[]> = {
    orders: [{ id: "order-1", state: "open", status: "in_production", canceledAt: null, fulfillmentStatus: "pending" }],
    order_line_items: [{ id: "line-1", description: "Posters", lineItemRole: "standalone", productionBypassed: true, requiresProductionJob: true, workflowIntent: "standard_production", workflowState: "no_production_required", lifecycleStatus: "in_production" }],
    production_jobs: [{ id: "job-1", lineItemId: "line-1", stationKey: "roll", status: "in_progress" }],
    production_run_members: [],
    production_events: [{ productionJobId: "job-1", type: "timer_started" }],
  };
  const fakeDb = { select: () => {
    let table = "";
    const query: any = {
      from: (source: any) => { table = getTableName(source); return query; },
      innerJoin: () => query, where: () => query, orderBy: () => query,
      limit: async () => (tableRows[table] ?? []).slice(0, 1),
      then: (resolve: any, reject: any) => Promise.resolve(tableRows[table] ?? []).then(resolve, reject),
    };
    return query;
  } };
  const service = new FulfillmentService({
    dbInstance: fakeDb as any,
    dashboardRepo: { listLineEligibility: jest.fn(async () => [{
      id: "line-1", orderId: "order-1", projection: {
        requiresFulfillment: true, orderedQuantity: 1, productionCompleteQuantity: 1,
        fulfilledQuantity: 0, remainingQuantity: 1,
      },
    }]) } as any,
    shipmentRepo: {} as any, pickupRepo: {} as any,
  });
  await expect(service.getHistoricalFulfillmentReconciliationPreview("org-1", "order-1")).resolves.toMatchObject({
    remainingProductionQuantity: 0, remainingFulfillmentQuantity: 1,
    activeProductionJobCount: 1, canCloseJobOverride: false,
    productionConflicts: [{ lineItemId: "line-1", jobId: "job-1", stationKey: "roll", runningTimer: true }],
  });
});
