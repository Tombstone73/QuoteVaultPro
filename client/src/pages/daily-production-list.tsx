import * as React from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowLeft, Calendar, Loader2, Printer } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Portal as TooltipPortal } from "@radix-ui/react-tooltip";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { OrderStatusPillSelector } from "@/components/OrderStatusPillSelector";
import { OrderDueDateField } from "@/features/quotes/editor/components/OrderDetailsFields";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import { useOrder, useUpdateOrder } from "@/hooks/useOrders";
import { ROUTES } from "@/config/routes";
import { apiFetchBlob, apiRequest } from "@/lib/queryClient";
import { formatOrderDate } from "@/lib/orderDate";
import { orderBusinessDatePart } from "@shared/orderBusinessDate";
import { dateOnlyDeadline, type OrderDeadline } from "@shared/orderDeadline";
import type { DailyProductionReport, DailyProductionReportRow } from "@shared/dailyProductionReport";

type View = "overview" | "roll" | "flatbed" | "fulfillment";

const dueLabel: Record<DailyProductionReportRow["dueState"], string> = {
  overdue: "OVERDUE",
  today: "DUE TODAY",
  tomorrow: "DUE TOMORROW",
  future: "FUTURE",
  none: "NO DUE DATE",
};

const destinationLabel: Record<DailyProductionReportRow["destination"], string> = {
  roll: "Roll",
  flatbed: "Flatbed",
  mixed: "Roll + Flatbed",
  unclassified: "Unclassified",
  none: "No production items",
};

const urgencyClass: Record<DailyProductionReportRow["dueState"], string> = {
  overdue: "bg-red-500/15",
  today: "bg-yellow-400/15",
  tomorrow: "bg-sky-500/15",
  future: "",
  none: "bg-muted/70",
};

function formatDueDate(value: string | null): string {
  const date = orderBusinessDatePart(value);
  return date ? formatOrderDate(date, "short") : "No due date";
}

function ReportDueCell({ row, editable, onEdit }: { row: DailyProductionReportRow; editable: boolean; onEdit: (trigger: HTMLButtonElement) => void }) {
  const date = orderBusinessDatePart(row.dueDate);
  const short = date ? date.slice(5, 7) + "/" + date.slice(8, 10) + "/" + date.slice(2, 4) : null;
  const detail = date ? formatDueDate(date) + " · " + dueLabel[row.dueState] : "Set due date for order " + row.orderNumber;
  return <>
    <div className="hidden print:block">
      <div className="font-medium">{formatDueDate(row.dueDate)}</div>
      <div className="mt-1 text-[11px] font-bold tracking-wide">{dueLabel[row.dueState]}</div>
    </div>
    {(editable || short) && <div className="print:hidden">
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild>
          {editable
            ? <button type="button" className="inline-flex h-7 items-center rounded-sm font-medium tabular-nums text-primary hover:underline"
                aria-label={date ? "Edit due date for order " + row.orderNumber + ", " + formatDueDate(date) : detail}
                onClick={event => onEdit(event.currentTarget)}>
              {short ?? <Calendar className="h-4 w-4" aria-hidden="true" />}
            </button>
            : <span tabIndex={0} className="inline-flex h-7 items-center rounded-sm font-medium tabular-nums">{short}</span>}
        </TooltipTrigger>
        <TooltipPortal>
          <div className="daily-production-no-print pointer-events-none"><TooltipContent>{detail}</TooltipContent></div>
        </TooltipPortal>
      </Tooltip>
    </div>}
  </>;
}

function ReportStatus({ row, editable, onSaved }: { row: DailyProductionReportRow; editable: boolean; onSaved: () => void }) {
  const badge = <span className="inline-flex max-w-[180px] items-center gap-2 rounded-full border bg-background px-2 py-1 text-xs font-medium text-foreground">
    <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-full border border-black/20 print:[print-color-adjust:exact]" style={{ backgroundColor: row.orderStatus.color }} />
    {row.orderStatus.label}
  </span>;
  if (!editable || row.status === "operationally_complete" || (row.orderState !== "open" && row.orderState !== "production_complete")) return badge;
  return <>
    <div className="hidden print:block">{badge}</div>
    <div className="print:hidden">
      <OrderStatusPillSelector orderId={row.orderId} currentState={row.orderState}
        currentPillId={row.statusPillId} currentPillValue={row.statusPillValue ?? row.orderStatus.label}
        ariaLabel={"Order status for order " + row.orderNumber} fallback={badge} onSaved={onSaved}
        className="h-7 w-full min-w-36 gap-1 whitespace-nowrap rounded-full px-2 py-0 text-xs [&>svg]:shrink-0" />
    </div>
  </>;
}

