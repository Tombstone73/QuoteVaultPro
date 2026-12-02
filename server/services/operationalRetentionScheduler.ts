import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db';
import { organizations, pickupTickets, shipmentItems, shipments } from '../../shared/schema';
import { getPickupRetentionDaysFromSettings } from './fulfillment/repository';

/** Next future clock boundary; canonical fulfillment predicate still decides the count. */
export async function nextFulfillmentRetentionBoundary(organizationId: string, now = new Date()): Promise<number | null> {
  const [org] = await db.select({ settings: organizations.settings }).from(organizations)
    .where(eq(organizations.id, organizationId)).limit(1);
  if (!org) return null;
  const days = getPickupRetentionDaysFromSettings(org.settings);
  if (days <= 0) return null;
  const duration = days * 86_400_000;
  const cutoff = new Date(now.getTime() - duration);
  const latestShippedByOrder = db.select({
    orderId: shipmentItems.orderId,
    at: sql<Date>`max(${shipments.shippedAt})`.as('at'),
  }).from(shipmentItems).innerJoin(shipments, eq(shipmentItems.shipmentId, shipments.id))
    .where(and(eq(shipments.organizationId, organizationId), eq(shipments.status, 'SHIPPED')))
    .groupBy(shipmentItems.orderId).as('latest_shipped_by_order');
  const [pickup, shipped] = await Promise.all([
    db.select({ at: sql<Date | null>`min(${pickupTickets.pickedUpAt})` }).from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, organizationId), eq(pickupTickets.status, 'PICKED_UP'),
        gt(pickupTickets.pickedUpAt, cutoff))),
    db.select({ at: sql<Date | null>`min(${latestShippedByOrder.at})` }).from(latestShippedByOrder)
      .where(gt(latestShippedByOrder.at, cutoff)),
  ]);
  const candidates = [pickup[0]?.at, shipped[0]?.at].filter(Boolean)
    .map(value => new Date(value as Date).getTime() + duration)
    .filter(value => Number.isFinite(value) && value > now.getTime());
  return candidates.length ? Math.min(...candidates) : null;
}

export class OperationalRetentionScheduler {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private revisions = new Map<string, number>();
  constructor(
    private readonly next = nextFulfillmentRetentionBoundary,
    private readonly onBoundary: (organizationId: string) => void,
  ) {}
  async refresh(organizationId: string): Promise<void> {
    if (!this.revisions.has(organizationId)) return;
    const revision = (this.revisions.get(organizationId) ?? 0) + 1;
    this.revisions.set(organizationId, revision);
    const prior = this.timers.get(organizationId);
    if (prior) clearTimeout(prior);
    this.timers.delete(organizationId);
    try {
      const boundary = await this.next(organizationId);
      if (this.revisions.get(organizationId) !== revision || boundary === null) return;
      const delay = Math.min(2_147_000_000, Math.max(1, boundary - Date.now() + 1));
      this.timers.set(organizationId, setTimeout(() => {
        this.timers.delete(organizationId);
        if (!this.revisions.has(organizationId)) return;
        if (Date.now() >= boundary) this.onBoundary(organizationId);
        void this.refresh(organizationId);
      }, delay));
    } catch (error) {
      console.error('[OperationalRetention] Scheduling failed', { organizationId, error });
      if (this.revisions.get(organizationId) === revision) {
        this.timers.set(organizationId, setTimeout(() => {
          this.timers.delete(organizationId);
          void this.refresh(organizationId);
        }, 30_000));
      }
    }
  }
  start(organizationId: string): void {
    if (this.revisions.has(organizationId)) return;
    this.revisions.set(organizationId, 0);
    void this.refresh(organizationId);
  }
  stop(organizationId: string): void {
    this.revisions.delete(organizationId);
    const timer = this.timers.get(organizationId);
    if (timer) clearTimeout(timer);
    this.timers.delete(organizationId);
  }
  dispose(): void { for (const id of this.revisions.keys()) this.stop(id); }
}
