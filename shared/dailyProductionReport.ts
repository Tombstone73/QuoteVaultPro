export type DailyProductionDueState = "overdue" | "today" | "tomorrow" | "future" | "none";

export type DailyProductionDestination = "roll" | "flatbed" | "mixed" | "unclassified" | "none";

export type DailyProductionFulfillment = "Ship" | "Pickup" | "Delivery" | "Unknown";

export type DailyProductionReportView = "overview" | "roll" | "flatbed" | "fulfillment";

export type DailyProductionReportRow = {
  orderId: string;
  customerId: string | null;
  orderNumber: string;
  customerName: string;
  jobLabel: string | null;
  poNumber: string | null;
  dueDate: string | null;
  dueState: DailyProductionDueState;
  quantity: number;
  destination: DailyProductionDestination;
  fulfillment: DailyProductionFulfillment;
  orderStatus: { label: string; color: string };
  // Native status-selector state. Older report responses remain display-only.
  orderState?: string | null;
  status?: string | null;
  statusPillId?: string | null;
  statusPillValue?: string | null;
};

export type DailyProductionReport = {
  organizationName: string;
  asOf: string;
  timezone: string;
  summary: {
    open: number;
    dueToday: number;
    dueTomorrow: number;
    overdue: number;
    noDueDate: number;
  };
  overview: DailyProductionReportRow[];
  roll: DailyProductionReportRow[];
  flatbed: DailyProductionReportRow[];
  fulfillment: DailyProductionReportRow[];
  diagnostics: {
    unclassifiedProductionLines: number;
    mixedOrders: number;
    nonstandardFulfillmentOrders: number;
    activeOrdersOutsideReportStatus: number;
    completedOrdersWithOutstandingProduction: number;
    completedOrderConflictIds: string[];
  };
};