function ReportDueDateEditor({ row, close, onSaved, trigger }: {
  row: DailyProductionReportRow;
  close: () => void;
  onSaved: () => void;
  trigger: HTMLButtonElement;
}) {
  const order = useOrder(row.orderId);
  const save = useUpdateOrder(row.orderId, { suppressErrorToast: true });
  const [draft, setDraft] = React.useState<OrderDeadline | null>();
  const savedDate = orderBusinessDatePart(order.data?.dueDate);
  const deadline = draft !== undefined ? draft : order.data?.deadlineJson?.accepted ?? (savedDate ? dateOnlyDeadline(savedDate) : null);
  const loaded = Boolean(order.data) && (!order.isFetching || draft !== undefined);
  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) close(); }}>
    <DialogContent className="daily-production-no-print" onCloseAutoFocus={event => {
      event.preventDefault();
      if (trigger.isConnected) trigger.focus();
    }}>
      <DialogHeader>
        <DialogTitle>Production due date for order {row.orderNumber}</DialogTitle>
        <DialogDescription>{row.jobLabel ?? row.customerName}</DialogDescription>
      </DialogHeader>
      {order.isError && !order.data ? <p role="alert" className="text-sm text-destructive">{order.error.message}</p>
        : !loaded ? <p role="status" className="text-sm">Loading the saved due date…</p>
        : <fieldset disabled={save.isPending}>
          <OrderDueDateField id="report-production-due-date" value={deadline?.date ?? ""} onChange={() => {}}
            deadline={deadline} onDeadlineChange={value => { setDraft(value); if (save.isError) save.reset(); }}
            label="Production due date" />
        </fieldset>}
      {save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
      <DialogFooter>
        <Button variant="outline" onClick={close} disabled={save.isPending}>Cancel</Button>
        <Button onClick={() => {
          if (draft === undefined) return;
          save.mutate({ acceptedDeadline: draft }, { onSuccess: () => { onSaved(); close(); } });
        }} disabled={!loaded || draft === undefined || (draft?.kind === "time" && !draft.localTime) || save.isPending}>
          {save.isPending ? "Saving…" : "Save due date"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}


function ReportTable({ rows, title, conflictOrderIds = [], showProduction = true, emptyLabel = "No qualifying production items.",
  editable, onEditDueDate, onStatusSaved }: {
  rows: DailyProductionReportRow[];
  title: string;
  conflictOrderIds?: string[];
  showProduction?: boolean;
  emptyLabel?: string;
  editable: boolean;
  onEditDueDate: (row: DailyProductionReportRow, trigger: HTMLButtonElement) => void;
  onStatusSaved: () => void;
}) {
  return <section className={title ? "daily-production-section mt-6" : "daily-production-section"}>
    {title ? <h2 className="mb-3 text-lg font-semibold">{title}</h2> : null}
    <div className="daily-production-table-wrap overflow-x-auto rounded-lg border">
      <table className="w-full min-w-[900px] text-left text-sm">
        <thead className="bg-muted/60 text-xs uppercase tracking-wide text-muted-foreground"><tr>
          <th scope="col" aria-label="Check off" className="w-10 px-3 py-3 font-semibold" /><th className="daily-production-due px-3 py-3 font-semibold">Due</th><th className="px-3 py-3 font-semibold">Order</th><th className="daily-production-status px-3 py-3 font-semibold">Status</th><th className="px-3 py-3 font-semibold">Customer</th><th className="daily-production-job px-3 py-3 font-semibold">PO / Job</th><th className="px-3 py-3 text-right font-semibold">Qty</th>{showProduction ? <th className="px-3 py-3 font-semibold">Roll / Flatbed</th> : null}<th className="px-3 py-3 font-semibold">Fulfillment</th>
        </tr></thead>
        <tbody>{rows.length ? rows.map((row) => <tr key={`${title ?? "overview"}-${row.orderId}`} data-due-state={row.dueState} className={`daily-production-report-row break-inside-avoid border-t align-top ${urgencyClass[row.dueState]}`}>
          <td className="w-10 px-3 py-3 text-center align-middle"><span aria-hidden="true" className="daily-production-checkoff inline-block h-4 w-4 border border-solid border-black print:[-webkit-print-color-adjust:exact] print:[print-color-adjust:exact]" /></td>
          <td className="daily-production-due px-3 py-3"><ReportDueCell row={row} editable={editable} onEdit={trigger => onEditDueDate(row, trigger)} /></td>
          <td className="px-3 py-3 font-medium tabular-nums"><Link className="text-primary hover:underline" to={ROUTES.orders.detail(row.orderId)}>{row.orderNumber}</Link></td>
          <td className="daily-production-status px-3 py-3"><ReportStatus row={row} editable={editable} onSaved={onStatusSaved} />{conflictOrderIds.includes(row.orderId) ? <span className="mt-1 block font-semibold text-amber-800 dark:text-amber-200">Production conflict</span> : null}</td>
          <td className="break-words px-3 py-3">{row.customerId ? <Link className="text-primary hover:underline" to={ROUTES.customers.detail(row.customerId)}>{row.customerName}</Link> : row.customerName}</td>
          <td className="break-words px-3 py-3 text-muted-foreground">{[row.jobLabel, row.poNumber].filter(Boolean).join(" · ") || "—"}</td><td className="px-3 py-3 text-right font-medium tabular-nums">{row.quantity}</td>
          {showProduction ? <td className="px-3 py-3">{destinationLabel[row.destination]}</td> : null}<td className="px-3 py-3">{row.fulfillment}</td>
        </tr>) : <tr><td colSpan={showProduction ? 9 : 8} className="px-3 py-8 text-center text-muted-foreground">{emptyLabel}</td></tr>}</tbody>
      </table>
    </div>
  </section>;
}

export default function DailyProductionListPage() {
  const [view, setView] = React.useState<View>("overview");
  const queryClient = useQueryClient();
  const { activeOrgId } = useActiveOrganizationRole();
  const reportKey = ["/api/reports/daily-production", activeOrgId];
  const reportQuery = useQuery({
    queryKey: reportKey,
    enabled: Boolean(activeOrgId),
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const response = await apiRequest("GET", "/api/reports/daily-production", undefined, { signal });
      return await response.json() as { data: DailyProductionReport; canEditOrderFields?: boolean };
    },
  });
  const report = reportQuery.data?.data;
  const [dateEditor, setDateEditor] = React.useState<{ orgId: string | null | undefined; row: DailyProductionReportRow; trigger: HTMLButtonElement }>();
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: reportKey }); };
  const editing = {
    editable: reportQuery.data?.canEditOrderFields === true,
    onEditDueDate: (row: DailyProductionReportRow, trigger: HTMLButtonElement) => setDateEditor({ orgId: activeOrgId, row, trigger }),
    onStatusSaved: refresh,
  };
  const [pdfError, setPdfError] = React.useState<string | null>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = React.useState(false);

  const openPdf = async () => {
    setIsGeneratingPdf(true);
    setPdfError(null);
    const pdfWindow = window.open("", "_blank");
    try {
      const blob = await apiFetchBlob(`/api/reports/daily-production/pdf?view=${view}`, { method: "GET" });
      const objectUrl = URL.createObjectURL(blob);
      if (pdfWindow) {
        pdfWindow.location.replace(objectUrl);
      } else {
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = "daily-production-report.pdf";
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch (reason) {
      pdfWindow?.close();
      setPdfError(reason instanceof Error ? reason.message : "Could not generate the Daily Production List PDF.");
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  if (!report && reportQuery.isError) return <main className="mx-auto max-w-6xl p-4 sm:p-6"><div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">{reportQuery.error.message}</div></main>;
  if (!report) return <main className="mx-auto max-w-6xl p-4 sm:p-6"><p className="text-sm text-muted-foreground">Loading Daily Production List…</p></main>;

  return <main className="daily-production-report mx-auto max-w-6xl p-4 sm:p-6">
    <style>{`@media screen {
      .daily-production-report { max-width: none; }
      .daily-production-report th, .daily-production-report td { padding-block: .375rem; vertical-align: middle; }
      .daily-production-due, .daily-production-status { white-space: nowrap; }
      .daily-production-due { width: 1%; }
      .daily-production-status { width: 10.5rem; }
      .daily-production-job { width: 26%; }
    }
    @media print {
      .daily-production-no-print { display: none !important; }
      .daily-production-table-wrap { overflow: visible; }
      .daily-production-report table { min-width: 0; }
      .daily-production-report-row { break-inside: avoid; page-break-inside: avoid; }
      .daily-production-checkoff { border-color: #000 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }`}</style>
    <div className="daily-production-no-print mb-5"><Button asChild variant="ghost" size="sm"><Link to={ROUTES.reports}><ArrowLeft className="mr-2 h-4 w-4" />Reports</Link></Button></div>
    <header className="border-b pb-5"><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-sm font-semibold tracking-wide text-primary">{report.organizationName}</p><h1 className="mt-1 text-2xl font-bold tracking-tight">OPEN PRODUCTION REPORT</h1><p className="mt-1 text-sm text-muted-foreground">Daily Production List · As of {formatDueDate(report.asOf)}</p></div><Button className="daily-production-no-print" onClick={() => void openPdf()} disabled={isGeneratingPdf}>{isGeneratingPdf ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Printer className="mr-2 h-4 w-4" />}{isGeneratingPdf ? "Generating PDF…" : "Print / PDF"}</Button></div></header>
    {reportQuery.isRefetchError && <div role="alert" className="daily-production-no-print mt-4 text-sm text-destructive">
      Could not refresh the saved report. <Button variant="link" onClick={refresh}>Retry report refresh</Button>
    </div>}
    {pdfError ? <div role="alert" className="mt-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">{pdfError}</div> : null}
    {view === "overview" ? <section className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">{[
      ["Open Jobs", report.summary.open, ""], ["Due Today", report.summary.dueToday, "bg-yellow-400/15"], ["Due Tomorrow", report.summary.dueTomorrow, "bg-sky-500/15"], ["Overdue", report.summary.overdue, "bg-red-500/15"], ["No Due Date", report.summary.noDueDate, "bg-muted/70"],
    ].map(([label, value, className]) => <div key={String(label)} className={`rounded-lg border bg-card p-4 ${className}`}><div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div><div className="mt-1 text-2xl font-bold tabular-nums">{value}</div></div>)}</section> : null}
    {view === "overview" && report.diagnostics.unclassifiedProductionLines > 0 ? <div className="mt-4 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"><AlertCircle className="h-4 w-4 shrink-0 text-amber-600" /><span>{report.diagnostics.unclassifiedProductionLines} production line{report.diagnostics.unclassifiedProductionLines === 1 ? " is" : "s are"} not routed to Roll or Flatbed. They remain visible in Overview as Unclassified.</span></div> : null}
    {view === "overview" && report.diagnostics.completedOrdersWithOutstandingProduction > 0 ? <div role="alert" className="mt-4 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"><AlertCircle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-200" /><span>{report.diagnostics.completedOrdersWithOutstandingProduction} operationally complete Order{report.diagnostics.completedOrdersWithOutstandingProduction === 1 ? ' has' : 's have'} unresolved production obligations. Review the flagged Orders below.</span></div> : null}
    <div className="daily-production-no-print mt-6 inline-flex flex-wrap rounded-lg border bg-card p-1"><Button size="sm" aria-pressed={view === "overview"} variant={view === "overview" ? "default" : "ghost"} onClick={() => setView("overview")}>Overview</Button><Button size="sm" aria-pressed={view === "roll"} variant={view === "roll" ? "default" : "ghost"} onClick={() => setView("roll")}>Roll Printing</Button><Button size="sm" aria-pressed={view === "flatbed"} variant={view === "flatbed" ? "default" : "ghost"} onClick={() => setView("flatbed")}>Flatbed Printing</Button><Button size="sm" aria-pressed={view === "fulfillment"} variant={view === "fulfillment" ? "default" : "ghost"} onClick={() => setView("fulfillment")}>Fulfillment</Button></div>
    {view === "overview" ? <ReportTable {...editing} title="Overview" rows={report.overview} conflictOrderIds={report.diagnostics.completedOrderConflictIds} /> : null}
    {view === "roll" ? <ReportTable {...editing} title="Roll Printing" rows={report.roll} conflictOrderIds={report.diagnostics.completedOrderConflictIds} showProduction={false} /> : null}
    {view === "flatbed" ? <ReportTable {...editing} title="Flatbed Printing" rows={report.flatbed} conflictOrderIds={report.diagnostics.completedOrderConflictIds} showProduction={false} /> : null}
    {view === "fulfillment" ? <ReportTable {...editing} title="Fulfillment" rows={report.fulfillment} showProduction={false} emptyLabel="No outstanding fulfillment items." /> : null}
    {dateEditor && dateEditor.orgId === activeOrgId && editing.editable && <ReportDueDateEditor key={dateEditor.row.orderId} {...dateEditor}
      close={() => setDateEditor(undefined)} onSaved={refresh} />}
  </main>;
}
