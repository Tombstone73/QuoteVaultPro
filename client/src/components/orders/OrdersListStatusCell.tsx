import { ShipmentTracking } from "./ShipmentTracking";
import type { OrderShipmentTrackingSummary } from "@shared/shipmentTracking";
import type { OrderCreditHold } from "@shared/orderCreditHold";
import { OrderStatusPillSelector } from "@/components/OrderStatusPillSelector";
import { OrderStatusBadge } from '@/components/order-status-badge';
import type { OrderState } from "@/hooks/useOrderState";

export type OrdersListStatusRow = {
  id: string;
  shipmentTracking?: OrderShipmentTrackingSummary | null;
  creditHold?: OrderCreditHold;
  proofActionRequired?: boolean;
  lineItemsCount?: number;
  productionSummary?: { inProductionCount?: number; pendingHandoffCount?: number; stationKeys?: string[] };
  state?: string | null;
  status?: string | null;
  statusPillId?: string | null;
  statusPillValue?: string | null;
};

export function getOrdersListStatusSelectorProps(row: OrdersListStatusRow) {
  return {
    orderId: row.id,
    currentState: row.state as OrderState,
    currentPillId: row.statusPillId ?? null,
    currentPillValue: row.statusPillValue ?? null,
  };
}

export function OrdersListStatusCell({ row, compactCompletionWarning, inlineTracking = false }: {
  row: OrdersListStatusRow;
  compactCompletionWarning?: boolean;
  inlineTracking?: boolean;
}) {
  const terminal = row.state === "closed" || row.status === "operationally_complete";
  const showFulfillmentStatus = !inlineTracking || terminal ||
    row.shipmentTracking?.statusLabel?.toLowerCase() !== row.statusPillValue?.trim().toLowerCase();

  return (
    <div className="min-w-0 space-y-1" onClick={(event) => event.stopPropagation()}>
      <div className={inlineTracking ? "grid min-w-0 grid-cols-1 gap-1" : "flex flex-wrap items-center gap-2"}>
      {terminal ? <OrderStatusBadge status={row.status ?? ""} state={row.state} className={inlineTracking ? "justify-self-start" : undefined} /> : <>
      <OrderStatusPillSelector
        {...getOrdersListStatusSelectorProps(row)}
        compactCompletionWarning={compactCompletionWarning}
        className={inlineTracking ? "h-7 w-full min-w-0 gap-1 px-2 text-xs [&>span]:min-w-0 [&>svg]:shrink-0" : "h-7 w-[160px] text-xs"}
      />
      {row.creditHold?.held && <span data-testid="awaiting-payment-badge" className="justify-self-start rounded-full border border-amber-500/20 bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700">Awaiting Payment</span>}
      </>}
      </div>
      {row.shipmentTracking && <ShipmentTracking summary={row.shipmentTracking} compact inline={inlineTracking ? "orders-list" : false}
        showFulfillmentStatus={showFulfillmentStatus} />}
    </div>
  );
}
