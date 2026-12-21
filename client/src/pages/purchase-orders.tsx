import { Fragment, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { usePurchaseOrder, usePurchaseOrders, type PurchaseOrderListRow } from "@/hooks/usePurchaseOrders";
import { useVendors } from "@/hooks/useVendors";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import { useAuth } from "@/hooks/useAuth";
import { useTableColumnConfig, type ColumnConfig } from "@/hooks/useTableColumnConfig";
import { ConfiguredColumnHead } from "@/components/titan/ConfiguredTableColumns";
import { ConfiguredColumnEditor, columnHeading, useConfiguredColumnLayout } from "@/components/titan/ConfiguredColumnEditor";
import { ResizableTableCell } from "@/components/titan/ResizableTableCell";
import { PurchaseOrderLink, PurchaseOrderSummary, purchaseActualTotalLabel, purchaseMoney, purchaseVarianceLabel } from "@/components/PurchaseOrderSummary";
import { Button } from "@/components/ui/button";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import { ChevronDown, ChevronRight, Plus, ClipboardList } from "lucide-react";
import {
  Page, PageHeader, ContentLayout, DataCard, TitanSearchInput, TitanTableContainer, TitanTable,
  TitanTableHeader, TitanTableBody, TitanTableRow, TitanTableCell,
  TitanTableEmpty, TitanTableLoading, StatusPill, getStatusVariant,
} from "@/components/titan";
import { purchaseHeaderCharges, purchasePaymentMethodLabel, purchasePaymentTermsLabel, purchaseVariance } from "@shared/purchaseOrderWorkflow";

const columns: ColumnConfig[] = [
  { id: "number", label: "PO Number", required: true, visible: true, order: 0, width: 150, maxWidth: null },
  { id: "vendor", label: "Vendor", visible: true, order: 1, width: 150, maxWidth: null, autoSizing: { grow: 2 } },
  { id: "order", label: "Related Order", visible: true, order: 2, width: 140, maxWidth: null },
  { id: "items", label: "Item Summary", visible: true, order: 3, width: 230, maxWidth: null, autoSizing: { grow: 3 } },
  { id: "status", label: "Status", visible: true, order: 4, width: 120, maxWidth: null },
  { id: "issue", label: "Issue Date", visible: true, order: 5, width: 122, maxWidth: null },
  { id: "delivery", label: "Expected Delivery", visible: true, order: 6, width: 146, maxWidth: null },
  { id: "terms", label: "Payment Terms", visible: false, order: 7, width: 145, maxWidth: null },
  { id: "method", label: "Payment Method", visible: false, order: 8, width: 155, maxWidth: null },
  { id: "original", label: "Original Total", visible: false, order: 9, width: 138, maxWidth: null },
  { id: "expected", label: "Current Expected", visible: true, order: 10, width: 160, maxWidth: null },
  { id: "actual", label: "Actual Total", visible: false, order: 11, width: 148, maxWidth: null },
  { id: "variance", label: "Cost Variance", visible: false, order: 12, width: 160, maxWidth: null },
  { id: "charges", label: "Expected Charges", visible: false, order: 13, width: 176, maxWidth: null },
  { id: "actions", label: "Actions", required: true, visible: true, order: 14, width: 90, locked: true, minWidth: 36, maxWidth: 320 },
];
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const statuses = [
  ["draft", "Draft"], ["issued", "Issued"], ["sent", "Sent (legacy)"], ["partially_received", "Partially received"],
  ["received", "Received"], ["cancelled", "Cancelled"], ["closed", "Closed"],
];

function sortValue(po: PurchaseOrderListRow, id: string): number | string | null {
  switch (id) {
    case "number": return po.poNumber;
    case "vendor": return po.vendor?.name ?? null;
    case "order": return po.relatedOrder?.displayNumber || po.relatedOrder?.orderNumber || null;
    case "items": return po.itemSummary ?? null;
    case "status": return po.status;
    case "issue": return po.issueDate;
    case "delivery": return po.expectedDate ?? null;
    case "terms": return purchasePaymentTermsLabel(po.paymentTerms);
    case "method": return purchasePaymentMethodLabel(po.paymentMethod);
    case "original": return po.originalTotal === null ? null : Number(po.originalTotal);
    case "expected": return Number(po.grandTotal);
    case "actual": return po.actualTotal === null ? null : Number(po.actualTotal);
    case "variance": return po.status !== "partially_received" && !po.actualProvisional && po.actualTotal !== null && po.originalTotal !== null
      ? Number(purchaseVariance(po.actualTotal, po.originalTotal)) : null;
    case "charges": return Number(purchaseVariance(po.grandTotal, po.subtotal));
    default: return null;
  }
}

function ExpandedPurchaseOrder({ id, colSpan }: { id: string; colSpan: number }) {
  const detail = usePurchaseOrder(id);
  return <TitanTableRow><TitanTableCell colSpan={colSpan} className="bg-muted/30">
    {detail.data ? <PurchaseOrderSummary po={detail.data} /> :
      detail.isError ? <Button type="button" variant="outline" onClick={() => void detail.refetch()}>Retry loading purchase order</Button> :
        <p role="status">Loading purchase order lines…</p>}
  </TitanTableCell></TitanTableRow>;
}

function cellContent(po: PurchaseOrderListRow, id: string, expanded: boolean, toggle: () => void): ReactNode {
  const detailPath = "/purchase-orders/" + po.id;
  switch (id) {
    case "number": {
      const Chevron = expanded ? ChevronDown : ChevronRight;
      return <div className="flex items-center gap-1">
        <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0"
          aria-label={(expanded ? "Collapse " : "Expand ") + po.poNumber} aria-expanded={expanded} onClick={toggle}>
          <Chevron className="h-4 w-4" />
        </Button>
        <Link to={detailPath} className="font-medium text-titan-accent hover:underline">{po.poNumber}</Link>
      </div>;
    }
    case "vendor": return po.vendor?.name ?? "Vendor unavailable";
    case "order": return <PurchaseOrderLink order={po.relatedOrder} />;
    case "items": return po.itemSummary ?? "—";
    case "status": return <StatusPill variant={getStatusVariant(po.status)}>{statuses.find(([status]) => status === po.status)?.[1] ?? po.status}</StatusPill>;
    case "issue": return po.issueDate.slice(0, 10);
    case "delivery": return po.expectedDate?.slice(0, 10) ?? "—";
    case "terms": return purchasePaymentTermsLabel(po.paymentTerms);
    case "method": return purchasePaymentMethodLabel(po.paymentMethod);
    case "original": return purchaseMoney(po.originalTotal);
    case "expected": return purchaseMoney(po.grandTotal);
    case "actual": return purchaseActualTotalLabel(po);
    case "variance": return purchaseVarianceLabel(po);
    case "charges": {
      const detail = purchaseHeaderCharges(po).filter(charge => Number(charge.amount) > 0)
        .map(charge => `${charge.description} ${purchaseMoney(charge.amount)}`).join(" · ");
      return <span title={detail || undefined}>{purchaseMoney(purchaseVariance(po.grandTotal, po.subtotal))}</span>;
    }
    case "actions": return <Button asChild size="sm" variant="outline"><Link to={detailPath}>Open</Link></Button>;
    default: return null;
  }
}

export default function PurchaseOrdersPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { activeOrgId, isAdminOrOwner } = useActiveOrganizationRole();
  const config = useTableColumnConfig("purchase_orders:" + activeOrgId + ":" + user?.id, columns);
  const [search, setSearch] = useState("");
  const [vendorId, setVendorId] = useState("all");
  const [status, setStatus] = useState("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [sort, setSort] = useState<{ id: string; descending: boolean } | null>(null);
  const { data: vendors = [] } = useVendors();
  const { data: pos = [], isLoading, isError, refetch } = usePurchaseOrders({
    search: search || undefined, vendorId: vendorId !== "all" ? vendorId : undefined, status: status !== "all" ? status : undefined,
  });
  const table = useRef<HTMLTableElement>(null);
  const sizing = useConfiguredColumnLayout(config, table);
  const visible = sizing.renderedColumns.filter(column => column.visible);
  const dataWidth = visible.reduce((sum, column) => sum + (column.width ?? 120), 0);
  const spareWidth = Math.max(0, sizing.viewportWidth - dataWidth);
  const columnCount = visible.length + 1;
  const rows = sort ? [...pos].sort((left, right) => {
    const a = sortValue(left, sort.id);
    const b = sortValue(right, sort.id);
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    const comparison = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
    return sort.descending ? -comparison : comparison;
  }) : pos;

  return <Page maxWidth="full">
    <PageHeader title="Purchase Orders" subtitle="Manage vendor orders and track deliveries" actions={
      <div className="flex flex-wrap gap-2">
        <ConfiguredColumnEditor {...sizing.editorProps} />
        {isAdminOrOwner && <Button onClick={() => navigate("/purchase-orders/new")}><Plus className="mr-2 h-4 w-4" />New PO</Button>}
      </div>
    } />
    <ContentLayout>
      <DataCard title="Filter Purchase Orders">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <TitanSearchInput aria-label="Search purchase orders" placeholder="Search…" value={search} onChange={event => setSearch(event.target.value)} />
          <Select value={vendorId} onValueChange={setVendorId}>
            <SelectTrigger aria-label="Filter by vendor"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">All vendors</SelectItem>{vendors.map(vendor => <SelectItem key={vendor.id} value={vendor.id}>{vendor.name}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger aria-label="Filter by status"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">All statuses</SelectItem>{statuses.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </DataCard>
      <TitanTableContainer>
        <TitanTable ref={table} className="table-fixed" style={{ width: dataWidth + spareWidth }}>
          <colgroup>{visible.map(column => <Fragment key={column.id}>
            {column.id === "actions" && <col style={{ width: spareWidth }} />}
            <col style={{ width: column.width }} />
          </Fragment>)}</colgroup>
          <TitanTableHeader><TitanTableRow>
            {visible.map(column => {
              const actions = column.id === "actions";
              return <Fragment key={column.id}>
                {actions && <th aria-hidden="true" />}
                <ConfiguredColumnHead label={columnHeading(column)} width={column.width}
                  sort={sort?.id === column.id ? sort.descending ? "desc" : "asc" : "none"}
                  onSort={actions ? undefined : () => setSort({ id: column.id, descending: sort?.id === column.id && !sort.descending })}
                  resize={(width, save) => sizing.resize(column.id, width, save)} resizeEdge={actions ? "left" : "right"}
                  className={actions ? "sticky right-0 z-20 bg-background" : undefined} />
              </Fragment>;
            })}
          </TitanTableRow></TitanTableHeader>
          <TitanTableBody>
            {isLoading && <TitanTableLoading colSpan={columnCount} message="Loading purchase orders…" />}
            {isError && <TitanTableEmpty colSpan={columnCount} message="Could not load purchase orders" action={<Button onClick={() => void refetch()}>Retry</Button>} />}
            {!isLoading && !isError && !rows.length && <TitanTableEmpty colSpan={columnCount} icon={<ClipboardList className="h-10 w-10" />} message="No purchase orders found" />}
            {rows.map(po => <Fragment key={po.id}>
              <TitanTableRow>
                {visible.map(column => <Fragment key={column.id}>
                  {column.id === "actions" && <td aria-hidden="true" />}
                  <ResizableTableCell columnId={column.id} className={column.id === "actions" ? "sticky right-0 z-10 bg-background [--resizable-table-gutter:0.25rem]" : undefined}>
                    {cellContent(po, column.id, expanded === po.id, () => setExpanded(expanded === po.id ? null : po.id))}
                  </ResizableTableCell>
                </Fragment>)}
              </TitanTableRow>
              {expanded === po.id && <ExpandedPurchaseOrder id={po.id} colSpan={columnCount} />}
            </Fragment>)}
          </TitanTableBody>
        </TitanTable>
      </TitanTableContainer>
    </ContentLayout>
  </Page>;
}
