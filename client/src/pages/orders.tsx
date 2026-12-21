import { ConfiguredColumnHead, configuredTableClassName, useColumnAutoWidths } from "@/components/titan/ConfiguredTableColumns";
import { ResizableTableCell } from "@/components/titan/ResizableTableCell";
import { useState, useMemo, useEffect, useRef, Fragment } from "react";
import { OrderPaymentBadge } from '@/components/orders/OrderPaymentBadge';
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { PrintTicketButton } from "@/components/production/PrintTicketButton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Plus, Search, Calendar, DollarSign, Package, Check, X, Eye, ChevronDown, Copy, Edit, Printer, Loader2, Download, RotateCcw, Ban } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import { useOrders, useOrderListPreviews, type OrderRow, type OrdersFilterParams, type OrdersListResponse, openOrderCountQueryKey, orderDetailQueryKey, orderTimelineQueryKey } from "@/hooks/useOrders";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/queryClient";
import { OrderPriorityBadge } from "@/components/order-status-badge";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { Page, ContentLayout, DataCard, ColumnConfig, useColumnSettings, isColumnVisible, getColumnOrder, getColumnDisplayName, type ColumnDefinition, type ColumnState } from "@/components/titan";
import { ROUTES } from "@/config/routes";
import { buildReferrer } from "@/lib/nav/smartBack";
import { buildListDetailPath } from "@/lib/listDetailNavigationContext";
import { useSmartBack } from "@/hooks/useSmartBack";
import { getDisplayOrderNumber } from "@/lib/orderUtils";
import { cn } from "@/lib/utils";
// TitanOS State Architecture
import { Badge } from "@/components/ui/badge";
import type { OrderState } from "@/hooks/useOrderState";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOrderStatusPills } from "@/hooks/useOrderStatusPills";
import { formatOrderDate } from "@/lib/orderDate";
import { AttachmentViewerDialog, type AttachmentData } from "@/components/AttachmentViewerDialog";
import { toAttachmentViewerAttachments } from "@/lib/attachmentViewer";
import { normalizeOrderFileRows } from "@/lib/attachments/orderFileRows";
import { resolveOrdersArtworkViewerIndex, type OrdersArtworkViewerTarget } from "@/lib/ordersArtworkViewer";
import BackNavControls from "@/components/BackNavControls";
import { buildProofingLineItemPath } from "@/lib/proofingNavigation";
import { getOrderProofBadgeClass } from "@/lib/orderProofUi";
import { canOpenProofingFromOrderStatus, type OrderProofStatus } from "@shared/orderProofStatus";
import { OrdersListStatusCell } from "@/components/orders/OrdersListStatusCell";
import { OrdersArtworkPreviewCell } from "@/components/orders/OrdersArtworkPreviewCell";
import { isOrdersRowNavigationExcluded } from "@/lib/ordersRowNavigation";
import {
  activeOrderStatusPills,
  hideCompleteOrderStatusPill,
  orderStatusPillFilterLabel,
  orderStatusPillIdsForQuery,
  selectedOrderStatusPillIds,
  toggleOrderStatusPillId,
} from "@/lib/orderStatusPillFilter";
import {
  DEFAULT_ORDERS_LIST_PREFERENCES,
  persistOrdersListPreferences,
  readPersistedOrdersListPreferences,
  resolveOrdersListViewPreferences,
  type OrdersListPageSize,
  type OrdersListSortKey,
} from "@/lib/ordersListPreferences";
import { resolveOrdersColumnWidths } from "@/lib/ordersTableLayout";
import { hasHorizontalOverflow, syncHorizontalScroll } from "@/lib/ordersHorizontalScroll";

type SortKey = OrdersListSortKey;
type ProductionFilterValue = "all" | "needs_handoff" | "partial" | "action_needed";
type ProofFilterValue = "all" | "needs_action";
type InvoiceFilterValue = "all" | "no_invoice" | "has_invoice";
const ORDER_PAGE_SIZES: OrdersListPageSize[] = [10, 25, 50, 100, 200];

function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debouncedValue, setDebouncedValue] = useState(value);
  useEffect(() => {
    const timeoutId = window.setTimeout(() => setDebouncedValue(value), delayMs);
    return () => window.clearTimeout(timeoutId);
  }, [delayMs, value]);
  return debouncedValue;
}

function ProductionSummaryBadge({
  summary,
  onClick,
}: {
  summary?: OrderRow["productionSummary"];
  onClick?: () => void;
}) {
  const normalized = summary ?? {
    requiredCount: 0,
    handedOffCount: 0,
    pendingHandoffCount: 0,
    inProductionCount: 0,
    completeCount: 0,
    status: "none" as const,
    printerNames: [],
    stationKeys: [],
    stationLabel: "Unassigned",
  };

  const config: Record<NonNullable<OrderRow["productionSummary"]>["status"], { label: string; className: string }> = {
    none: { label: "None", className: "bg-slate-200 text-slate-500 border-slate-300" },
    clear: { label: "Clear", className: "bg-stone-100 text-stone-700 border-stone-300" },
    needs_handoff: { label: "Needs Production", className: "bg-red-200 text-red-950 border-red-300" },
    partial: { label: "Partial", className: "bg-amber-200 text-amber-950 border-amber-300" },
    in_production: { label: "In Production", className: "bg-sky-200 text-sky-950 border-sky-300" },
    complete: { label: "Complete", className: "bg-emerald-100 text-emerald-900 border-emerald-300" },
  };

  const details = [
    `Required: ${normalized.requiredCount}`,
    `Handed Off: ${normalized.handedOffCount}`,
    `Pending: ${normalized.pendingHandoffCount}`,
    `Active: ${normalized.inProductionCount}`,
    `Complete: ${normalized.completeCount}`,
    `Station: ${normalized.stationLabel || "Unassigned"}`,
    normalized.printerNames?.length ? `Printers: ${normalized.printerNames.join(", ")}` : "Printers: Unassigned",
  ].join(" | ");

  const countSuffix = normalized.pendingHandoffCount > 0 && (normalized.status === "needs_handoff" || normalized.status === "partial")
    ? ` (${normalized.pendingHandoffCount})`
    : "";
  const isActionable = normalized.status === "needs_handoff" || normalized.status === "partial";

  if (normalized.status === "none") {
    return (
      <span className="inline-flex h-5 items-center" title={details} aria-label="No production activity">
        <span className="h-2 w-2 rounded-full border border-slate-300 bg-slate-200" />
      </span>
    );
  }

  const badgeNode = (
    <Badge
      variant="outline"
      className={cn(
        "h-5 px-1.5 text-[11px] font-semibold leading-none whitespace-nowrap shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.25)]",
        config[normalized.status].className,
        isActionable && onClick ? "cursor-pointer hover:brightness-95" : ""
      )}
      title={details}
    >
      {config[normalized.status].label}{countSuffix}
      <span className="ml-1 font-normal opacity-80">/ {normalized.stationLabel || "Unassigned"}</span>
    </Badge>
  );

  if (isActionable && onClick) {
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className="inline-flex items-center"
        title={details}
      >
        {badgeNode}
      </button>
    );
  }

  return badgeNode;
}

function ProofSummaryBadge({
  row,
}: {
  row: OrderRow;
}) {
  const status = row.proofStatus ?? "no_proof_required";
  const label = row.proofStatusLabel ?? "No Proof Needed";
  const canOpenProofing = Boolean(row.proofLineItemId) && canOpenProofingFromOrderStatus(status);

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-stop-row-nav="true">
      <Badge variant="outline" className={cn("h-5 px-1.5 text-[11px] font-semibold whitespace-nowrap", getOrderProofBadgeClass(status))}>
        {label}
      </Badge>
      {canOpenProofing ? (
        <Button asChild type="button" variant="ghost" size="sm" className="h-6 px-2 text-[11px]">
          <Link to={buildProofingLineItemPath(String(row.proofLineItemId))}>Open Proofing</Link>
        </Button>
      ) : null}
    </div>
  );
}

