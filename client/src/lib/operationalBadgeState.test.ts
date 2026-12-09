import { QueryClient } from "@tanstack/react-query";
import { applyOperationalBadgeEvent, BadgeSequence } from "./operationalBadgeState";

describe("operational badge cache projection", () => {
  test("snapshot and targeted updates share the Orders Open count without refetching", () => {
    const client = new QueryClient();
    const fetch = jest.fn();
    client.setQueryDefaults(["/api/orders/open-count", "org-a"], { queryFn: fetch });
    applyOperationalBadgeEvent(client, "org-a", {
      organizationId: "org-a", generation: "g1", version: 1, kind: "snapshot",
      counts: { "orders.open": 2, "invoices.ready": 4, "quotes.approvals": 1 },
    });
    expect(client.getQueryData(["/api/orders/open-count", "org-a"])).toEqual({ count: 2 });
    expect(client.getQueryData(["operational-sidebar-approvals", "org-a"])).toEqual({ count: 1 });
    applyOperationalBadgeEvent(client, "org-a", {
      organizationId: "org-a", generation: "g1", version: 2, kind: "update",
      counts: { "fulfillment.queue": 3 },
    });
    expect(client.getQueryData(["operational-sidebar-badges", "org-a"])).toMatchObject({
      orders: 2, fulfillment: 3, invoices: { readyToFinalizeNeverSent: 4 },
    });
    expect(fetch).not.toHaveBeenCalled();
    client.clear();
  });

  test("tenant mismatch and stale notices cannot overwrite counts", () => {
    const client = new QueryClient();
    applyOperationalBadgeEvent(client, "org-a", {
      organizationId: "org-b", generation: "g1", version: 1,
      kind: "snapshot", counts: { "orders.open": 99 },
    });
    applyOperationalBadgeEvent(client, "org-a", {
      organizationId: "org-a", generation: "g1", version: 2,
      kind: "stale", counts: { "orders.open": 99 },
    });
    expect(client.getQueryData(["/api/orders/open-count", "org-a"])).toBeUndefined();
    client.clear();
  });

  test("sequence rejects late updates and recovers from process or tenant restart", () => {
    const sequence = new BadgeSequence();
    const message = (generation: string, version: number, kind: "snapshot" | "update") =>
      ({ organizationId: "org-a", generation, version, kind, counts: { "orders.open": version } });
    sequence.beginConnection();
    expect(sequence.accept(message("g1", 5, "snapshot"))).toBe(true);
    expect(sequence.accept(message("g1", 4, "update"))).toBe(false);
    expect(sequence.accept(message("g1", 6, "update"))).toBe(true);
    expect(sequence.accept(message("g1", 5, "snapshot"))).toBe(false);
    sequence.beginConnection();
    expect(sequence.accept(message("g1", 1, "snapshot"))).toBe(true);
    expect(sequence.accept(message("g2", 2, "update"))).toBe(false);
    expect(sequence.accept(message("g2", 1, "snapshot"))).toBe(true);
  });
});
