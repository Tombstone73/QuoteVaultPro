import { readFileSync } from "node:fs";
import { canTakePaymentFromInvoiceList, getInvoiceListSelectionKind, getInvoiceListTakePaymentPath } from "@/lib/invoiceListPayment";
import type { InvoiceListItem } from "@/hooks/useInvoices";

const invoicesPageSource = readFileSync("client/src/pages/invoices.tsx", "utf8");
const queueDialogSource = readFileSync("client/src/components/invoices/InvoiceEmailQueueDialog.tsx", "utf8");
const invoiceHooksSource = readFileSync("client/src/hooks/useInvoices.ts", "utf8");

const invoice = (overrides: Partial<InvoiceListItem> = {}): InvoiceListItem => ({
  id: "invoice-1",
  invoiceNumber: "INV-1001",
  status: "sent",
  total: "125.00",
  amountPaid: "25.00",
  balanceDue: "100.00",
  displayRemaining: 100,
  displayTotal: 125,
  displayPaid: 25,
  emailStatus: "sent_current",
  customerName: "Acme Signs",
  companyName: "Acme Signs",
  contactName: null,
  contactEmail: null,
  orderNumber: null,
  orderName: null,
  jobName: null,
  purchaseOrderNumber: null,
  lastSentAt: null,
  lastInvoiceEmailRecipient: null,
  emailDeliveryStatus: null,
  emailDeliveryFailureReason: null,
  emailDeliveryUpdatedAt: null,
  reminderStatus: "not_due",
  lastReminderSentAt: null,
  lastReminderRecipient: null,
  nextReminderDueAt: null,
  ...overrides,
} as InvoiceListItem);