// Column definitions for orders table (matches Quotes pattern)
const ORDER_COLUMNS: ColumnDefinition[] = [
  { key: "orderNumber", label: "Order #", defaultVisible: true, defaultWidth: 100, minWidth: 80, maxWidth: 150, sortable: true },
  { key: "listLabel", label: "List Note", defaultVisible: true, defaultWidth: 150, minWidth: 100, maxWidth: 250, sortable: true },
  { key: "label", label: "Job Label", defaultVisible: true, defaultWidth: 150, minWidth: 100, maxWidth: 250, sortable: true },
  { key: "thumbnails", label: "Preview", defaultVisible: true, defaultWidth: 140, minWidth: 120, maxWidth: 200 },
  { key: "poNumber", label: "PO #", defaultVisible: true, defaultWidth: 120, minWidth: 80, maxWidth: 180, sortable: true },
  { key: "customer", label: "Customer", defaultVisible: true, defaultWidth: 180, minWidth: 120, maxWidth: 300, sortable: true },
  { key: "status", label: "Status", defaultVisible: true, defaultWidth: 130, minWidth: 100, maxWidth: 180, sortable: true },
  { key: "production", label: "Production", defaultVisible: true, defaultWidth: 160, minWidth: 120, maxWidth: 200 },
  { key: "proof", label: "Proof", defaultVisible: true, defaultWidth: 210, minWidth: 150, maxWidth: 280 },
  { key: "invoiceStatus", label: "Invoice", defaultVisible: true, defaultWidth: 130, minWidth: 110, maxWidth: 180, sortable: false },
  { key: "paymentStatus", label: "Payment", defaultVisible: false, defaultWidth: 110, minWidth: 90, maxWidth: 150, sortable: true },
  { key: "priority", label: "Priority", defaultVisible: true, defaultWidth: 100, minWidth: 80, maxWidth: 150, sortable: true },
  { key: "dueDate", label: "Due Date", defaultVisible: true, defaultWidth: 120, minWidth: 100, maxWidth: 180, sortable: true },
  { key: "items", label: "Items", defaultVisible: true, defaultWidth: 80, minWidth: 60, maxWidth: 120, sortable: true },
  { key: "total", label: "Total", defaultVisible: true, defaultWidth: 110, minWidth: 80, maxWidth: 150, sortable: true, align: "right" },
  { key: "created", label: "Created", defaultVisible: true, defaultWidth: 110, minWidth: 90, maxWidth: 150, sortable: true },
  { key: "actions", label: "Actions", defaultVisible: true, defaultWidth: 112, minWidth: 112, maxWidth: 140 },
];

