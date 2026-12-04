import { beforeAll, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../db", () => ({ db: {} }));
let AccountingRepository: typeof import("../storage/accounting.repo").AccountingRepository;
beforeAll(async () => ({ AccountingRepository } = await import("../storage/accounting.repo")));

describe("native Purchase Order list pagination", () => {
  it("applies bounded page size and offset in the existing tenant query", async () => {
    const limit = jest.fn();
    const offset = jest.fn(async () => []);
    const query: any = { from() { return this; }, leftJoin() { return this; }, where() { return this; },
      orderBy() { return this; }, $dynamic() { return this; }, limit, offset };
    limit.mockReturnValue(query);
    const db = { select: jest.fn(() => query) };
    const repo = new AccountingRepository(db as any);
    expect(await repo.getPurchaseOrders("org_1", { vendorId: "vendor_1", page: 3, pageSize: 21 })).toEqual([]);
    expect(limit).toHaveBeenCalledWith(21);
    expect(offset).toHaveBeenCalledWith(42);
  });
});