describe("Invoices List payment entry point", () => {
  it("uses server paging metadata and server-filtered summary facts instead of the visible rows", () => {
    expect(invoicesPageSource).toContain("page,");
    expect(invoicesPageSource).toContain("pageSize,");
    expect(invoicesPageSource).toContain("summary.totalOutstandingCents");
    expect(invoicesPageSource).toContain("summary.paidThisMonthCents");
    expect(invoicesPageSource).toContain("summary?.totalInvoices");
    expect(invoicesPageSource).toContain("of ${totalCount} invoices");
    expect(invoicesPageSource).not.toContain("value={filteredInvoices.length}");
    expect(invoicesPageSource).toContain('invoice-pagination-${position}');
    expect(invoicesPageSource).toContain('renderPaginationControls("top")');
    expect(invoicesPageSource).toContain('renderPagination("bottom")');
    expect(invoicesPageSource).toContain('data-testid="invoice-toolbar"');
    expect(invoicesPageSource).toContain('data-testid="invoice-pagination-top"');
  });

  it("keeps compact backlog filters server-driven, URL-persistent, and individually clearable", () => {
    expect(invoicesPageSource).toContain("Column filters");
    expect(invoicesPageSource).toContain("Customer / Company");
    expect(invoicesPageSource).toContain("CustomerMultiSelect");
    expect(invoicesPageSource).toContain("Send Status");
    expect(invoicesPageSource).toContain("Never Sent");
    expect(invoicesPageSource).toContain("Updated After Sent");
    expect(invoicesPageSource).toContain("All Dates");
    expect(invoicesPageSource).toContain("Custom Range");
    expect(invoicesPageSource).toContain("useSearchParams");
    expect(invoicesPageSource).toContain("parseInvoiceListUrlState");
    expect(invoicesPageSource).toContain("clearActiveFilter");
    expect(invoicesPageSource).toContain("clearAllFilters");
    expect(invoicesPageSource).toContain("setColumnFilter");
    expect(invoicesPageSource).toContain("...columnFilters");
    expect(invoiceHooksSource).toContain("sendStatus");
    expect(invoicesPageSource).toContain("Exclude Customers");
    expect(invoicesPageSource).toContain("Production Complete");
    expect(invoicesPageSource).toContain("Fulfillment Complete");
    expect(invoiceHooksSource).toContain("excludeCustomerId");
    expect(invoiceHooksSource).toContain("jobStatus");
    expect(invoicesPageSource).toContain("Paid / Historical");
    expect(invoicesPageSource).toContain("Canceled");
    expect(invoicesPageSource).toContain("InvoiceCategoricalFilter");
    expect(invoicesPageSource).toContain("INVOICE_STATUS_OPTIONS");
    expect(invoicesPageSource).toContain("ACCOUNTING_APPROVAL_OPTIONS");
    expect(invoicesPageSource).toContain("Approved + Unsent");
    expect(invoicesPageSource).toContain("INVOICE_BUILTIN_PRESETS");
    expect(invoicesPageSource).toContain('accountingApproval: "approved", sendStatus: "never_sent"');
    expect(invoicesPageSource).toContain("updated_after_sent");
    expect(invoicesPageSource).toContain("includePaidHistorical");
    expect(invoiceHooksSource).toContain("includePaidHistorical");
    expect(invoicesPageSource).toContain("includeCanceled");
    expect(invoiceHooksSource).toContain("includeCanceled");
    expect(invoicesPageSource).toContain("Ready to Finalize");
    const readyToFinalize = invoicesPageSource.slice(invoicesPageSource.indexOf('id: "ready_to_finalize"'), invoicesPageSource.indexOf('id: "approved_unsent"'));
    expect(readyToFinalize).toContain('jobStatus: READY_TO_FINALIZE_JOB_STATUSES.join(",")');
    expect(readyToFinalize).toContain('sendStatus: READY_TO_FINALIZE_SEND_STATUS');
    expect(readyToFinalize).not.toContain("accountingApproval");
  });

  it("uses the selected-invoice workflow to manually mark invoices sent without invoking email delivery", () => {
    expect(invoicesPageSource).toContain("setMarkSelectedSentOpen(true)");
    expect(invoicesPageSource).toContain("Mark invoices as sent?");
    expect(invoicesPageSource).toContain("This will mark {selectedCount} selected invoice");
    expect(invoicesPageSource).toContain("confirmBulkMarkSent");
    expect(invoicesPageSource).toContain("useBulkMarkInvoicesSent");
    expect(invoiceHooksSource).toContain("/api/invoices/mark-sent/bulk");
    expect(invoiceHooksSource).toContain("Select at least one invoice to mark as sent");
  });

  it("uses a separate persisted Global Invoice column layout with required Invoice and Actions columns", () => {
    expect(invoicesPageSource).toContain("GLOBAL_INVOICE_COLUMNS");
    expect(invoicesPageSource).toContain("global_invoices:org_");
    expect(invoicesPageSource).toContain("<ConfiguredColumnEditor {...sizing.editorProps}");
    expect(invoicesPageSource).toContain("onReset={resetTable}");
    expect(invoicesPageSource).toContain('id: "invoiceNumber"');
    expect(invoicesPageSource).toContain('id: "actions"');
    expect(invoicesPageSource).toContain("dataColumns.map(renderInvoiceHead)");
    expect(invoicesPageSource).toContain("renderInvoiceHead(actionsColumn)");
  });

  it("renders compact accounting approval labels in the Global Invoices table", () => {
    expect(invoicesPageSource).toContain('<StatusPill variant="info">Approved</StatusPill>');
    expect(invoicesPageSource).toContain('>Not Approved</StatusPill>');
  });

  it("routes every visible data header through the canonical server-sort state", () => {
    ["customer", "contact", "jobName", "purchaseOrderNumber", "orderNumber", "invoiceNumber", "issueDate", "dueDate", "status", "approval", "jobStatus", "lastSentAt", "total", "paid", "balance"].forEach((key) => {
      expect(invoicesPageSource).toContain(`id: "${key}"`);
    });
    expect(invoicesPageSource).toContain("default: return renderSortableHead(column)");
    expect(invoicesPageSource).toContain("handleSort(column.id as InvoiceSortKey)");
    expect(invoicesPageSource).toContain('sort={sortKey === column.id ? sortDir : "none"}');
  });

  it("places a direct Columns button in the toolbar and uses configured widths for the active table", () => {
    const toolbar = invoicesPageSource.slice(invoicesPageSource.indexOf('data-testid="invoice-toolbar"'), invoicesPageSource.indexOf('        {/* Invoices Table */}'));
    expect(toolbar).toContain('testId="invoice-columns-open"');
    expect(toolbar).toContain('<ConfiguredColumnEditor');
    expect(invoicesPageSource).toContain('style={{ width: tableWidth, tableLayout: "fixed" }}');
    expect(invoicesPageSource).toContain('dataColumns.map((column) => <col key={column.id} style={{ width: column.width ?? 120 }} />)');
    expect(invoicesPageSource).toContain('<col style={{ width: spareWidth }} /><col style={{ width: actionsWidth }} />');
    expect(invoicesPageSource).toContain("useInvoiceTableWidths(renderedColumns, sizing.resize)");
    expect(invoicesPageSource).not.toContain("InvoiceColumnWidthInput");
    expect(invoicesPageSource).not.toContain('{false && <>');
  });

  it("keeps user-scoped sticky sorting and structured filters while allowing explicit URL state to win", () => {
    expect(invoicesPageSource).toContain("readPersistedInvoiceListPreferences");
    expect(invoicesPageSource).toContain("persistInvoiceListPreferences");
    expect(invoicesPageSource).toContain("hasExplicitInvoiceListFilters");
    expect(invoicesPageSource).toContain("Sticky Sorting &amp; Filters");
    expect(invoicesPageSource).toContain("stickySortingAndFilters");
    expect(invoicesPageSource).toContain("hasExplicitSort ? listState.sortKey : preferences.sortKey");
    expect(invoicesPageSource).toContain("hasExplicitSort ? listState.sortDir : preferences.sortDir");
    expect(invoicesPageSource).toContain("pageSize: searchParams.has(\"pageSize\") ? listState.pageSize : preferences.pageSize");
    expect(invoicesPageSource).toContain("Reset Sort");
    expect(invoicesPageSource).toContain("clearAllFilters");
  });

  it("keeps active filter chips inside the wrapping Invoice toolbar without reserving a separate filter strip", () => {
    expect(invoicesPageSource).toContain('data-testid="invoice-active-filter-chips"');
    const filters = invoicesPageSource.slice(invoicesPageSource.indexOf('data-testid="invoice-filter-toolbar"'), invoicesPageSource.indexOf('        {/* Invoices Table */}'));
    expect(filters).toContain('aria-label="Active invoice column filters"');
    expect(filters).toContain('className="flex flex-wrap items-center gap-2"');
    expect(filters).toContain('renderPaginationControls("top")');
    expect(filters).not.toContain('renderPageSize("top")');
    expect(invoicesPageSource).toContain('onClick={() => clearActiveFilter(key)}');
    expect(invoicesPageSource).toContain('onClick={clearAllFilters}>Clear all</Button>');
    expect(invoicesPageSource).not.toContain('border-t border-titan-border-subtle px-3 pb-3 pt-2');
  });

  it("keeps bulk actions contextual and makes preset labels Custom after any manual search change", () => {
    expect(invoicesPageSource).toContain("<InvoiceBulkActions selectedCount={selectedCount}");
    expect(invoicesPageSource).toContain("normalizeInvoiceListSearchQuery(search)");
    expect(invoicesPageSource).toContain('activePresetLabel = activeBuiltinPreset?.label || activeSavedView?.name || "Custom"');
  });

  it("uses dialog-consistent confirmation for saved-view rename and deletion", () => {
    expect(invoicesPageSource).toContain("Rename Invoice view");
    expect(invoicesPageSource).toContain("Delete saved Invoice view?");
    expect(invoicesPageSource).not.toContain("window.prompt");
    expect(invoicesPageSource).toContain("setDeletingSavedView(view)");
  });

  it("keeps the global filter popover within Radix's available viewport height", () => {
    expect(invoicesPageSource).toContain("--radix-popover-content-available-height");
    expect(invoicesPageSource).toContain("overflow-y-auto overscroll-contain");
    expect(invoicesPageSource).toContain("collisionPadding={16}");
  });

  it("keeps the hardened summary and pagination contract instead of rendering fallback zero totals", () => {
    expect(invoiceHooksSource).toContain("if (!data.summary || !data.pagination)");
    expect(invoiceHooksSource).toContain("Invoice dashboard data is unavailable");
    expect(invoicesPageSource).not.toContain("summary ||");
    expect(invoicesPageSource).not.toContain("value={filteredInvoices.length}");
  });

  it("uses the configured API origin for both invoice-list reads", () => {
    const listHooks = invoiceHooksSource.slice(
      invoiceHooksSource.indexOf("export function useInvoices("),
      invoiceHooksSource.indexOf("// Get invoice detail"),
    );
    expect(invoiceHooksSource).toContain("import { apiFetch, apiRequest }");
    expect(listHooks).toContain("apiFetch(`/api/invoices?${params}`)");
    expect(listHooks).not.toContain("fetch(`/api/invoices?${params}`");
  });

  it("routes every invoice and payment operation through the canonical API client", () => {
    expect(invoiceHooksSource).not.toMatch(/\bfetch\(\s*[`'"]\/api\//);
    expect(invoiceHooksSource).toContain("apiFetch(`/api/invoices/${id}/send`");
    expect(invoiceHooksSource).toContain("apiFetch('/api/payments'");
    expect(invoiceHooksSource).toContain("apiRequest(");
  });

  it("uses a compact, responsive totals strip and toolbar", () => {
    expect(invoicesPageSource).toContain("showTotals &&");
    expect(invoicesPageSource).toContain('data-testid="invoice-summary-strip"');
    expect(invoicesPageSource).toContain("getInvoiceTotalsVisible");
    expect(invoicesPageSource).toContain("setInvoiceTotalsVisible");
    expect(invoicesPageSource).toContain("flex flex-wrap items-center gap-2");
    expect(invoicesPageSource).toContain('containerClassName="min-w-0 flex-1 basis-56"');
    expect(invoicesPageSource).toContain('<h1 className="sr-only">Invoices</h1>');
    expect(invoicesPageSource).not.toContain("Manage invoices and payments");
    const toolbar = invoicesPageSource.slice(invoicesPageSource.indexOf('data-testid="invoice-toolbar"'), invoicesPageSource.indexOf('data-testid="invoice-summary-strip"'));
    expect(toolbar).toContain('renderPageSize("top")');
    expect(toolbar.indexOf('data-testid="invoice-email-queue-open"')).toBeLessThan(toolbar.indexOf('testId="invoice-columns-open"'));
    expect(toolbar.indexOf('testId="invoice-columns-open"')).toBeLessThan(toolbar.indexOf("Create from Order"));
  });

  it("keeps bulk selection explicit across page navigation", () => {
    expect(invoicesPageSource).toContain("selectedInvoiceIds");
    expect(invoicesPageSource).toContain("Select all eligible visible invoices");
    expect(invoicesPageSource).toContain("setPage((current) => Math.min(totalPages, current + 1))");
    expect(invoicesPageSource).not.toContain("setSelectedInvoices(new Map())\n              setPage");
  });

  it("uses a current-visible-row range helper without changing bulk selection authority", () => {
    expect(invoicesPageSource).toContain("getVisibleRowRangeIds");
    expect(invoicesPageSource).toContain("invoiceSelectionAnchorRef");
    expect(invoicesPageSource).toContain("invoiceSelectionScope");
    expect(invoicesPageSource).toContain("onClickCapture");
    expect(invoicesPageSource).toContain("toggleAllVisible");
  });

  it("shows the Take Payment action for an eligible invoice", () => {
    expect(canTakePaymentFromInvoiceList(invoice())).toBe(true);
    expect(invoicesPageSource).toContain("Take Payment");
  });

  it.each(["quickbooks", "csv"])("limits approved %s imports to authorized payment selection", (importSource) => {
    const imported = invoice({
      importSource, customerId: "customer-1", externalAccountingId: "source-1", totalCents: 12500,
      historicalArState: "historical_open_ar_reconciled", historicalArSourceBalanceCents: 10000,
      historicalArApprovedAt: new Date("2026-12-17T12:00:00Z"), historicalArApprovedByUserId: "approver-1",
      historicalArApprovalEvidence: { sourceInvoiceId: "source-1", customerId: "customer-1", sourceStatus: "open",
        sourceDate: "2026-09-09", paymentEvidence: "verified_balance", originalCents: 12500, remainingCents: 10000 },
    });
    expect(canTakePaymentFromInvoiceList(imported)).toBe(true);
    expect(getInvoiceListSelectionKind(imported, true)).toBe("payment");
    expect(getInvoiceListSelectionKind(imported, false)).toBeNull();
    expect(getInvoiceListSelectionKind(invoice(), false)).toBe("document");
    for (const ineligible of [
      { ...imported, isHistorical: true },
      { ...imported, historicalArApprovedAt: null },
      { ...imported, status: "draft" },
      { ...imported, displayRemaining: 0 },
    ] as InvoiceListItem[]) {
      expect(canTakePaymentFromInvoiceList(ineligible)).toBe(false);
      expect(getInvoiceListSelectionKind(ineligible, true)).toBeNull();
    }
    expect(invoicesPageSource).toContain("paymentOnlySelection && bulkPermissions");
    expect(invoicesPageSource).toContain("permissions={selectionPermissions}");
  });

  it("routes Take Payment to the canonical invoice detail workflow", () => {
    expect(getInvoiceListTakePaymentPath("invoice-123")).toBe("/invoices/invoice-123?takePayment=1");
    expect(invoicesPageSource).toContain("navigate(getInvoiceListTakePaymentPath(invoice.id))");
  });

  it("reopens Take Payment after a refund even when historical status remains paid", () => {
    expect(canTakePaymentFromInvoiceList(invoice({ status: "paid", displayRemaining: 100, balanceDue: "100.00" }))).toBe(true);
  });

  it("links a linked Order number through the shared canonical Order Detail helper", () => {
    expect(invoicesPageSource).toContain('import { OrderNumberLink }');
    expect(invoicesPageSource).toContain('<OrderNumberLink orderId={invoice.orderId} orderNumber={invoice.orderNumber} />');
    expect(invoicesPageSource).toContain('to={`/invoices/${invoice.id}`}');
  });

  it("uses compact accessible quick actions and opens the canonical direct-send dialog", () => {
    expect(invoicesPageSource).toContain("handleQuickSend(invoice)");
    expect(invoicesPageSource).toContain("InvoiceEmailSendDialog");
    expect(invoicesPageSource).toContain("setQuickSendInvoice");
    expect(invoicesPageSource).toContain("getInvoiceEmailActionState");
    expect(invoicesPageSource).toContain("renderInvoiceEmailButton(invoice)");
    expect(invoicesPageSource).toContain("Take Payment</TooltipContent>");
    expect(invoicesPageSource).toContain("View Invoice</TooltipContent>");
    expect(invoicesPageSource).toContain("CloseJobOverrideDialog");
    expect(invoicesPageSource).toContain("CloseJobOverrideAction");
    expect(invoicesPageSource).toContain('label="Close Job"');
    expect(invoicesPageSource).toContain('minWidth: 220');
    expect(invoicesPageSource).not.toContain('min-w-[310px]');
    expect(invoicesPageSource).not.toContain('flex min-w-max flex-wrap items-center justify-start gap-1');
    expect(invoicesPageSource).toContain(">$</Button>");
    expect(invoicesPageSource).toContain("Invoice ${invoice.invoiceNumber} email is ${action.label.toLowerCase()}");
    expect(invoicesPageSource).toContain('!isAdminOrOwner || String(invoice.importSource || "").toLowerCase() === "quickbooks"');
    expect(invoicesPageSource).not.toContain("getInvoiceListSendPath");
  });

  it("uses the canonical accounting-approval mutation for a compact inline approval control", () => {
    expect(invoicesPageSource).toContain('id: "approval", label: "Approval"');
    expect(invoicesPageSource).toContain('case "approval": return <ResizableTableCell');
    expect(invoicesPageSource).toContain("const handleApproveInvoice = async (invoice: InvoiceListItem)");
    expect(invoicesPageSource).toContain("await approveInvoices.mutateAsync([invoice.id])");
    expect(invoicesPageSource).toContain("if (approveInvoices.isPending) return");
    expect(invoicesPageSource).toContain("aria-label={`Approve invoice ${invoice.invoiceNumber} for accounting`}");
    expect(invoicesPageSource).toContain('approvingInvoiceId === invoice.id && approveInvoices.isPending ? "Approving…" : "Approve"');
    expect(invoicesPageSource).toContain("<StatusPill variant=\"info\">Approved</StatusPill>");
    expect(invoicesPageSource).toContain('isAdminOrOwner ? <Button');
    expect(invoicesPageSource).toMatch(/event\.stopPropagation\(\);\s+void handleApproveInvoice\(invoice\);/);
  });

  it("keeps Job Status and all primary backlog-cleanup actions directly visible per row", () => {
    expect(invoicesPageSource).toContain('id: "jobStatus", label: "Job Status"');
    expect(invoicesPageSource).toContain('getOrderJobStatus(invoice)');
    expect(invoicesPageSource).toContain('CloseJobOverrideAction');
    expect(invoicesPageSource).toContain("renderInvoiceEmailButton(invoice)");
    expect(invoicesPageSource).toContain('DropdownMenu');
  });

  it("detects an uncertain delivery before opening the normal direct-send dialog", () => {
    const quickSend = invoicesPageSource.slice(invoicesPageSource.indexOf("const handleQuickSend"), invoicesPageSource.indexOf("const confirmVerifiedNotSent"));
    expect(quickSend).toContain("invoice.emailDeliveryStatus === 'needs_review'");
    expect(quickSend).toContain("setNeedsReviewPromptJob");
    expect(quickSend).toContain("setQuickSendInvoice");
  });

  it("keeps queued, sending, retrying, and failed delivery states distinct from Last Sent", () => {
    expect(invoicesPageSource).toContain('queued: { label: "Waiting"');
    expect(invoicesPageSource).toContain('processing: { label: "Sending"');
    expect(invoicesPageSource).toContain('retrying: { label: "Retrying"');
    expect(invoicesPageSource).toContain('failed: { label: "Delivery Failed"');
    expect(invoicesPageSource).toContain('needs_review: { label: "Needs Review"');
    expect(invoicesPageSource).toContain("emailDeliveryFailureReason");
    expect(invoicesPageSource).toContain("invoice.lastSentAt && <div>{formatDate(invoice.lastSentAt)}</div>");
    expect(invoiceHooksSource).toContain("refetchInterval");
    expect(invoiceHooksSource).toContain('"queued", "processing", "retrying"');
  });

  it("provides a bounded, polling email queue with an explicit needs-review resolution flow", () => {
    expect(queueDialogSource).toContain("Email &amp; Notification Queue");
    expect(invoicesPageSource).toContain("invoice-email-queue-open");
    expect(queueDialogSource).toContain("Waiting / Sending");
    expect(queueDialogSource).toContain("Problems");
    expect(queueDialogSource).toContain("Delivery outcome uncertain. Retry blocked until reviewed.");
    expect(queueDialogSource).toContain("Terminal failure; a new send request is required.");
    expect(queueDialogSource).toContain(">Review</Button>");
    expect(invoicesPageSource).toContain("Retry through Queue");
    expect(invoicesPageSource).toContain("I verified this email was not sent");
    expect(invoicesPageSource).toContain("Keep Blocked");
    expect(invoicesPageSource).toContain("Previous delivery needs review");
    expect(queueDialogSource).toContain("Recovering");
    expect(invoicesPageSource).toContain("navigate(`/invoices/${id}`)");
    expect(invoicesPageSource).not.toContain("Retry email");
    expect(invoiceHooksSource).toContain("useInvoiceEmailQueue");
    expect(invoiceHooksSource).toContain("email-queue?view=");
    expect(invoiceHooksSource).toContain("useResolveInvoiceEmailDeliveryReview");
  });

  it("shows Take Payment for a live draft balance, but not void or zero-balance invoices", () => {
    expect(canTakePaymentFromInvoiceList(invoice({ status: "void" }))).toBe(false);
    expect(canTakePaymentFromInvoiceList(invoice({ status: "draft" }))).toBe(true);
    expect(canTakePaymentFromInvoiceList(invoice({ status: "paid", displayRemaining: 0, balanceDue: "0.00" }))).toBe(false);
  });

  it("no longer renders the legacy Record Payment dialog", () => {
    expect(invoicesPageSource).not.toContain("Record Payment");
    expect(invoicesPageSource).not.toContain("payment-amount");
    expect(invoicesPageSource).not.toContain("payment-method");
  });

  it("does not call the manual payment mutation directly from the Invoice List", () => {
    expect(invoicesPageSource).not.toContain("useRecordManualInvoicePayment");
    expect(invoicesPageSource).not.toContain("recordManualPayment");
    expect(invoicesPageSource).not.toContain("submitPayment");
    expect(invoicesPageSource).not.toContain("openPaymentDialog");
  });
});