export default function Orders() {
  const { user } = useAuth();
  const { activeOrgId, isLoading: organizationLoading } = useActiveOrganizationRole({ enabled: Boolean(user) });
  const { toast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { onSmartBack } = useSmartBack();
  
  const [search, setSearch] = useState("");
  const dueFilter = useMemo<OrdersFilterParams["due"]>(() => {
    const value = new URLSearchParams(location.search).get("due");
    return value === "today" || value === "tomorrow" || value === "overdue" ? value : undefined;
  }, [location.search]);
  const invoiceFilter = useMemo<InvoiceFilterValue>(() => {
    const value = new URLSearchParams(location.search).get("invoice");
    return value === "no_invoice" || value === "has_invoice" ? value : "all";
  }, [location.search]);
  const setInvoiceFilter = (value: InvoiceFilterValue) => {
    const params = new URLSearchParams(location.search);
    if (value === "all") params.delete("invoice");
    else params.set("invoice", value);
    navigate({ pathname: location.pathname, search: params.toString() ? `?${params.toString()}` : "" }, { replace: true });
  };
  // Dashboard links must show the exact server-authoritative due window, not
  // a user's sticky list filters from a prior visit.
  const isDashboardDueDrilldown = dueFilter !== undefined;
  const debouncedSearch = useDebouncedValue(search.trim());
  const [stateFilter, setStateFilter] = useState<OrderState | "all">("open"); // TitanOS: Default to open (WIP)
  // null means every active pill is included. An empty array intentionally
  // means no pills are included, producing a server-backed empty result.
  const [statusPillSelection, setStatusPillSelection] = useState<string[] | null>(null);
  const [priorityFilter, setPriorityFilter] = useState<string>("all");
  const [productionFilter, setProductionFilter] = useState<ProductionFilterValue>("all");
  const [proofFilter, setProofFilter] = useState<ProofFilterValue>("all");
  const canonicalOpenCountQuery = useQuery({
    queryKey: openOrderCountQueryKey(activeOrgId),
    queryFn: async () => {
      const response = await apiFetch("/api/orders/open-count", { credentials: "include" });
      if (!response.ok) return null;
      return response.json() as Promise<{ count: number }>;
    },
    staleTime: 60_000,
    enabled: Boolean(activeOrgId),
    refetchOnWindowFocus: false,
  });
  
  // Pagination + performance controls. Page size is persisted independently
  // from sorting; the current page intentionally remains session-only.
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<OrdersListPageSize>(25);
  const [includeThumbnails, setIncludeThumbnails] = useState(false);
  
  // Artwork viewer state. The Preview column never opens the generic Attachments modal.
  const [artworkViewerItems, setArtworkViewerItems] = useState<any[]>([]);
  const [loadingAttachments, setLoadingAttachments] = useState<string | null>(null);
  const [pendingStateAction, setPendingStateAction] = useState<{ order: OrderRow; action: "complete" | "close" | "reopen" | "cancel" } | null>(null);
  const [stateActionNote, setStateActionNote] = useState("");

  const [attachmentViewerOpen, setAttachmentViewerOpen] = useState(false);
  const [selectedAttachmentIndex, setSelectedAttachmentIndex] = useState(0);

  const normalizedAttachmentViewerItems = useMemo(
    () => toAttachmentViewerAttachments(artworkViewerItems),
    [artworkViewerItems]
  ) as AttachmentData[];

  // Inline editing state
  const [editingPriorityOrderId, setEditingPriorityOrderId] = useState<string | null>(null);

  // Column settings - scoped per user (matches Quotes pattern)
  const storageKey = user?.id
    ? `titan:listview:orders:user_${user.id}`
    : "orders_column_settings"; // fallback for loading state
  const [columnSettings, setColumnSettings] = useColumnSettings(ORDER_COLUMNS, storageKey);
  const tableViewportRef = useRef<HTMLDivElement>(null);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const tableElementRef = useRef<HTMLTableElement>(null);
  const persistentScrollRef = useRef<HTMLDivElement>(null);
  const [tableViewportWidth, setTableViewportWidth] = useState(0);
  const [persistentScroll, setPersistentScroll] = useState({ visible: false, width: 0, left: 0, scrollWidth: 0 });
  const autoFit = columnSettings._autoFit === true;
  const [widthPreview, setWidthPreview] = useState<{ key: string; width: number } | null>(null);
  const measuredWidths = useColumnAutoWidths(tableElementRef, ORDER_COLUMNS.filter(column => {
    const state = columnSettings[column.key] as ColumnState | undefined;
    return state?.visible && state.widthMode === "auto";
  }).map(column => column.key));
  const setWidthMode = (key: string, mode: "auto" | "manual", width?: number) => {
    setColumnSettings(current => ({
      ...current,
      [key]: { ...current[key] as ColumnState, ...(width === undefined ? {} : { width }), widthMode: mode },
    }));
  };
  const resizeColumn = (key: string, requestedWidth: number, save: boolean) => {
    const width = Math.max(1, Math.round(requestedWidth));
    setWidthPreview(save ? null : { key, width });
    if (save) setWidthMode(key, "manual", width);
  };

  useEffect(() => {
    const viewport = tableViewportRef.current;
    if (!viewport) return;
    const measure = () => setTableViewportWidth(Math.floor(viewport.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // Sorting state
  const [sortKey, setSortKey] = useState<SortKey>("date");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [stickySorting, setStickySorting] = useState(false);
  const [preferencesLoadedScope, setPreferencesLoadedScope] = useState<string | null>(null);
  const ordersOrganizationId = activeOrgId ?? user?.lastActiveOrgId ?? null;
  const ordersPreferenceScope = user?.id
    ? `${ordersOrganizationId ?? "unknown"}:${user.id}`
    : null;

  // Restore only this user's active-organization preference. The status-pill
  // filter belongs to sticky sorting; thumbnails are an independent display
  // preference. Other filters and page number remain session-only.
  useEffect(() => {
    if (!user?.id || !ordersPreferenceScope) {
      setPreferencesLoadedScope(null);
      return;
    }

    const preferences = resolveOrdersListViewPreferences(
      readPersistedOrdersListPreferences(user.id, ordersOrganizationId),
    );
    setStickySorting(preferences.stickySorting);
    setPage(1);
    setPageSize(preferences.pageSize);
    setSortKey(preferences.sortKey);
    setSortDirection(preferences.sortDirection);
    setStatusPillSelection(preferences.statusPillSelection);
    setIncludeThumbnails(preferences.includeThumbnails);
    setPreferencesLoadedScope(ordersPreferenceScope);
  }, [ordersPreferenceScope, user?.id, ordersOrganizationId]);

  useEffect(() => {
    if (!user?.id || !ordersPreferenceScope || preferencesLoadedScope !== ordersPreferenceScope) return;

    persistOrdersListPreferences(user.id, ordersOrganizationId, {
      version: 1,
      stickySorting,
      // Turning sticky sorting off deliberately clears the remembered sort.
      sortKey: stickySorting ? sortKey : DEFAULT_ORDERS_LIST_PREFERENCES.sortKey,
      sortDirection: stickySorting ? sortDirection : DEFAULT_ORDERS_LIST_PREFERENCES.sortDirection,
      pageSize,
      // Turning sticky sorting off clears only its filter ownership. The
      // thumbnail setting remains a display preference in every mode.
      statusPillSelection: stickySorting ? statusPillSelection : null,
      includeThumbnails,
    });
  }, [includeThumbnails, ordersPreferenceScope, pageSize, preferencesLoadedScope, sortDirection, sortKey, statusPillSelection, stickySorting, user?.id, ordersOrganizationId]);

  // Auto-show Payment Status column for closed/canceled views
  useEffect(() => {
    const shouldShowPayment = stateFilter === 'closed' || stateFilter === 'canceled';
    const currentSettings = columnSettings['paymentStatus'];
    const isCurrentlyVisible = currentSettings && typeof currentSettings === 'object' && 'visible' in currentSettings
      ? (currentSettings as any).visible
      : false;

    if (shouldShowPayment !== isCurrentlyVisible) {
      setColumnSettings(prev => ({
        ...prev,
        paymentStatus: {
          ...(typeof prev['paymentStatus'] === 'object' ? (prev['paymentStatus'] as any) : {}),
          visible: shouldShowPayment,
        },
      }));
    }
  }, [stateFilter, columnSettings, setColumnSettings]);

  const pillFilterEnabled = true;
  const { data: pillsForFilter, dataUpdatedAt: catalogUpdatedAt, isLoading: pillsForFilterLoading } = useOrderStatusPills(undefined, { organizationId: ordersOrganizationId });
  const activeStatusPills = useMemo(() => activeOrderStatusPills(pillsForFilter), [pillsForFilter]);
  const selectedStatusPillIds = useMemo(
    () => selectedOrderStatusPillIds(isDashboardDueDrilldown ? null : statusPillSelection, activeStatusPills),
    [activeStatusPills, isDashboardDueDrilldown, statusPillSelection],
  );
  const statusPillSelectionForQuery = isDashboardDueDrilldown ? undefined : statusPillSelection ?? undefined;
  const statusPillFilterLabel = useMemo(
    () => orderStatusPillFilterLabel(isDashboardDueDrilldown ? null : statusPillSelection, activeStatusPills),
    [activeStatusPills, isDashboardDueDrilldown, statusPillSelection],
  );
  const completeStatusPill = activeStatusPills.find((pill) =>
    pill.name.trim().toLowerCase() === "complete" || pill.key === "complete",
  );

  // Computed ordered columns (ensures Actions column always last)
  const orderedColumns = useMemo(() => getColumnOrder(ORDER_COLUMNS, columnSettings), [columnSettings]);
  const resolvedColumnWidths = useMemo(() => {
    const effective = { ...columnSettings };
    for (const column of orderedColumns) {
      const state = effective[column.key] as ColumnState | undefined;
      if (state?.widthMode === "auto") {
        effective[column.key] = { ...state, width: measuredWidths[column.key] ?? column.defaultWidth ?? 150 };
      }
    }
    if (widthPreview) {
      effective[widthPreview.key] = { ...effective[widthPreview.key] as ColumnState, width: widthPreview.width, widthMode: "manual" };
    }
    return resolveOrdersColumnWidths(orderedColumns, effective, tableViewportWidth, autoFit);
  }, [orderedColumns, columnSettings, measuredWidths, widthPreview, tableViewportWidth, autoFit]);
  const dataWidth = Object.values(resolvedColumnWidths).reduce((sum, width) => sum + width, 0);
  const spacerWidth = Math.max(0, tableViewportWidth - dataWidth);

  useEffect(() => {
    const tableScroll = tableScrollRef.current;
    const table = tableElementRef.current;
    if (!tableScroll || !table) return;

    const measure = () => {
      const rect = tableScroll.getBoundingClientRect();
      const next = { visible: hasHorizontalOverflow(tableScroll.scrollWidth, tableScroll.clientWidth), width: Math.floor(rect.width), left: Math.floor(rect.left), scrollWidth: tableScroll.scrollWidth };
      setPersistentScroll((current) => current.visible === next.visible && current.width === next.width && current.left === next.left && current.scrollWidth === next.scrollWidth ? current : next);
    };
    const onTableScroll = () => {
      if (persistentScrollRef.current) syncHorizontalScroll(tableScroll, persistentScrollRef.current);
    };
    tableScroll.addEventListener("scroll", onTableScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(tableScroll);
    observer?.observe(table);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      tableScroll.removeEventListener("scroll", onTableScroll);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [autoFit, orderedColumns, resolvedColumnWidths]);

  // Stable filters object for query key consistency
  const ordersFilters = useMemo(() => ({
    organizationId: ordersOrganizationId ?? undefined,
    search: isDashboardDueDrilldown ? undefined : debouncedSearch || undefined,
    // Due-window links use the Dashboard's active-order predicate, which
    // includes production-complete Orders until they are closed/canceled.
    state: isDashboardDueDrilldown || stateFilter === "all" ? undefined : stateFilter,
    statusPillSelection: statusPillSelectionForQuery,
    priority: isDashboardDueDrilldown || priorityFilter === "all" ? undefined : priorityFilter,
    due: dueFilter,
    invoice: invoiceFilter === "all" ? undefined : invoiceFilter,
    page,
    pageSize,
    includeThumbnails: false,
    sortBy: sortKey,
    sortDir: sortDirection,
  }), [ordersOrganizationId, debouncedSearch, dueFilter, invoiceFilter, isDashboardDueDrilldown, stateFilter, statusPillSelectionForQuery, priorityFilter, page, pageSize, sortKey, sortDirection]);

  // Every change to the server query shape starts at the first matching page.
  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, dueFilter, invoiceFilter, stateFilter, statusPillSelectionForQuery, priorityFilter, productionFilter, proofFilter, pageSize, sortKey, sortDirection]);

  // Fetch orders with pagination support
  const listReady = !organizationLoading && Boolean(ordersPreferenceScope && preferencesLoadedScope === ordersPreferenceScope);
  const { data: ordersData, dataUpdatedAt: ordersUpdatedAt, isLoading, error, refetch } = useOrders(ordersFilters, { enabled: listReady });

  const isOrdersListResponse = (data: unknown): data is OrdersListResponse => {
    return !!data && typeof data === 'object' && !Array.isArray(data) && 'items' in data;
  };

  const isPaginated = isOrdersListResponse(ordersData);
  const orders: OrderRow[] = isPaginated
    ? (ordersData.items as OrderRow[])
    : ((ordersData as OrderRow[] | undefined) ?? []);
  const artworkPreviews = useOrderListPreviews(ordersOrganizationId, orders.map(row => row.id), listReady && includeThumbnails);
  const effectiveStatusPillIds = isPaginated ? ordersData.effectiveStatusPillIds : undefined;
  useEffect(() => {
    if (!listReady || statusPillSelectionForQuery === undefined || effectiveStatusPillIds === undefined
        || !pillsForFilter || catalogUpdatedAt <= ordersUpdatedAt) return;
    const current = orderStatusPillIdsForQuery(statusPillSelectionForQuery, pillsForFilter) ?? null;
    const matches = current === null || effectiveStatusPillIds === null
      ? current === effectiveStatusPillIds
      : current.length === effectiveStatusPillIds.length && current.every(id => effectiveStatusPillIds.includes(id));
    if (!matches) void refetch({ cancelRefetch: false });
  }, [listReady, statusPillSelectionForQuery, effectiveStatusPillIds, pillsForFilter, catalogUpdatedAt, ordersUpdatedAt, refetch]);
  const totalCount = isPaginated ? ordersData.totalCount : orders.length;
  const canonicalOpenCount = canonicalOpenCountQuery.data?.count ?? totalCount;
  const totalPages = isPaginated ? ordersData.totalPages : 1;
  const hasNext = isPaginated ? ordersData.hasNext : false;
  const hasPrev = isPaginated ? ordersData.hasPrev : false;

  const orderNavigationSource = useMemo(() => {
    const params = new URLSearchParams();
    if (debouncedSearch) params.set("search", debouncedSearch);
    if (!isDashboardDueDrilldown && stateFilter !== "all") params.set("state", stateFilter);
    if (statusPillSelectionForQuery !== undefined) params.set("statusPillSelection", statusPillSelectionForQuery.join(","));
    if (!isDashboardDueDrilldown && priorityFilter !== "all") params.set("priority", priorityFilter);
    if (dueFilter) params.set("due", dueFilter);
    if (invoiceFilter !== "all") params.set("invoice", invoiceFilter);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    params.set("sortBy", sortKey);
    params.set("sortDir", sortDirection);
    return `/orders?${params.toString()}`;
  }, [debouncedSearch, dueFilter, invoiceFilter, isDashboardDueDrilldown, page, pageSize, priorityFilter, sortDirection, sortKey, stateFilter, statusPillSelectionForQuery]);
  const orderDetailPath = (row: OrderRow) => {
    // Production and proof are currently client-side projections of one
    // bounded page. Do not present misleading cross-page navigation for them.
    if (productionFilter !== "all" || proofFilter !== "all") return ROUTES.orders.detail(row.id);
    return buildListDetailPath("order", row.id, orderNavigationSource, (page - 1) * pageSize + Math.max(0, orders.indexOf(row)));
  };

  const isAdminOrOwner = user?.isAdmin || user?.role === 'owner' || user?.role === 'admin';

  // Core identity/state/pill/priority filtering is server-side and paginated.
  // Production/proof summaries are derived list projections for this page.
  const baseFilteredOrders = useMemo(() => {
    return orders || [];
  }, [orders]);

  const filteredOrders = useMemo(() => {
    let filtered = baseFilteredOrders;

    if (!isDashboardDueDrilldown && productionFilter !== "all") {
      filtered = filtered.filter((order: any) => {
      const productionStatus = order.productionSummary?.status || "none";

      if (productionFilter === "action_needed") {
        return productionStatus === "needs_handoff" || productionStatus === "partial";
      }

      return productionStatus === productionFilter;
      });
    }

    if (!isDashboardDueDrilldown && proofFilter === "needs_action") {
      filtered = filtered.filter((order) => order.proofActionRequired === true);
    }

    return filtered;
  }, [baseFilteredOrders, isDashboardDueDrilldown, productionFilter, proofFilter]);

  const actionNeededCount = useMemo(
    () => baseFilteredOrders.filter((order) => {
      const productionStatus = order.productionSummary?.status || "none";
      return productionStatus === "needs_handoff" || productionStatus === "partial";
    }).length,
    [baseFilteredOrders]
  );

  const handleActionNeededCounterClick = () => {
    setProductionFilter((current) => current === "action_needed" ? "all" : "action_needed");
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDirection(prev => prev === "asc" ? "desc" : "asc");
    } else {
      setSortKey(key);
      setSortDirection(key === "customer" || key === "orderNumber" || key === "status" || key === "priority" || key === "label" || key === "listLabel" ? "asc" : "desc");
    }
  };

  const handleStickySortingChange = (checked: boolean) => {
    setStickySorting(checked);
    if (!checked) {
      setSortKey(DEFAULT_ORDERS_LIST_PREFERENCES.sortKey);
      setSortDirection(DEFAULT_ORDERS_LIST_PREFERENCES.sortDirection);
    }
  };

  // List-Label mutation (updates order_list_notes table)
  const updateListLabelMutation = useMutation({
    mutationFn: async ({ orderId, listLabel }: { orderId: string; listLabel: string }) => {
      const response = await fetch(`/api/orders/${orderId}/list-note`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listLabel }),
        credentials: 'include',
      });
      if (!response.ok) throw new Error('Failed to update list note');
      return response.json();
    },
    onSuccess: (_data, variables) => {
      // Optimistically update list caches
      queryClient.setQueriesData<OrdersListResponse | OrderRow[]>(
        { predicate: (query) => {
          const key = query.queryKey;
          return Array.isArray(key) && key[0] === "orders" && key[1] === "list";
        }},
        (old) => {
          if (!old) return old;
          
          // Handle paginated response
          if ('items' in old && Array.isArray(old.items)) {
            return {
              ...old,
              items: old.items.map((order) => 
                order.id === variables.orderId 
                  ? { ...order, listLabel: variables.listLabel }
                  : order
              ),
            };
          }
          
          // Handle non-paginated array
          if (Array.isArray(old)) {
            return old.map((order) =>
              order.id === variables.orderId
                ? { ...order, listLabel: variables.listLabel }
                : order
            );
          }
          
          return old;
        }
      );
      
      toast({ title: "Success", description: "List note updated" });
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to update list note", variant: "destructive" });
    },
  });

  // Priority update mutation
  const updatePriorityMutation = useMutation({
    mutationFn: async ({ orderId, priority }: { orderId: string; priority: string }) => {
      const response = await fetch(`/api/orders/${orderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority }),
        credentials: 'include',
      });
      if (!response.ok) throw new Error('Failed to update priority');
      return response.json();
    },
    onSuccess: (updatedOrder, variables) => {
      // Optimistically update all list caches
      queryClient.setQueriesData<OrdersListResponse | OrderRow[]>(
        { predicate: (query) => {
          const key = query.queryKey;
          return Array.isArray(key) && key[0] === "orders" && key[1] === "list";
        }},
        (old) => {
          if (!old) return old;
          
          // Handle paginated response
          if ('items' in old && Array.isArray(old.items)) {
            return {
              ...old,
              items: old.items.map((order) => 
                order.id === variables.orderId 
                  ? { ...order, priority: variables.priority, updatedAt: updatedOrder?.updatedAt || order.updatedAt }
                  : order
              ),
            };
          }
          
          // Handle non-paginated array
          if (Array.isArray(old)) {
            return old.map((order) =>
              order.id === variables.orderId
                ? { ...order, priority: variables.priority, updatedAt: updatedOrder?.updatedAt || order.updatedAt }
                : order
            );
          }
          
          return old;
        }
      );
      
      // Invalidate detail and timeline
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(variables.orderId) });
      
      setEditingPriorityOrderId(null);
      toast({ title: "Success", description: "Priority updated" });
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to update priority", variant: "destructive" });
    },
  });

  const orderStateMutation = useMutation({
    mutationFn: async ({ orderId, action, note }: { orderId: string; action: "complete" | "close" | "reopen" | "cancel"; note: string }) => {
      const request = action === "complete"
        ? { url: `/api/orders/${orderId}/complete`, method: "POST", body: { notes: note || undefined } }
        : action === "close"
        ? { url: `/api/orders/${orderId}/close`, method: "POST", body: { notes: note || undefined } }
        : action === "reopen"
          ? { url: `/api/orders/${orderId}/reopen`, method: "POST", body: { reason: note, targetState: "open" } }
          : { url: `/api/orders/${orderId}/cancel`, method: "POST", body: { reason: "other", internalNote: note || undefined } };
      const response = await fetch(request.url, {
        method: request.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request.body),
        credentials: "include",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || data.error || `Failed to ${action} order`);
      return data;
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["orders", "list"] });
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(variables.orderId) });
      queryClient.invalidateQueries({ queryKey: openOrderCountQueryKey() });
      setPendingStateAction(null);
      setStateActionNote("");
      toast({ title: "Order updated", description: `Order ${variables.action === "complete" ? "completed" : variables.action === "close" ? "closed" : variables.action === "reopen" ? "reopened" : "cancelled"}.` });
    },
    onError: (error: Error) => toast({ title: "Status update failed", description: error.message, variant: "destructive" }),
  });

  const createFirstInvoiceMutation = useMutation({
    mutationFn: async (orderId: string) => {
      const response = await fetch(`/api/orders/${orderId}/invoices`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        credentials: "include",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || data.message || "Failed to create invoice");
      return data as { data?: { displayNumber?: string | null; invoiceNumber?: number | string | null }; created?: boolean };
    },
    onSuccess: (result, orderId) => {
      queryClient.invalidateQueries({ queryKey: ["orders", "list"] });
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) });
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      const number = result.data?.displayNumber || result.data?.invoiceNumber;
      toast({
        title: result.created === false ? "Invoice already exists" : "Invoice created",
        description: number
          ? `${result.created === false ? "Using existing" : "Created"} invoice ${number}.`
          : result.created === false ? "The Order was refreshed with its existing invoice." : "The first invoice was created from the Order.",
      });
    },
    onError: (error: Error) => toast({ title: "Invoice not created", description: error.message, variant: "destructive" }),
  });

  // The list thumbnails open the established AttachmentViewerDialog directly.
  // Keep the file rows and their canonical fileRecordId values intact so the
  // viewer/download resolver remains the single artwork access path.
  const openArtworkViewer = async (orderId: string, target: OrdersArtworkViewerTarget = {}) => {
    setLoadingAttachments(orderId);

    try {
      // The list summary includes line-item artwork. Fetch the corresponding
      // unified collection rather than the legacy order-level-only /files route.
      const response = await fetch(`/api/orders/${orderId}/attachments?includeLineItems=true`, {
        credentials: "include",
      });
      if (!response.ok) throw new Error("Failed to fetch artwork");

      const result = await response.json();
      const attachments = normalizeOrderFileRows(
        Array.isArray(result?.data) ? result.data : [],
        [],
      );
      const viewerAttachments = toAttachmentViewerAttachments(attachments) as AttachmentData[];
      if (!viewerAttachments.length) {
        toast({ title: "Artwork unavailable", description: "This order no longer has a viewable artwork file.", variant: "destructive" });
        return;
      }

      const selectedIndex = resolveOrdersArtworkViewerIndex(viewerAttachments, target);
      if (selectedIndex < 0) {
        toast({ title: "Artwork unavailable", description: "That artwork is no longer available on this order.", variant: "destructive" });
        return;
      }

      setArtworkViewerItems(attachments.map(file => ({ ...file, orderNumber: orders.find(order => order.id === orderId)?.orderNumber })));
      setSelectedAttachmentIndex(selectedIndex);
      setAttachmentViewerOpen(true);
    } catch (error: any) {
      console.error("[openArtworkViewer] Error:", error);
      toast({
        title: "Failed to open artwork viewer",
        description: error?.message || "Could not fetch artwork details.",
        variant: "destructive",
      });
    } finally {
      setLoadingAttachments(null);
    }
  };

  // List-Label Inline Edit Cell Component (extracted to use hooks properly)
  const ListLabelCell = ({ row }: { row: OrderRow }) => {
    const [isEditing, setIsEditing] = useState(false);
    const [localValue, setLocalValue] = useState(row.listLabel || "");
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
      if (isEditing && inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    }, [isEditing]);

    const handleSave = () => {
      if (localValue !== (row.listLabel || "")) {
        updateListLabelMutation.mutate({ orderId: row.id, listLabel: localValue });
      }
      setIsEditing(false);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') handleSave();
      if (e.key === 'Escape') {
        setLocalValue(row.listLabel || "");
        setIsEditing(false);
      }
    };

    if (isEditing) {
      return (
        <Input
          ref={inputRef}
          type="text"
          value={localValue}
          onChange={(e) => setLocalValue(e.target.value)}
          onBlur={handleSave}
          onKeyDown={handleKeyDown}
          className="h-7 text-sm"
          data-stop-row-nav="true"
        />
      );
    }

    return (
      <div
        onClick={() => setIsEditing(true)}
        className="cursor-pointer hover:bg-accent/50 px-2 py-1 rounded min-h-[28px] flex items-center"
        title="Click to edit list note"
        data-stop-row-nav="true"
      >
        {row.listLabel || <span data-column-placeholder className="text-muted-foreground italic text-xs">Add note...</span>}
      </div>
    );
  };

  // Helper to render cell content based on column key (matches Quotes pattern)
  const renderCell = (row: OrderRow, columnKey: string) => {
    switch (columnKey) {
      case "orderNumber": {
        const { displayNumber, isTest } = getDisplayOrderNumber(row);
        return (
          <Link to={orderDetailPath(row)} state={{ referrer: buildReferrer(location) }} className="text-sm text-blue-600 hover:underline font-medium flex items-center gap-1.5">
            <span>{displayNumber}</span>
            {row.redoRootOrderId ? <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">Redo</span> : null}
            {isTest && (
              <span className="text-[10px] bg-yellow-100 text-yellow-800 px-1.5 py-0.5 rounded font-medium">Test</span>
            )}
          </Link>
        );
      }

      case "listLabel":
        return <ListLabelCell row={row} />;

      case "label":
        return row.label || <span className="text-muted-foreground italic">—</span>;

      case "thumbnails":
        return (
          <OrdersArtworkPreviewCell
            row={{ ...row, ...artworkPreviews.data?.[row.id] }}
            includeThumbnails={includeThumbnails}
            previewsPending={artworkPreviews.isLoading}
            loading={loadingAttachments === row.id}
            onOpenArtwork={(orderId, target) => void openArtworkViewer(orderId, target)}
          />
        );

      case "poNumber":
        return row.poNumber || <span className="text-muted-foreground italic">—</span>;

      case "customer":
        return row.customer?.companyName || [row.contact?.firstName, row.contact?.lastName].filter(Boolean).join(" ") || row.contact?.email || <span className="text-muted-foreground italic">No customer or contact</span>;

      case "status": {
        return <OrdersListStatusCell row={row} inlineTracking />;
      }

      case "invoiceStatus": {
        const linkedInvoices = row.invoiceSummary?.invoices ?? [];
        const primaryInvoice = linkedInvoices[0];
        if (!primaryInvoice) {
          return <Badge variant="outline" className="text-xs bg-slate-100 text-slate-700 border-slate-300">No Invoice</Badge>;
        }
        const invoiceLabel = primaryInvoice.displayNumber || String(primaryInvoice.invoiceNumber ?? "Invoice");
        return (
          <div className="flex items-center gap-1.5" data-stop-row-nav="true">
            <Link
              to={ROUTES.invoices.detail(primaryInvoice.id)}
              state={{ referrer: buildReferrer(location) }}
              onClick={(event) => event.stopPropagation()}
              className="text-xs font-medium text-blue-600 hover:underline"
            >
              {invoiceLabel}
            </Link>
            {linkedInvoices.length > 1 ? <span className="text-xs text-muted-foreground">+{linkedInvoices.length - 1}</span> : null}
          </div>
        );
      }

      case "paymentStatus": {
        return <OrderPaymentBadge summary={row.paymentSummary} />;
      }

      case "production": {
        return (
          <ProductionSummaryBadge
            summary={row.productionSummary}
            onClick={
              row.productionSummary?.status === "needs_handoff" || row.productionSummary?.status === "partial"
                ? () => navigate(`${ROUTES.orders.detail(row.id)}?focusProduction=1&productionStatus=${row.productionSummary?.status}`, {
                    state: { referrer: buildReferrer(location) },
                  })
                : undefined
            }
          />
        );
      }

      case "proof": {
        return <ProofSummaryBadge row={row} />;
      }

      case "priority": {
        if (!isAdminOrOwner) {
          return <OrderPriorityBadge priority={row.priority} />;
        }

        const priorities = ['rush', 'normal', 'low'];

        return (
          <Popover 
            open={editingPriorityOrderId === row.id} 
            onOpenChange={(open) => setEditingPriorityOrderId(open ? row.id : null)}
          >
            <PopoverTrigger asChild>
              <div 
                className="cursor-pointer hover:opacity-80 transition-opacity"
                data-stop-row-nav="true"
                onClick={(e) => e.stopPropagation()}
              >
                <OrderPriorityBadge priority={row.priority} />
              </div>
            </PopoverTrigger>
            <PopoverContent className="w-40 p-2" align="start">
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground px-2 py-1">Change Priority</div>
                {priorities.map((priority) => (
                  <button
                    key={priority}
                    className="w-full text-left px-2 py-1.5 text-sm rounded hover:bg-accent transition-colors"
                    onClick={() => {
                      updatePriorityMutation.mutate({ orderId: row.id, priority });
                    }}
                  >
                    <OrderPriorityBadge priority={priority} />
                    {priority === row.priority && <span className="ml-2 text-xs text-muted-foreground">(current)</span>}
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        );
      }

      case "dueDate":
        return row.dueDate ? formatOrderDate(row.dueDate, "short") : <span className="text-muted-foreground italic">—</span>;

      case "items":
        return row.lineItemsCount || 0;

      case "total":
        return `$${parseFloat(row.total || "0").toFixed(2)}`;

      case "created":
        return format(new Date(row.createdAt), "MMM d, yyyy");

      case "actions":
        return (
          <div className="flex items-center gap-0.5 whitespace-nowrap" data-stop-row-nav="true">
            {(row.invoiceSummary?.invoiceCount ?? 0) === 0 ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={!row.invoiceCreationEligibility?.canCreate || createFirstInvoiceMutation.isPending}
                title={row.invoiceCreationEligibility?.canCreate ? "Create the first linked invoice" : row.invoiceCreationEligibility?.reason || "This Order cannot create an invoice."}
                onClick={() => createFirstInvoiceMutation.mutate(row.id)}
              >
                {createFirstInvoiceMutation.isPending ? "Creating…" : "Create Invoice"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              title="View order"
              onClick={() => navigate(orderDetailPath(row), { state: { referrer: buildReferrer(location) } })}
            >
              <Eye className="w-4 h-4" />
            </Button>
            <PrintTicketButton orderId={row.id} iconOnly variant="ghost" className="h-7 w-7 p-0" />
            {isAdminOrOwner && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0"
                  onClick={() => navigate(ROUTES.orders.edit(row.id), { state: { referrer: buildReferrer(location) } })}
                  title="Edit order"
                >
                  <Edit className="w-4 h-4" />
                </Button>
                {row.state === "closed" ? (
                  <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => setPendingStateAction({ order: row, action: "reopen" })} title="Reopen order">
                    <RotateCcw className="w-4 h-4" />
                  </Button>
                ) : row.state !== "canceled" ? (
                  <>
                    {row.state === "production_complete" && row.routingTarget === "fulfillment" && (row.fulfillmentStatus === "shipped" || row.fulfillmentStatus === "delivered") && (
                      <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => setPendingStateAction({ order: row, action: "complete" })} title="Complete order">
                        <Check className="w-4 h-4" />
                      </Button>
                    )}
                    {row.state === "production_complete" && row.routingTarget !== "fulfillment" && row.invoiceState?.key === "paid" && (
                      <Button size="sm" variant="ghost" className="h-7 w-7 p-0" onClick={() => setPendingStateAction({ order: row, action: "close" })} title="Close order">
                        <Check className="w-4 h-4" />
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-destructive hover:text-destructive" onClick={() => setPendingStateAction({ order: row, action: "cancel" })} title="Cancel order">
                      <Ban className="w-4 h-4" />
                    </Button>
                  </>
                ) : null}
              </>
            )}
          </div>
        );

      default:
        return null;
    }
  };

  // Helper functions
  const isVisible = (key: string) => isColumnVisible(columnSettings, key);

  const visibleColumnCount = orderedColumns.filter((col) => isVisible(col.key)).length + 1;

  // Format helpers
  const formatDate = (date: string | Date) => format(new Date(date), "MMM d, yyyy");
  const formatCurrency = (amount: string | number) => `$${parseFloat(String(amount) || "0").toFixed(2)}`;

  return (
    <Page maxWidth="full" className="py-3">
      <h1 className="sr-only">Orders</h1>
      <ContentLayout className="space-y-2">
        <div role="group" aria-label="Orders controls" className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <BackNavControls onBack={onSmartBack} />
            <Tabs className="min-w-0" value={isDashboardDueDrilldown ? "all" : stateFilter} onValueChange={(value) => setStateFilter(value as OrderState | "all")}>
              <TabsList aria-label="Order states" className="flex h-auto flex-wrap justify-start">
                <TabsTrigger value="open">
                  Open
                  {!isDashboardDueDrilldown && stateFilter === "open" && (
                    <Badge variant="secondary" className="ml-2">
                      {canonicalOpenCount}
                    </Badge>
                  )}
                </TabsTrigger>
                <TabsTrigger value="production_complete">
                  Prod Complete
                </TabsTrigger>
                <TabsTrigger value="closed">
                  Closed
                </TabsTrigger>
                <TabsTrigger value="canceled">
                  Canceled
                </TabsTrigger>
                <TabsTrigger value="all">
                  All States
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <ColumnConfig
              columns={ORDER_COLUMNS.map(column => column.key === "actions" ? column : { ...column, minWidth: undefined, maxWidth: undefined })}
              renderedWidths={resolvedColumnWidths}
              onAutoWidth={key => setWidthMode(key, "auto")}
              storageKey={storageKey}
              settings={columnSettings}
              onSettingsChange={setColumnSettings}
            />
            <Button asChild size="sm" className="h-8">
              <Link to={ROUTES.orders.new}>
                <Plus className="size-4" aria-hidden="true" />
                New Order
              </Link>
            </Button>
          </div>
        </div>

        {/* Inline Filters */}
        <div className="flex flex-row items-center gap-3 flex-wrap">
          <div className="relative min-w-0 flex-1 basis-[200px]">
            <Search className="absolute left-2.5 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              placeholder="Search orders..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8 h-9"
            />
          </div>
          {pillFilterEnabled && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  className="h-9 w-[200px] justify-between font-normal"
                  disabled={pillsForFilterLoading || activeStatusPills.length === 0}
                  aria-label="Filter orders by status pills"
                >
                  <span className="truncate">
                    {pillsForFilterLoading ? "Loading status pills…" : statusPillFilterLabel}
                  </span>
                  <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[260px] p-2" align="start">
                <div className="mb-2 flex items-center justify-between gap-2 border-b pb-2">
                  <span className="text-sm font-medium">Status Pills</span>
                  <div className="flex items-center gap-1">
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setStatusPillSelection(activeStatusPills.map((pill) => pill.id))}>
                      Select All
                    </Button>
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setStatusPillSelection([])}>
                      Clear
                    </Button>
                  </div>
                </div>
                {completeStatusPill && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="mb-1 h-8 w-full justify-start px-2 text-xs"
                    onClick={() => setStatusPillSelection((current) => hideCompleteOrderStatusPill(current, activeStatusPills))}
                  >
                    Hide Complete
                  </Button>
                )}
                <div className="max-h-64 space-y-0.5 overflow-y-auto">
                  {activeStatusPills.map((pill) => {
                    const selected = selectedStatusPillIds.includes(pill.id);
                    return (
                      <Button
                        key={pill.id}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 w-full justify-start px-2 text-sm font-normal"
                        aria-pressed={selected}
                        onClick={() => setStatusPillSelection((current) => toggleOrderStatusPillId(current, pill.id, activeStatusPills))}
                      >
                        <span className={cn("mr-2 flex h-4 w-4 items-center justify-center rounded border", selected ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background")}>
                          {selected && <Check className="h-3 w-3" />}
                        </span>
                        <span className="mr-2 h-2.5 w-2.5 rounded-full" style={{ backgroundColor: pill.color }} />
                        <span className="truncate">{pill.name}</span>
                      </Button>
                    );
                  })}
                </div>
              </PopoverContent>
            </Popover>
          )}
          <Select value={priorityFilter} onValueChange={setPriorityFilter}>
            <SelectTrigger className="w-[140px] h-9">
              <SelectValue placeholder="All Priorities" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Priorities</SelectItem>
              <SelectItem value="rush">Rush</SelectItem>
              <SelectItem value="normal">Normal</SelectItem>
              <SelectItem value="low">Low</SelectItem>
            </SelectContent>
          </Select>
          <Select value={invoiceFilter} onValueChange={(value) => setInvoiceFilter(value as InvoiceFilterValue)}>
            <SelectTrigger className="w-[150px] h-9" aria-label="Filter orders by invoice">
              <SelectValue placeholder="All Invoices" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Invoice: All</SelectItem>
              <SelectItem value="no_invoice">Invoice: No Invoice</SelectItem>
              <SelectItem value="has_invoice">Invoice: Has Invoice</SelectItem>
            </SelectContent>
          </Select>
          <Select value={productionFilter} onValueChange={(value) => setProductionFilter(value as ProductionFilterValue)}>
            <SelectTrigger className="w-[170px] h-9">
              <SelectValue placeholder="All Production" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="needs_handoff">Needs Production</SelectItem>
              <SelectItem value="partial">Partial</SelectItem>
              <SelectItem value="action_needed">Action Needed</SelectItem>
            </SelectContent>
          </Select>
          <Select value={proofFilter} onValueChange={(value) => setProofFilter(value as ProofFilterValue)}>
            <SelectTrigger className="w-[180px] h-9">
              <SelectValue placeholder="All Proof" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Proof</SelectItem>
              <SelectItem value="needs_action">Needs Proof Action</SelectItem>
            </SelectContent>
          </Select>
          <button
            type="button"
            onClick={handleActionNeededCounterClick}
            className={cn(
              "inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium whitespace-nowrap transition-colors",
              productionFilter === "action_needed"
                ? "border-red-300 bg-red-100 text-red-950"
                : "border-border bg-background/40 text-foreground hover:bg-accent"
            )}
            title="Show orders on this loaded list with production status Needs Production or Partial"
          >
            <span>Action Needed:</span>
            <span className={cn(
              "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold",
              actionNeededCount > 0
                ? "bg-red-200 text-red-950"
                : "bg-muted text-muted-foreground"
            )}>
              {actionNeededCount}
            </span>
          </button>
          <div className="flex min-w-0 flex-wrap items-center gap-3 whitespace-nowrap">
            <div className="flex items-center gap-2 rounded-md border border-border bg-background/40 px-3 py-2" title="Fit Orders columns to the available workspace width.">
              <Switch
                id="orders-auto-fit"
                checked={autoFit}
                onCheckedChange={(checked) => setColumnSettings((current) => ({ ...current, _autoFit: checked === true }))}
                aria-label="Toggle Orders auto fit"
              />
              <Label htmlFor="orders-auto-fit" className="cursor-pointer text-sm text-foreground">Auto Fit</Label>
              <Badge variant={autoFit ? "default" : "secondary"} className="pointer-events-none text-[10px] uppercase tracking-wide">{autoFit ? "On" : "Off"}</Badge>
            </div>
            <div
              className="flex items-center gap-2 rounded-md border border-border bg-background/40 px-3 py-2"
              title="Remember this sort when returning to Orders."
            >
              <Switch
                id="orders-sticky-sorting"
                checked={stickySorting}
                onCheckedChange={(checked) => handleStickySortingChange(checked === true)}
                aria-label="Toggle sticky sorting"
              />
              <Label htmlFor="orders-sticky-sorting" className="cursor-pointer text-sm text-foreground">
                Sticky sorting
              </Label>
              <Badge variant={stickySorting ? "default" : "secondary"} className="pointer-events-none text-[10px] uppercase tracking-wide">
                {stickySorting ? "On" : "Off"}
              </Badge>
            </div>
            <div className="flex items-center gap-2 rounded-md border border-border bg-background/40 px-3 py-2">
              <Switch
                id="orders-include-thumbnails"
                checked={includeThumbnails}
                onCheckedChange={(checked) => setIncludeThumbnails(checked === true)}
                aria-label="Toggle order thumbnails"
              />
              <Label htmlFor="orders-include-thumbnails" className="cursor-pointer text-sm text-foreground">
                Thumbnails
              </Label>
              <Badge variant={includeThumbnails ? "default" : "secondary"} className="pointer-events-none text-[10px] uppercase tracking-wide">
                {includeThumbnails ? "On" : "Off"}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <Label className="text-sm text-muted-foreground">Rows per page</Label>
              <Select value={String(pageSize)} onValueChange={(value) => {
                const nextPageSize = ORDER_PAGE_SIZES.find((candidate) => String(candidate) === value);
                if (nextPageSize !== undefined) setPageSize(nextPageSize);
              }}>
                <SelectTrigger className="w-[100px] h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10</SelectItem>
                  <SelectItem value="25">25</SelectItem>
                  <SelectItem value="50">50</SelectItem>
                  <SelectItem value="100">100</SelectItem>
                  <SelectItem value="200">200</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        {/* Orders Table */}
        <DataCard noPadding>
          <div ref={tableViewportRef} className="min-w-0">
            <Table ref={tableElementRef} scrollContainerRef={tableScrollRef} className={configuredTableClassName} style={{ width: dataWidth + spacerWidth }}>
              <colgroup>{orderedColumns.filter(col => isVisible(col.key)).map(col => (
                col.key === "actions" ? <Fragment key={col.key}><col style={{ width: spacerWidth }} /><col style={{ width: resolvedColumnWidths[col.key] }} /></Fragment>
                  : <col key={col.key} style={{ width: resolvedColumnWidths[col.key] }} />
              ))}</colgroup>
              <TableHeader>
                <TableRow>
                  {orderedColumns.map((col) => {
                    if (!isVisible(col.key)) return null;
                    
                    const isAction = col.key === "actions";
                    const isSortable = !isAction && col.sortable !== false;
                    return <Fragment key={col.key}>{isAction && <th aria-hidden="true" />}
                      <ConfiguredColumnHead label={getColumnDisplayName(columnSettings, col.key, col.label)} align={col.align}
                        sort={sortKey === col.key ? sortDirection : "none"}
                        onSort={isSortable ? () => handleSort(col.key as SortKey) : undefined}
                        width={resolvedColumnWidths[col.key]}
                        resize={isAction ? undefined : (width, save) => resizeColumn(col.key, width, save)}
                        className={isAction ? "sticky right-0 z-20 bg-background" : undefined} />
                    </Fragment>;
                  })}
                </TableRow>
              </TableHeader>
              <TableBody>
                {error && !ordersData ? (
                  <TableRow>
                    <TableCell colSpan={visibleColumnCount} className="text-center py-8 text-muted-foreground">
                      <p>Could not load orders.</p>
                      <Button variant="ghost" onClick={() => void refetch()}>Try again</Button>
                    </TableCell>
                  </TableRow>
                ) : !listReady || isLoading ? (
                  <TableRow>
                    <TableCell colSpan={visibleColumnCount} className="text-center py-8 text-muted-foreground">
                      <div className="flex items-center justify-center gap-2">
                        <Loader2 className="w-6 h-6 animate-spin text-primary" />
                        <span>Loading orders...</span>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : filteredOrders.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={visibleColumnCount} className="text-center py-6 text-muted-foreground">
                      <div className="flex flex-col items-center gap-2">
                        <Package className="w-8 h-8 text-muted-foreground" />
                        <p>{debouncedSearch || stateFilter !== "all" || statusPillSelectionForQuery !== undefined || priorityFilter !== "all" || invoiceFilter !== "all" || productionFilter !== "all" || proofFilter !== "all" ? "No orders match your search" : "No orders yet"}</p>
                        {!debouncedSearch && stateFilter === "all" && statusPillSelectionForQuery === undefined && priorityFilter === "all" && invoiceFilter === "all" && productionFilter === "all" && proofFilter === "all" ? (
                          <Link to={ROUTES.orders.new}>
                            <Button variant="outline" size="sm">
                              <Plus className="w-4 h-4 mr-2" />
                              Create first order
                            </Button>
                          </Link>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredOrders.map((order: any) => (
                    <TableRow 
                      key={order.id} 
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={(e) => {
                        if (!isOrdersRowNavigationExcluded(e.target)) {
                          navigate(orderDetailPath(order), { state: { referrer: buildReferrer(location) } });
                        }
                      }}
                    >
                      {orderedColumns.map((col) => {
                        if (!isVisible(col.key)) return null;
                        const isAction = col.key === "actions";
                        return (
                          <Fragment key={col.key}>
                            {isAction && <td aria-hidden="true" />}
                            <ResizableTableCell columnId={col.key}
                              className={`${col.align === "right" ? "text-right" : ""} ${isAction ? "sticky right-0 z-10 bg-background [--resizable-table-gutter:0.25rem]" : ""}`}
                              data-stop-row-nav={col.key === "status" ? "true" : undefined}
                              data-testid={col.key === "status" ? `order-status-cell-${order.id}` : undefined}>
                              {renderCell(order, col.key)}
                            </ResizableTableCell>
                          </Fragment>
                        );
                      })}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>

          {persistentScroll.visible ? (
            <div
              ref={persistentScrollRef}
              className="fixed bottom-0 z-30 h-4 overflow-x-auto overflow-y-hidden border border-border/70 bg-background/95 shadow-[0_-3px_8px_-6px_rgba(15,23,42,0.45)]"
              style={{ left: persistentScroll.left, width: persistentScroll.width }}
              aria-label="Orders horizontal scroll"
              onScroll={(event) => {
                if (tableScrollRef.current) syncHorizontalScroll(event.currentTarget, tableScrollRef.current);
              }}
            >
              <div style={{ width: persistentScroll.scrollWidth, height: 1 }} />
            </div>
          ) : null}

          {/* Pagination Controls */}
          {filteredOrders.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t">
              <div className="flex items-center gap-3">
                <div className="text-sm text-muted-foreground">
                  Showing {totalCount === 0 ? 0 : ((page - 1) * pageSize) + 1}-{Math.min(page * pageSize, totalCount)} of {totalCount}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page === 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Prev
                </Button>
                <div className="text-sm text-muted-foreground">
                  Page {page} of {totalPages}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </DataCard>
      </ContentLayout>

      <AttachmentViewerDialog
        attachments={normalizedAttachmentViewerItems}
        initialIndex={selectedAttachmentIndex}
        open={attachmentViewerOpen}
        hideFilmstrip={false}
        showMetaPanel={true}
        onOpenChange={(open) => {
          setAttachmentViewerOpen(open);
          if (!open) {
            setSelectedAttachmentIndex(0);
          }
        }}
      />

      <Dialog open={!!pendingStateAction} onOpenChange={(open) => {
        if (!open) {
          setPendingStateAction(null);
          setStateActionNote("");
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {pendingStateAction?.action === "complete" ? "Complete Order" : pendingStateAction?.action === "close" ? "Close Order" : pendingStateAction?.action === "reopen" ? "Reopen Order" : "Cancel Order"}
            </DialogTitle>
            <DialogDescription>
              {pendingStateAction?.action === "complete"
                ? "Mark operational work complete. Invoicing and payment remain separate and the order will not be closed."
                : pendingStateAction?.action === "close"
                ? "Close this order? If it has unpaid invoices, payment collection remains available after it is closed."
                : pendingStateAction?.action === "reopen"
                  ? "Provide an audit reason before reopening this order."
                  : "Cancel this order? This is a destructive operational change and requires confirmation."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="order-state-action-note">
              {pendingStateAction?.action === "reopen" ? "Reason" : "Internal note (optional)"}
            </Label>
            <Input
              id="order-state-action-note"
              value={stateActionNote}
              onChange={(event) => setStateActionNote(event.target.value)}
              placeholder={pendingStateAction?.action === "reopen" ? "Why is this order being reopened?" : "Optional staff note"}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingStateAction(null)} disabled={orderStateMutation.isPending}>Cancel</Button>
            <Button
              variant={pendingStateAction?.action === "cancel" ? "destructive" : "default"}
              disabled={orderStateMutation.isPending || (pendingStateAction?.action === "reopen" && !stateActionNote.trim())}
              onClick={() => pendingStateAction && orderStateMutation.mutate({
                orderId: pendingStateAction.order.id,
                action: pendingStateAction.action,
                note: stateActionNote.trim(),
              })}
            >
              {orderStateMutation.isPending ? "Saving..." : pendingStateAction?.action === "complete" ? "Complete Order" : pendingStateAction?.action === "close" ? "Close Order" : pendingStateAction?.action === "reopen" ? "Reopen Order" : "Cancel Order"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  );
}

