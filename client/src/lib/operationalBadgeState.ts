import type { QueryClient } from "@tanstack/react-query";
import type { OperationalSummaryBadgeData } from "./navBadgeCounts";

export type BadgeEvent = {
  organizationId: string; generation: string; version: number;
  kind: "snapshot" | "update" | "stale";
  counts?: Record<string, number>;
};
/** Sequence is process-local; a fresh connection's snapshot is authoritative even after a tenant cache restart. */
export class BadgeSequence {
  private generation: string | undefined;
  private version = -1;
  private snapshotSeen = false;
  beginConnection(): void { this.snapshotSeen = false; }
  accept(message: BadgeEvent): boolean {
    if (message.kind === "stale") return false;
    if (message.kind === "snapshot") {
      if (this.snapshotSeen && this.generation === message.generation && message.version < this.version) return false;
      this.snapshotSeen = true;
    } else if (this.generation !== message.generation || message.version <= this.version) {
      return false;
    }
    this.generation = message.generation;
    this.version = message.version;
    return true;
  }
}
const fields: Record<string, keyof Omit<OperationalSummaryBadgeData, "invoices">> = {
  "orders.open": "orders", "inbound.queue": "inboundOrders",
  "design.queue": "design", "proofing.queue": "proofing",
  "prepress.queue": "prepress", "production.overview": "overview",
  "production.flatbed": "flatbed", "production.roll": "roll",
  "fulfillment.queue": "fulfillment",
};

export function applyOperationalBadgeEvent(client: QueryClient, orgId: string, message: BadgeEvent): void {
  if (message.organizationId !== orgId || !message.counts || message.kind === "stale") return;
  client.setQueryData<OperationalSummaryBadgeData>(["operational-sidebar-badges", orgId], old => {
    const data: OperationalSummaryBadgeData = message.kind === "snapshot" || !old
      ? { orders: 0, inboundOrders: 0, design: 0, proofing: 0, prepress: 0,
          overview: 0, flatbed: 0, roll: 0, fulfillment: 0,
          invoices: { readyToFinalizeNeverSent: 0, pendingSend: 0, unpaid: 0 } }
      : { ...old, invoices: { ...old.invoices } };
    for (const [key, value] of Object.entries(message.counts!)) {
      if (!Number.isFinite(value) || value < 0) continue;
      if (fields[key]) data[fields[key]] = value;
      if (key === "invoices.ready") data.invoices.readyToFinalizeNeverSent = value;
      if (key === "invoices.pendingSend") data.invoices.pendingSend = value;
      if (key === "invoices.unpaid") data.invoices.unpaid = value;
    }
    return data;
  });
  const open = message.counts["orders.open"];
  if (typeof open === "number") client.setQueryData(["/api/orders/open-count", orgId], { count: open });
  const approval = message.counts["quotes.approvals"];
  if (typeof approval === "number") client.setQueryData(["operational-sidebar-approvals", orgId], { count: approval });
}
