import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";

const externalRead = jest.fn(() => { throw new Error("Resolver escaped its native transaction"); });
jest.unstable_mockModule("../db", () => ({ db: { select: externalRead, execute: externalRead } }));
let resolver: typeof import("../services/productionRoutingResolver");
beforeAll(async () => { resolver = await import("../services/productionRoutingResolver"); });
beforeEach(() => { jest.clearAllMocks(); });

function runner(rows: any[][], step: any = { active: true }) {
  const select = jest.fn(() => {
    const query: any = { from: () => query, where: () => query, limit: async () => rows.shift() ?? [] };
    return query;
  });
  const execute = jest.fn<any>(async () => ({ rows: step ? [step] : [] }));
  return { select, execute } as any;
}

describe("reviewed initial routing uses native transaction configuration", () => {
  test("org/product routing and managed step validation all use the supplied executor", async () => {
    const executor = runner([[{ prepressDefaultEnabled: false }], [{ defaultStationKey: "cnc", defaultStepKey: "cut", name: "Roll label", requiresPrepressOverride: false }]]);
    await expect(resolver.resolveInitialProductionRoute({ executor, organizationId: "org", productTypeId: "type" }))
      .resolves.toEqual({ stationKey: "cnc", stepKey: "cut", reason: "product_type_default_station" });
    expect(executor.select).toHaveBeenCalledTimes(2);
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(externalRead).not.toHaveBeenCalled();
  });

  test.each(["roll printing", "cnc", "lamination", "design"])("explicit configured route wins over product name %s", async name => {
    const executor = runner([[{ prepressDefaultEnabled: false }], [{ defaultStationKey: "flatbed", defaultStepKey: "queued", name, requiresPrepressOverride: false }]]);
    await expect(resolver.resolveInitialProductionRoute({ executor, organizationId: "org", productTypeId: "type" }))
      .resolves.toEqual({ stationKey: "flatbed", stepKey: "queued", reason: "product_type_default_station" });
    expect(externalRead).not.toHaveBeenCalled();
  });

  test("a configured inactive managed step uses the existing queued fallback, not a fabricated success", async () => {
    const executor = runner([[{ prepressDefaultEnabled: false }], [{ defaultStationKey: "roll", defaultStepKey: "retired", requiresPrepressOverride: false }]], { active: false });
    expect((await resolver.resolveInitialProductionRoute({ executor, organizationId: "org", productTypeId: "type" })).stepKey).toBe("queued");
    expect(externalRead).not.toHaveBeenCalled();
  });
});
