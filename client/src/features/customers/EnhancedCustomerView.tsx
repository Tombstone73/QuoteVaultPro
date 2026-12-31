import { ConfiguredColumnHead, configuredTableClassName } from "@/components/titan/ConfiguredTableColumns";
import { ConfiguredColumnEditor, columnHeading, useConfiguredColumnLayout } from "@/components/titan/ConfiguredColumnEditor";
import { useWorkspaceTitle } from "@/features/workspaces/WorkspaceTitle";
import { WorkspaceLabel, WorkspaceLink } from "@/contexts/WorkspaceContext";
import { PortalRoleDialog } from './PortalRoleDialog';
import { isPortalRole } from '@shared/portalPermissions';
import { useWorkspaceLocation as useLocation, useWorkspaceNavigate as useNavigate } from "@/contexts/WorkspaceContext";
import { useState, useMemo, useEffect, useRef, type ReactNode } from "react";
import { formatInvoiceDocumentDate } from "@/lib/invoiceDocumentDate";

import { formatDistanceToNow, format } from "date-fns";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import CustomerForm, { type CustomerFormSection } from "@/components/customer-form";
import { CustomerDetailDisclosure } from "./CustomerDetailDisclosure";
import { CustomerCompanySections } from "./CustomerCompanySections";
import ContactForm from "@/components/contact-form";
import { CustomerIdentityBlock } from "./CustomerIdentityBlock";
import { CustomerActionsMenu } from "./CustomerActionsMenu";
import TransactionsTab from "./TransactionsTab";
import CurrentCustomerStatement from "./CurrentCustomerStatement";
import {
  Building2,
  Mail,
  Phone,
  MapPin,
  FolderOpen,
  TrendingUp,
  TrendingDown,
  Calendar,
  DollarSign,
  Clock,
  Star,
  Briefcase,
  AlertTriangle,
  FileText,
  ShoppingCart,
  Search,
  Eye,
  Download,
  MoreHorizontal,
  Package,
  Edit,
  Receipt,
  Users,
  GripVertical,
  Settings2,
  Plus,
  Link2,
  UserCheck,
  UserMinus,
  Contact2,
  Loader2,
  Save,
  Filter,
  Check,
  Ticket,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { useCustomer, type CustomerWithRelations } from "@/hooks/useCustomer";
import { useAuth } from "@/hooks/useAuth";
import { documentNumberMatchesSearch, resolveDocumentDisplayNumber } from "@shared/documentNumbering";
import { useOrders, type Order } from "@/hooks/useOrders";
import { useApproveInvoicesForAccounting, useCustomerInvoicesPage, useInvoicesPage, type InvoiceListItem } from "@/hooks/useInvoices";
import { useTableColumnConfig, type ColumnConfig } from "@/hooks/useTableColumnConfig";
import { useInvoiceTableWidths } from "@/components/invoices/useInvoiceTableWidths";
import { ResizableTableCell } from "@/components/titan/ResizableTableCell";
import {
  CUSTOMER_INVOICE_SORT_FIELDS,
  DEFAULT_CUSTOMER_INVOICE_TABLE_SORT,
  clearCustomerInvoiceTableSortPreference,
  customerInvoiceSortApiField,
  persistCustomerInvoiceTableSortPreference,
  readCustomerInvoiceTableSortPreference,
  type CustomerInvoiceSortField,
  type CustomerInvoiceTableSortPreference,
} from "@/lib/customerInvoiceTablePreferences";
import { ROUTES } from "@/config/routes";
import { buildListDetailPath } from "@/lib/listDetailNavigationContext";
import { cn } from "@/lib/utils";
import BackNavControls from "@/components/BackNavControls";
import { ContactFlagPill } from "@/components/ContactFlagPill";
import { apiFetch, apiRequest } from "@/lib/queryClient";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import type { InvoiceBulkActionPermissions } from "@shared/invoiceBulkActionPermissions";
import { applyVisibleRowSelection } from "@/lib/visibleRowRangeSelection";
import { CUSTOMER_PAYMENT_INVOICE_LIMIT, normalizeCustomerInvoiceFilter, type CustomerInvoiceFilter, type CustomerInvoicePaymentSelection } from "@shared/customerInvoiceReceivables";
import { MultiInvoicePaymentDialog } from "@/components/invoices/MultiInvoicePaymentDialog";
import { InvoiceSendQuickAction } from "@/components/invoices/InvoiceSendQuickAction";
import { CloseJobOverrideAction, CloseJobOverrideDialog, getOrderJobStatus, type CloseJobOverrideTarget } from "@/components/orders/CloseJobOverrideDialog";
import { OrdersListStatusCell } from "@/components/orders/OrdersListStatusCell";
import {
  buildLinkExistingContactPayload,
  canSubmitLinkContact,
  getContactMoveConfirmationState,
  normalizeContactPickerResult,
  type NormalizedContactPickerResult,
} from "./contactLinkingUi";
import { InvoiceRecipientContactControl } from "./InvoiceRecipientContactControl";
import type { CustomerPaymentTerm } from "@shared/customerCommercialConfiguration";
import { customerPaymentTermsLabel } from "@shared/customerCommercialConfiguration";

// ============================================================
// TYPE DEFINITIONS
// ============================================================

type TabType = "orders" | "quotes" | "invoices" | "transactions" | "statement";
type ReceivableDrillDown = "outstanding_ar" | "overdue";

const CUSTOMER_INVOICE_FILTER_LABELS: Record<CustomerInvoiceFilter, string> = {
  all: "All Invoices", outstanding_ar: "Outstanding A/R", overdue: "Overdue", due_today: "Due Today",
  due_within_7_days: "Due Within 7 Days", current: "Current / Not Yet Due", unpaid: "Unpaid (no payments applied)",
  paid: "Paid", draft: "Draft", void: "Voided", sent: "Sent",
};
type TimePeriod = "month" | "year" | "all";
type LayoutMode = "full" | "embedded";

interface EnhancedCustomerViewProps {
  customerId: string;
  layoutMode?: LayoutMode;
  onBack?: () => void;
  onSectionHome?: () => void;
  notFoundFallback?: ReactNode;
}

interface CustomerActivitySummary {
  openOrderCount: number;
  lastOrderDate: string | null;
  overdueInvoiceCount: number;
  lastInvoiceDate: string | null;
  lastPaymentDate: string | null;
  recentPortalProfileUpdate?: {
    updatedAt: string;
    updatedBy: string | null;
    fieldCount: number;
  } | null;
}

interface CustomerHeaderProps {
  customer: CustomerWithRelations;
  layoutMode: LayoutMode;
  onBack?: () => void;
  onSectionHome?: () => void;
  onSwitchTab?: (tab: string) => void;
  onReceivableDrillDown?: (filter: ReceivableDrillDown) => void;
  activitySummary?: CustomerActivitySummary | null;
}

// duplicate removed — kept for back-compat during merge

interface StatCardConfig {
  key: string;
  label: string;
  value: string | number;
  trend?: number | null;
  trendType?: "up" | "down";
  icon: React.ComponentType<{ className?: string }>;
  iconBg: string;
  highlight?: boolean;
  subtext?: string;
}

// ============================================================
// HELPER FUNCTIONS
// ============================================================

function formatCurrency(amount: string | number): string {
  const num = typeof amount === "string" ? parseFloat(amount) : amount;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(num || 0);
}

function formatDate(value: string | Date | null | undefined): string {
  if (!value) return "-";
  try {
    return format(value instanceof Date ? value : new Date(value), "MMM d, yyyy");
  } catch {
    return "-";
  }
}

function getStatusStyle(status: string): string {
  const s = (status || "").toLowerCase().replace(/_/g, "");
  switch (s) {
    case "completed":
    case "paid":
      return "bg-titan-success-bg text-titan-success border-titan-success/30";
    case "inproduction":
    case "new":
    case "scheduled":
    case "sent":
      return "bg-titan-accent/15 text-titan-accent border-titan-accent/30";
    case "shipped":
    case "delivered":
      return "bg-blue-500/15 text-blue-400 border-blue-500/30";
    case "readyforpickup":
      return "bg-teal-500/15 text-teal-400 border-teal-500/30";
    case "onhold":
    case "pending":
    case "draft":
    case "pendingapproval":
      return "bg-titan-warning-bg text-titan-warning border-titan-warning/30";
    case "canceled":
    case "rejected":
    case "overdue":
      return "bg-titan-error-bg text-titan-error border-titan-error/30";
    default:
      return "bg-titan-bg-card-elevated text-titan-text-secondary border-titan-border-subtle";
  }
}

function formatStatusLabel(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// Customer Orders historically stores status filters in the return URL. Keep
// the namespace explicit because this choice filters canonical Order.state,
// not the legacy operational Order.status field.
const CUSTOMER_ORDER_PRODUCTION_COMPLETE_FILTER = "state:production_complete";

// ============================================================
// SUB-COMPONENTS
// ============================================================

export function CustomerHeader({
  customer,
  layoutMode,
  onBack,
  onSectionHome,
  onSwitchTab,
  onReceivableDrillDown,
  activitySummary,
}: CustomerHeaderProps) {
  const [showEditForm, setShowEditForm] = useState(false);
  const [editSection, setEditSection] = useState<CustomerFormSection>("company");
  const [showLocalStorageDialog, setShowLocalStorageDialog] = useState(false);
  const [accountCreditMode, setAccountCreditMode] = useState<"advance" | "issued" | null>(null);
  const [accountCreditAmount, setAccountCreditAmount] = useState("");
  const [accountCreditMethod, setAccountCreditMethod] = useState("check");
  const [accountCreditReason, setAccountCreditReason] = useState("");
  const [accountCreditNotes, setAccountCreditNotes] = useState("");
  const [localCompanyFolderPath, setLocalCompanyFolderPath] = useState(customer.localCompanyFolderPath ?? "");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const accountCreditQuery = useQuery({ queryKey: ["/api/customers", customer.id, "account-credit"], queryFn: async () => { const response = await fetch(`/api/customers/${customer.id}/account-credit`, { credentials: "include" }); if (!response.ok) throw new Error("Unable to load account credit"); return response.json() as Promise<{ availableCents: number }>; } });
  const accountCreditMutation = useMutation({ mutationFn: async () => { const amountCents = Math.round(Number(accountCreditAmount) * 100); if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("Enter a positive amount."); const endpoint = accountCreditMode === "advance" ? "advance" : "issue"; const response = await fetch(`/api/customers/${customer.id}/account-credit/${endpoint}`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(accountCreditMode === "advance" ? { amountCents, receivedMethod: accountCreditMethod, notes: accountCreditNotes } : { amountCents, reason: accountCreditReason, notes: accountCreditNotes }) }); const payload = await response.json().catch(() => null); if (!response.ok) throw new Error(payload?.message || "Unable to save account credit"); return payload; }, onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/customers", customer.id, "account-credit"] }); setAccountCreditMode(null); setAccountCreditAmount(""); setAccountCreditNotes(""); setAccountCreditReason(""); toast({ title: "Account credit recorded" }); }, onError: (error: Error) => toast({ title: "Unable to save account credit", description: error.message, variant: "destructive" }) });

  const isEmbedded = layoutMode === "embedded";
  // Detail notes are note-history records; the existing list read retains the company notes text.
  const companyNotesQuery = useQuery({
    queryKey: ["/api/customers", "company-notes", customer.id, customer.companyName],
    enabled: !isEmbedded || showEditForm,
    queryFn: async () => {
      const response = await fetch(`/api/customers?search=${encodeURIComponent(customer.companyName)}`, { credentials: "include" });
      if (!response.ok) throw new Error("Unable to load company notes");
      const rows: Array<{ id: string; notes: string | null }> = await response.json();
      const row = rows.find(candidate => candidate.id === customer.id);
      if (!row) throw new Error("Company notes unavailable");
      return row;
    },
  });
  const artworkFolderQuery = useQuery({
    queryKey: ["/api/local-bridge/admin/destinations", customer.id],
    enabled: !isEmbedded,
    queryFn: async () => {
      const response = await fetch(`/api/local-bridge/admin/destinations?customerId=${customer.id}`, { credentials: "include" });
      if (!response.ok) throw new Error("Art output folder unavailable");
      const payload: { data?: { localPath?: string | null } | null } = await response.json();
      return payload.data ?? null;
    },
  });
  const openCompanySection = (section: CustomerFormSection) => {
    setEditSection(section);
    setShowEditForm(true);
  };
  const normalizedSavedPath = (customer.localCompanyFolderPath ?? "").trim();
  const normalizedDraftPath = localCompanyFolderPath.trim();
  const hasPathChanges = normalizedDraftPath !== normalizedSavedPath;
  const hasLocalStoragePath = normalizedSavedPath.length > 0;

  // Generate account number display (show first 12 chars of ID, or hide if empty/null)
  const accountNumber = customer.id ? customer.id.slice(0, 12).toUpperCase() : null;

  useEffect(() => {
    setLocalCompanyFolderPath(customer.localCompanyFolderPath ?? "");
  }, [customer.id, customer.localCompanyFolderPath]);

  const updateLocalCompanyFolderPathMutation = useMutation({
    mutationFn: async (path: string) => {
      const response = await fetch(`/api/customers/${customer.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          localCompanyFolderPath: path.length > 0 ? path : null,
        }),
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(payload?.message || "Failed to update local company folder path");
      }

      return payload;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/customers"] });
      queryClient.invalidateQueries({ queryKey: [`/api/customers/${customer.id}`] });
      setShowLocalStorageDialog(false);
      toast({
        title: "Saved",
        description: "Customer production folder reference updated.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleSaveLocalCompanyFolderPath = async () => {
    await updateLocalCompanyFolderPathMutation.mutateAsync(normalizedDraftPath);
  };

  const previewCustomerPortalMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/portal/preview/start", {
        customerId: customer.id,
        returnTo: `${window.location.pathname}${window.location.search}`,
      });
      return response.json() as Promise<{ success: boolean; data?: { redirectTo?: string } }>;
    },
    onSuccess: (payload) => {
      window.location.href = payload.data?.redirectTo || "/portal?preview=1";
    },
    onError: (error: Error) => {
      toast({
        title: "Preview unavailable",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  return (
    <div className={cn(
      "bg-titan-bg-card border border-titan-border-subtle shadow-titan-card",
      isEmbedded ? "rounded-titan-lg px-3 py-2" : "rounded-titan-xl px-4 py-2.5"
    )}>
      <div data-testid="customer-header-layout" className={cn("grid min-w-0 gap-x-5 gap-y-2", isEmbedded ? "grid-cols-[minmax(0,1fr)_auto]" : "xl:grid-cols-[minmax(20rem,1fr)_minmax(0,1.6fr)]")} >
        <div className="min-w-0">
        {/* LEFT: Company & Contact Info */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {layoutMode === "full" && (
            <BackNavControls
              onBack={() => (onBack ? onBack() : navigate(ROUTES.customers.list))}
              sectionLabel="Customers"
              className="flex-shrink-0"
            />
          )}

          <CustomerIdentityBlock
            customer={customer}
            mode={isEmbedded ? "compact" : "full"}
            showAccountNumber={isEmbedded}
          />


        </div>

        </div>
        <div className={cn("min-w-0", isEmbedded && "col-span-2 row-start-2")} data-testid="customer-account-summary">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 [&>div]:whitespace-nowrap">
            {/* Account Number - only show if exists and not embedded */}
            {!isEmbedded && accountNumber && (
              <div className="text-left">
                <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Acct</div>
                <div className="text-[11px] font-semibold text-titan-text-primary">{accountNumber}</div>
              </div>
            )}

            {/* Credit Limit */}
            <div className="text-left">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Limit</div>
              <div className="text-[11px] font-semibold text-titan-text-primary">{customer.creditLimitConfigured ? formatCurrency(customer.creditLimit) : "Not set"}</div>
            </div>
            <div className="text-left">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Terms</div>
              <div className="text-[11px] font-semibold text-titan-text-primary">{customerPaymentTermsLabel(customer.paymentTerms)}</div>
            </div>
            <div className="text-left" title="Customer-held funds and issued value available for explicit invoice settlement.">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Account Credit</div>
              <div className="text-[11px] font-semibold text-teal-700 dark:text-teal-300">{formatCurrency((accountCreditQuery.data?.availableCents || 0) / 100)}</div>
            </div>

            {/* Invoice-derived financial exposure */}
            {([
              ["outstanding_ar", "Outstanding A/R", formatCurrency(customer.outstandingAr ?? "0"), "text-emerald-700 dark:text-emerald-300"],
              ["overdue", "Overdue A/R", customer.overdueArCents === undefined ? "—" : formatCurrency(customer.overdueArCents / 100),
                (customer.overdueArCents ?? 0) > 0 ? "text-red-700 dark:text-red-300" : "text-titan-text-primary"],
            ] as const).map(([filter, label, amount, color]) => {
              const content = <><span className="block text-[10px] text-titan-text-muted uppercase tracking-wide">{label}</span><span className={cn("block text-[11px] font-semibold", color)}>{amount}</span></>;
              return onReceivableDrillDown ? <button key={filter} type="button" title={`View ${label} invoices`}
                onClick={() => onReceivableDrillDown(filter)} className="rounded text-left hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">{content}</button>
                : <div key={filter} className="text-left">{content}</div>;
            })}
            <div className="text-left" title="Customer work not yet approved for accounting.">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Pending Billing</div>
              <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300">{formatCurrency(customer.pendingBilling ?? "0")}</div>
            </div>
            <div className="text-left" title="Outstanding A/R plus pending billing.">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Credit Exposure</div>
              <div className="text-[11px] font-semibold text-titan-text-primary">{formatCurrency(customer.creditExposure ?? "0")}</div>
            </div>
            <div className="text-left" title="Current operational work value.">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Open Work</div>
              <div className="text-[11px] font-semibold text-titan-text-primary">{formatCurrency(customer.openWork ?? "0")}</div>
            </div>
            <div className="text-left">
              <div className="text-[10px] text-titan-text-muted uppercase tracking-wide">Available Credit</div>
              <div className={`text-[11px] font-semibold ${customer.overLimitCents ? "text-destructive" : "text-emerald-700 dark:text-emerald-300"}`}>{customer.availableCredit === null ? "—" : formatCurrency(customer.availableCredit)}</div>
            </div>
          </div>

          {customer.overLimitCents ? <div className="text-[11px] font-semibold text-destructive">OVER CREDIT LIMIT by {formatCurrency((customer.overLimitCents / 100).toFixed(2))}</div> : null}


      {/* Activity badges — only when meaningful data exists */}
      {activitySummary && (activitySummary.openOrderCount > 0 || activitySummary.overdueInvoiceCount > 0 || activitySummary.lastOrderDate || activitySummary.lastPaymentDate || activitySummary.recentPortalProfileUpdate) && (
        <div className="flex items-center gap-2 mt-1.5 pt-1.5 border-t border-titan-border-subtle/50 flex-wrap">
          {activitySummary.recentPortalProfileUpdate && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              <UserCheck className="w-2.5 h-2.5" />
              Profile updated via portal {formatDate(activitySummary.recentPortalProfileUpdate.updatedAt)}
            </span>
          )}
          {activitySummary.openOrderCount > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-blue-500/15 text-blue-400 border border-blue-500/30">
              <Briefcase className="w-2.5 h-2.5" />
              Open Jobs: {activitySummary.openOrderCount}
            </span>
          )}
          {activitySummary.overdueInvoiceCount > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-red-500/15 text-red-400 border border-red-500/30">
              <AlertTriangle className="w-2.5 h-2.5" />
              Overdue: {activitySummary.overdueInvoiceCount}
            </span>
          )}
          {activitySummary.lastOrderDate && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] text-titan-text-secondary border border-titan-border-subtle">
              <Clock className="w-2.5 h-2.5" />
              Last Order: {formatDate(activitySummary.lastOrderDate)}
            </span>
          )}
          {activitySummary.lastPaymentDate && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] text-titan-text-secondary border border-titan-border-subtle">
              <DollarSign className="w-2.5 h-2.5" />
              Last Payment: {formatDate(activitySummary.lastPaymentDate)}
            </span>
          )}
        </div>
      )}

        </div>
        {/* Full-width action row avoids wrapping below the company identity. */}
        <div className={cn("flex flex-wrap items-center gap-2", isEmbedded ? "col-start-2 row-start-1" : "xl:col-span-2")}>
          {!isEmbedded && <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => openCompanySection("company")}><Edit className="mr-1 h-3.5 w-3.5" />Edit Company</Button>}
          <CustomerActionsMenu
            customerId={customer.id}
            embedded={isEmbedded}
            onEditCustomer={() => openCompanySection("company")}
            onLocalStorage={!isEmbedded ? () => setShowLocalStorageDialog(true) : undefined}
            onSwitchTab={onSwitchTab}
            onRecordCustomerFunds={() => setAccountCreditMode("advance")}
            onIssueCustomerCredit={() => setAccountCreditMode("issued")}
          />
          {!isEmbedded && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => previewCustomerPortalMutation.mutate()}
              disabled={previewCustomerPortalMutation.isPending}
              className="h-8"
            >
              {previewCustomerPortalMutation.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Eye className="mr-1.5 h-3.5 w-3.5" />
              )}
              Preview Customer Portal
            </Button>
          )}
        </div>
      </div>
      <Dialog open={accountCreditMode !== null} onOpenChange={(open) => !open && setAccountCreditMode(null)}>
        <DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{accountCreditMode === "advance" ? "Record Customer Funds" : "Issue Customer Credit"}</DialogTitle><DialogDescription>{accountCreditMode === "advance" ? "Record money received before it is applied to an invoice." : "Issue non-cash customer account credit without changing a paid invoice."}</DialogDescription></DialogHeader><div className="space-y-3"><div><Label>Amount</Label><Input inputMode="decimal" value={accountCreditAmount} onChange={(event) => setAccountCreditAmount(event.target.value)} placeholder="0.00" /></div>{accountCreditMode === "advance" ? <div><Label>Payment Method</Label><Select value={accountCreditMethod} onValueChange={setAccountCreditMethod}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="cash">Cash</SelectItem><SelectItem value="check">Check</SelectItem><SelectItem value="wire">Wire</SelectItem><SelectItem value="ach">ACH</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select></div> : <div><Label>Reason</Label><Input value={accountCreditReason} onChange={(event) => setAccountCreditReason(event.target.value)} placeholder="Discount / courtesy" /></div>}<div><Label>Notes</Label><Input value={accountCreditNotes} onChange={(event) => setAccountCreditNotes(event.target.value)} placeholder="Optional reference or explanation" /></div></div><DialogFooter><Button variant="outline" onClick={() => setAccountCreditMode(null)}>Cancel</Button><Button onClick={() => accountCreditMutation.mutate()} disabled={accountCreditMutation.isPending}>{accountCreditMutation.isPending ? "Saving…" : accountCreditMode === "advance" ? "Record Funds" : "Issue Credit"}</Button></DialogFooter></DialogContent>
      </Dialog>

      {!isEmbedded && <CustomerDetailDisclosure title="Company Information" preferenceKey="titanos.customerDetail.companyExpanded"><CustomerCompanySections
        customer={customer}
        companyNotes={companyNotesQuery.data?.notes}
        artworkFolder={artworkFolderQuery.isPending ? "Loading…" : artworkFolderQuery.isError ? "Unavailable — retry in Edit Company" : artworkFolderQuery.data?.localPath || "Not set"}
        onEdit={openCompanySection}
        onEditDestination={() => setShowLocalStorageDialog(true)}
      /></CustomerDetailDisclosure>}
      {showEditForm && !companyNotesQuery.data && (companyNotesQuery.isPending || companyNotesQuery.isError) && <Dialog open onOpenChange={setShowEditForm}><DialogContent><DialogHeader><DialogTitle>Edit Company</DialogTitle><DialogDescription>{companyNotesQuery.isPending ? "Loading saved company information…" : "Saved company notes could not be loaded. Retry before editing to preserve them."}</DialogDescription></DialogHeader>{companyNotesQuery.isError && <Button onClick={() => companyNotesQuery.refetch()}>Retry</Button>}</DialogContent></Dialog>}
      {showEditForm && companyNotesQuery.data && <CustomerForm
        open={showEditForm}
        onOpenChange={setShowEditForm}
        initialSection={editSection}
        customer={{ ...customer, notes: companyNotesQuery.data.notes, paymentTerms: customer.paymentTerms as CustomerPaymentTerm }}
      />}

      <Dialog open={showLocalStorageDialog} onOpenChange={setShowLocalStorageDialog}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Local storage path</DialogTitle>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="local-company-folder-path">Local company folder path</Label>
              <div className="relative">
                <FolderOpen className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-titan-text-muted" />
                <Input
                  id="local-company-folder-path"
                  value={localCompanyFolderPath}
                  onChange={(event) => setLocalCompanyFolderPath(event.target.value)}
                  placeholder="\\print-server\customers\Acme Printing"
                  className="pl-10"
                />
              </div>
              <p className="text-sm text-titan-text-muted">
                This reference is the downstream production destination for the customer. It does not control canonical upload storage.
              </p>
            </div>

            <div className="rounded-lg border border-titan-border-subtle bg-titan-bg-card-elevated/60 px-3 py-2 text-xs text-titan-text-muted">
              Status:{" "}
              <span className="font-medium text-titan-text-primary">
                {customer.customerProductionFolderReference?.status ?? (hasLocalStoragePath ? "configured" : "missing")}
              </span>
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setLocalCompanyFolderPath(customer.localCompanyFolderPath ?? "")}
                disabled={!hasPathChanges || updateLocalCompanyFolderPathMutation.isPending}
              >
                Reset
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setLocalCompanyFolderPath("")}
                disabled={normalizedDraftPath.length === 0 || updateLocalCompanyFolderPathMutation.isPending}
              >
                Clear
              </Button>
            </div>

            <Button
              type="button"
              size="sm"
              onClick={handleSaveLocalCompanyFolderPath}
              disabled={!hasPathChanges || updateLocalCompanyFolderPathMutation.isPending}
            >
              {updateLocalCompanyFolderPathMutation.isPending ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  Saving
                </>
              ) : (
                <>
                  <Save className="mr-1.5 h-3.5 w-3.5" />
                  Save path
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ============================================================
// CONTACTS PANEL COMPONENT
// ============================================================

interface ContactsPanelProps {
  customer: CustomerWithRelations;
  layoutMode: LayoutMode;
}

type ContactPickerResult = NormalizedContactPickerResult;

interface LinkExistingContactResponse {
  contact: ContactPickerResult;
  fromCustomer: { id: string; companyName: string } | null;
  toCustomer: { id: string; companyName: string } | null;
  moved: boolean;
  requiresMoveConfirmation: boolean;
  setPrimary: boolean;
}

export function ContactsPanel({ customer, layoutMode }: ContactsPanelProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showLinkDialog, setShowLinkDialog] = useState(false);
  const [contactSearch, setContactSearch] = useState("");
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [linkAsPrimary, setLinkAsPrimary] = useState(false);
  const [moveConfirmed, setMoveConfirmed] = useState(false);
  const [showEditDialog, setShowEditDialog] = useState(false);
  const [editingContact, setEditingContact] = useState<CustomerWithRelations["contacts"][0] | null>(null);
  const [editForm, setEditForm] = useState({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    title: "",
    isPrimary: false,
  });

  const isEmbedded = layoutMode === "embedded";
  const contacts = customer.contacts || [];
  const contactSearchTerm = contactSearch.trim();
  const contactPickerQuery = useQuery<ContactPickerResult[]>({
    queryKey: ["contacts", "link-picker", customer.id, contactSearchTerm],
    queryFn: async () => {
      const params = new URLSearchParams({
        page: "1",
        pageSize: "25",
        sortBy: "lastName",
        sortDir: "asc",
      });
      if (contactSearchTerm) params.set("search", contactSearchTerm);

      const response = await fetch(`/api/contacts?${params.toString()}`, {
        credentials: "include",
      });
      if (!response.ok) throw new Error("Failed to search contacts");
      const data = await response.json();
      return (Array.isArray(data.contacts) ? data.contacts : []).map(normalizeContactPickerResult);
    },
    enabled: showLinkDialog,
  });
  const linkableContacts = useMemo(
    () => (contactPickerQuery.data || []).filter((contact) => {
      const linkedCustomerIds = contact.linkedCustomers.map((linkedCustomer) => linkedCustomer.id);
      return contact.customerId !== customer.id && !linkedCustomerIds.includes(customer.id);
    }),
    [contactPickerQuery.data, customer.id],
  );
  const selectedContact = linkableContacts.find((contact) => contact.id === selectedContactId) || null;
  const selectedContactMoveState = getContactMoveConfirmationState(selectedContact, {
    id: customer.id,
    companyName: customer.companyName,
  });
  const selectedContactRequiresMoveConfirmation = selectedContactMoveState.requiresMoveConfirmation;

  const refreshCustomerContactData = () => {
    queryClient.invalidateQueries({ queryKey: [`/api/customers/${customer.id}`] });
    queryClient.invalidateQueries({ queryKey: ["contacts"] });
  };

  // Set primary contact mutation
  const setPrimaryMutation = useMutation({
    mutationFn: async (contactId: string) => {
      const response = await fetch(`/api/customers/${customer.id}/contacts/${contactId}/set-primary`, {
        method: "POST",
        credentials: "include",
      });
      if (!response.ok) throw new Error("Failed to set primary contact");
      return response.json();
    },
    onSuccess: () => {
      refreshCustomerContactData();
      toast({ title: "Success", description: "Primary contact updated" });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  // Update contact mutation
  const updateContactMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: typeof editForm }) => {
      const response = await fetch(`/api/customer-contacts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      if (!response.ok) throw new Error("Failed to update contact");
      return response.json();
    },
    onSuccess: () => {
      refreshCustomerContactData();
      setShowEditDialog(false);
      setEditingContact(null);
      toast({ title: "Success", description: "Contact updated" });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const updateInvoiceRecipientMutation = useMutation({
    mutationFn: async ({ contactId, isBilling }: { contactId: string; isBilling: boolean }) => {
      const response = await fetch(`/api/customer-contacts/${contactId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          relationshipCustomerId: customer.id,
          isBilling,
        }),
        credentials: "include",
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || "Failed to update invoice recipient");
      }
      return response.json();
    },
    onSuccess: (_result, variables) => {
      queryClient.setQueryData<CustomerWithRelations>(
        [`/api/customers/${customer.id}`],
        (current) => current ? {
          ...current,
          contacts: current.contacts.map((contact) => contact.id === variables.contactId
            ? { ...contact, isBilling: variables.isBilling }
            : contact),
        } : current,
      );
      refreshCustomerContactData();
      toast({
        title: "Invoice recipients updated",
        description: variables.isBilling
          ? "This contact will receive invoices."
          : "This contact will no longer automatically receive invoices.",
      });
    },
    onError: (error: Error) => {
      toast({ title: "Unable to update invoice recipient", description: error.message, variant: "destructive" });
    },
  });

  // Unlink contact mutation (removes from company, doesn't delete)
  const unlinkContactMutation = useMutation({
    mutationFn: async (contactId: string) => {
      const response = await fetch(`/api/customers/${customer.id}/contacts/${contactId}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!response.ok) throw new Error("Failed to unlink contact");
      return response.json();
    },
    onSuccess: () => {
      refreshCustomerContactData();
      toast({ title: "Success", description: "Contact removed from company" });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  const linkExistingContactMutation = useMutation({
    mutationFn: async ({
      contactId,
      setPrimary,
      confirmMove,
    }: {
      contactId: string;
      setPrimary: boolean;
      confirmMove: boolean;
    }) => {
      const response = await fetch(`/api/customers/${customer.id}/contacts/${contactId}/link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ setPrimary, confirmMove }),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || "Failed to link contact");
      }

      return response.json() as Promise<LinkExistingContactResponse>;
    },
    onSuccess: (result) => {
      refreshCustomerContactData();
      if (result.fromCustomer?.id) {
        queryClient.invalidateQueries({ queryKey: [`/api/customers/${result.fromCustomer.id}`] });
      }
      if (result.toCustomer?.id) {
        queryClient.invalidateQueries({ queryKey: [`/api/customers/${result.toCustomer.id}`] });
      }
      const fromCompany = result.fromCustomer?.companyName;
      const toCompany = result.toCustomer?.companyName || customer.companyName;
      toast({
        title: "Contact linked",
        description: result.moved && fromCompany
          ? `Moved from ${fromCompany} to ${toCompany}${result.setPrimary ? " and set as primary" : ""}.`
          : `Linked to ${toCompany}${result.setPrimary ? " and set as primary" : ""}.`,
      });
      setShowLinkDialog(false);
      setContactSearch("");
      setSelectedContactId(null);
      setLinkAsPrimary(false);
      setMoveConfirmed(false);
    },
    onError: (error: Error) => {
      toast({ title: "Unable to link contact", description: error.message, variant: "destructive" });
    },
  });
  const canConfirmLink =
    canSubmitLinkContact(
      Boolean(selectedContactId),
      linkExistingContactMutation.isPending,
      selectedContactRequiresMoveConfirmation,
      moveConfirmed,
    );

  const handleEditClick = (contact: CustomerWithRelations["contacts"][0]) => {
    setEditingContact(contact);
    setEditForm({
      firstName: contact.firstName || "",
      lastName: contact.lastName || "",
      email: contact.email || "",
      phone: contact.phone || "",
      title: contact.title || "",
      isPrimary: contact.isPrimary || false,
    });
    setShowEditDialog(true);
  };

  const handleSaveContact = () => {
    if (!editingContact) return;
    updateContactMutation.mutate({ id: editingContact.id, data: editForm });
  };

  const handleLinkDialogOpenChange = (open: boolean) => {
    setShowLinkDialog(open);
    if (!open) {
      setContactSearch("");
      setSelectedContactId(null);
      setLinkAsPrimary(false);
      setMoveConfirmed(false);
    }
  };

  const handleConfirmLinkContact = () => {
    if (!selectedContactId) {
      toast({
        title: "Choose a contact",
        description: "Select an existing contact before linking.",
        variant: "destructive",
      });
      return;
    }
    if (selectedContactRequiresMoveConfirmation && !moveConfirmed) {
      toast({
        title: "Confirm contact move",
        description: "Acknowledge that this will reassign the contact from its current customer before linking.",
        variant: "destructive",
      });
      return;
    }
    linkExistingContactMutation.mutate(
      buildLinkExistingContactPayload(
        selectedContactId,
        linkAsPrimary,
        selectedContactRequiresMoveConfirmation,
        moveConfirmed,
      ),
    );
  };

  if (isEmbedded) return null; // Don't show in embedded mode

  return (
    <>
      <div className="bg-titan-bg-card border border-titan-border-subtle rounded-titan-xl px-3 py-1">
        <PortalAccessPanel customer={customer} layoutMode={layoutMode}>
          {(renderPortal, unlinkedNotice, portalSummary) => <CustomerDetailDisclosure
            title="Contacts & Portal Access" preferenceKey="titanos.customerDetail.contactsExpanded"
            summary={`${contacts.length} contacts · ${portalSummary}`}
            actions={<div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-titan-xs border-titan-border-subtle text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated"
              onClick={() => setShowLinkDialog(true)}
            >
              <Link2 className="w-3.5 h-3.5 mr-1" />
              Link Existing Contact
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-titan-xs border-titan-border-subtle text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated"
              onClick={() => setShowCreateDialog(true)}
            >
              <Plus className="w-3.5 h-3.5 mr-1" />
              Add Contact
            </Button>
          </div>}>
            <div className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" role="region" aria-label="Contacts table scroll area" tabIndex={0}>
              <table className="w-full min-w-[760px] text-left text-xs" aria-label="Contacts and portal access">
                <thead className="border-b border-titan-border-subtle text-titan-text-secondary"><tr>
                  {['Name', 'Role / title', 'Email / phone', 'Receives invoices', 'Actions', 'Portal access'].map(label => <th key={label} scope="col" className="px-2 py-1.5 font-medium">{label}</th>)}
                </tr></thead>
                <tbody className="divide-y divide-titan-border-subtle">
                  {contacts.map(contact => <tr key={contact.id} className="align-middle hover:bg-titan-bg-card-elevated">
                    <td className="px-2 py-1.5 min-w-[130px]"><button type="button" className="text-left font-medium text-titan-text-primary underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => navigate(ROUTES.contacts.detail(contact.id))}>{contact.firstName} {contact.lastName}</button>
                      <span className="ml-2 inline-flex flex-wrap gap-1">{contact.isPrimary && <span className="rounded bg-titan-accent/15 px-1.5 text-titan-accent">Primary</span>}{contact.flags?.map(flag => <ContactFlagPill key={flag} flag={flag} />)}</span>
                    </td>
                    <td className="px-2 py-1.5 text-titan-text-secondary">{contact.title || 'Not set'}</td>
                    <td className="px-2 py-1.5 max-w-[330px] break-words text-titan-text-primary">{contact.email ? <a className="underline underline-offset-2" href={`mailto:${contact.email}`}>{contact.email}</a> : 'No email'}<span className="mx-2 text-titan-text-secondary">·</span>{contact.phone ? <a href={`tel:${contact.phone}`}>{contact.phone}</a> : 'No phone'}</td>
                    <td className="px-2 py-1.5">                  <InvoiceRecipientContactControl
                    contactId={contact.id}
                    contactName={`${contact.firstName || ""} ${contact.lastName || ""}`.trim() || "contact"}
                    email={contact.email}
                    checked={contact.isBilling === true}
                    pending={updateInvoiceRecipientMutation.isPending}
                    onCheckedChange={(isBilling) => updateInvoiceRecipientMutation.mutate({
                      contactId: contact.id,
                      isBilling,
                    })}
                  />
</td>

                    <td className="px-2 py-1.5">                  <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      aria-label={`Actions for ${contact.firstName} ${contact.lastName}`}
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-titan-text-muted hover:text-titan-text-primary hover:bg-titan-bg-card"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="bg-titan-bg-card border-titan-border">
                    <DropdownMenuItem
                      onClick={() => handleEditClick(contact)}
                      className="text-titan-text-primary hover:bg-titan-bg-card-elevated cursor-pointer"
                    >
                      <Edit className="w-3.5 h-3.5 mr-2" />
                      Edit Contact
                    </DropdownMenuItem>
                    {!contact.isPrimary && (
                      <DropdownMenuItem
                        onClick={() => setPrimaryMutation.mutate(contact.id)}
                        disabled={setPrimaryMutation.isPending}
                        className="text-titan-text-primary hover:bg-titan-bg-card-elevated cursor-pointer"
                      >
                        <UserCheck className="w-3.5 h-3.5 mr-2" />
                        Make Primary
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator className="bg-titan-border-subtle" />
                    <DropdownMenuItem
                      onClick={() => unlinkContactMutation.mutate(contact.id)}
                      disabled={unlinkContactMutation.isPending}
                      className="text-titan-error hover:bg-titan-error/10 cursor-pointer"
                    >
                      <UserMinus className="w-3.5 h-3.5 mr-2" />
                      Remove from Company
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                  </DropdownMenu></td>
                    <td className="px-2 py-1 min-w-[230px]">{renderPortal(contact)}</td>
                  </tr>)}
                  {contacts.length === 0 && <tr><td colSpan={6} className="py-4 text-center text-titan-text-secondary">No contacts yet. Add a contact to manage company and portal access.</td></tr>}
                </tbody>
              </table>
            </div>
            {unlinkedNotice}
          </CustomerDetailDisclosure>}
        </PortalAccessPanel>
      </div>

      <ContactForm
        open={showCreateDialog}
        onOpenChange={setShowCreateDialog}
        customerId={customer.id}
      />

      <Dialog open={showLinkDialog} onOpenChange={handleLinkDialogOpenChange}>
        <DialogContent className="bg-titan-bg-card border-titan-border max-w-2xl">
          <DialogHeader>
            <DialogTitle className="text-titan-text-primary">Link Existing Contact</DialogTitle>
          </DialogHeader>
          <p className="text-titan-sm text-titan-text-muted">
            Contacts belong to one customer at a time. Linking moves the selected contact to {customer.companyName}.
          </p>

          <div className="space-y-4 py-2">
            <div>
              <Label className="text-titan-text-secondary">Search Contacts</Label>
              <div className="relative mt-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-titan-text-muted" />
                <Input
                  value={contactSearch}
                  onChange={(event) => {
                    setContactSearch(event.target.value);
                    setSelectedContactId(null);
                    setMoveConfirmed(false);
                  }}
                  placeholder="Search by name, email, phone, or company"
                  className="pl-9 bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
                />
              </div>
            </div>

            <div className="max-h-72 overflow-y-auto rounded-titan-lg border border-titan-border-subtle">
              {contactPickerQuery.isLoading ? (
                <div className="flex items-center justify-center gap-2 px-4 py-8 text-titan-sm text-titan-text-muted">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Searching contacts...
                </div>
              ) : contactPickerQuery.isError ? (
                <div className="px-4 py-8 text-center text-titan-sm text-titan-error">
                  Failed to search contacts. Try again.
                </div>
              ) : linkableContacts.length === 0 ? (
                <div className="px-4 py-8 text-center text-titan-sm text-titan-text-muted">
                  {contactSearchTerm ? "No linkable contacts match your search." : "No linkable contacts found."}
                </div>
              ) : (
                <div className="divide-y divide-titan-border-subtle">
                  {linkableContacts.map((contact) => {
                    const fullName = `${contact.firstName || ""} ${contact.lastName || ""}`.trim() || "Unnamed contact";
                    const selected = selectedContactId === contact.id;
                    return (
                      <button
                        key={contact.id}
                        type="button"
                        onClick={() => {
                          setSelectedContactId(contact.id);
                          setMoveConfirmed(false);
                        }}
                        className={cn(
                          "flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-titan-bg-card-elevated",
                          selected && "bg-titan-accent/10",
                        )}
                      >
                        <span
                          className={cn(
                            "mt-1 h-3 w-3 shrink-0 rounded-full border border-titan-border-subtle",
                            selected && "border-titan-accent bg-titan-accent",
                          )}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="text-titan-sm font-medium text-titan-text-primary">{fullName}</span>
                            {contact.isPrimary ? (
                              <span className="rounded bg-titan-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-titan-accent">
                                Primary at source company
                              </span>
                            ) : null}
                          </span>
                          <span className="mt-0.5 block text-titan-xs text-titan-text-muted">
                            {contact.companyName || "Unknown company"}
                          </span>
                          <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-titan-xs text-titan-text-muted">
                            {contact.email ? <span>{contact.email}</span> : null}
                            {contact.phone ? <span>{contact.phone}</span> : null}
                            {contact.mobile ? <span>{contact.mobile}</span> : null}
                            {contact.title ? <span>{contact.title}</span> : null}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {selectedContact && selectedContactMoveState.sourceCustomerName !== "another customer" ? (
              <div className="rounded-titan-lg border border-titan-border-subtle bg-titan-bg-card-elevated p-3">
                <div className="flex items-start gap-2">
                  <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-titan-text-muted" />
                  <div className="grid gap-2">
                    <div className="text-titan-sm font-medium text-titan-text-primary">
                      {selectedContactMoveState.warningText}
                    </div>
                    <p className="text-titan-xs text-titan-text-muted">
                      Contacts can be linked to multiple customers. The original customer relationship will stay in place.
                    </p>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="rounded-titan-lg border border-titan-border-subtle p-3">
              <div className="flex items-start gap-2">
                <Checkbox
                  id="linkAsPrimary"
                  checked={linkAsPrimary}
                  onCheckedChange={(checked) => setLinkAsPrimary(checked === true)}
                />
                <div className="grid gap-1">
                  <Label htmlFor="linkAsPrimary" className="cursor-pointer text-titan-sm text-titan-text-primary">
                    Set as primary contact
                  </Label>
                  <p className="text-titan-xs text-titan-text-muted">
                    This will replace the current primary contact for {customer.companyName}.
                  </p>
                </div>
              </div>
            </div>

            {selectedContact ? (
              <div className="rounded-titan-lg bg-titan-bg-card-elevated px-3 py-2 text-titan-xs text-titan-text-muted">
                {selectedContactMoveState.selectedSummary}
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => handleLinkDialogOpenChange(false)}
              disabled={linkExistingContactMutation.isPending}
              className="border-titan-border-subtle text-titan-text-secondary"
            >
              Cancel
            </Button>
            <Button
              onClick={handleConfirmLinkContact}
              disabled={!canConfirmLink}
              className="bg-titan-accent hover:bg-titan-accent/90 text-white"
            >
              {linkExistingContactMutation.isPending ? "Linking..." : "Link Contact"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Contact Dialog */}
      <Dialog open={showEditDialog} onOpenChange={setShowEditDialog}>
        <DialogContent className="bg-titan-bg-card border-titan-border max-w-md">
          <DialogHeader>
            <DialogTitle className="text-titan-text-primary">Edit Contact</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label className="text-titan-text-secondary">First Name</Label>
                <Input
                  value={editForm.firstName}
                  onChange={(e) => setEditForm({ ...editForm, firstName: e.target.value })}
                  className="bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
                />
              </div>
              <div>
                <Label className="text-titan-text-secondary">Last Name</Label>
                <Input
                  value={editForm.lastName}
                  onChange={(e) => setEditForm({ ...editForm, lastName: e.target.value })}
                  className="bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
                />
              </div>
            </div>
            <div>
              <Label className="text-titan-text-secondary">Email</Label>
              <Input
                type="email"
                value={editForm.email}
                onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                className="bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
              />
            </div>
            <div>
              <Label className="text-titan-text-secondary">Phone</Label>
              <Input
                value={editForm.phone}
                onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                className="bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
              />
            </div>
            <div>
              <Label className="text-titan-text-secondary">Role / Title</Label>
              <Input
                value={editForm.title}
                onChange={(e) => setEditForm({ ...editForm, title: e.target.value })}
                className="bg-titan-bg-input border-titan-border-subtle text-titan-text-primary"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowEditDialog(false)}
              className="border-titan-border-subtle text-titan-text-secondary"
            >
              Cancel
            </Button>
            <Button
              onClick={handleSaveContact}
              disabled={updateContactMutation.isPending}
              className="bg-titan-accent hover:bg-titan-accent/90 text-white"
            >
              {updateContactMutation.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

type PortalStatus = "DISABLED" | "PENDING_INVITE" | "ACTIVE" | "SUSPENDED";

interface PortalAccessRecord {
  selectionRevision?: string;
  id: string;
  contactId: string | null;
  userId: string | null;
  accessRole?: "COMPANY_ADMIN" | "BUYER" | "BILLING" | "VIEWER";
  status: PortalStatus;
  email: string;
  displayName: string | null;
  inviteSentAt: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

function portalStatusLabel(status: PortalStatus): string {
  if (status === "PENDING_INVITE") return "Pending Invite";
  if (status === "ACTIVE") return "Active";
  if (status === "SUSPENDED") return "Suspended";
  return "Disabled";
}

function portalStatusClass(status: PortalStatus): string {
  if (status === "ACTIVE") return "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300";
  if (status === "PENDING_INVITE") return "bg-amber-500/15 text-amber-800 dark:text-amber-300";
  if (status === "SUSPENDED") return "bg-red-500/15 text-red-800 dark:text-red-300";
  return "bg-titan-bg-table-row text-titan-text-muted";
}

function PortalAccessPanel({ customer, layoutMode, children }: ContactsPanelProps & {
  children: (renderPortal: (contact: CustomerWithRelations["contacts"][number]) => ReactNode, unlinkedNotice: ReactNode, summary: string) => ReactNode;
}) {
  const { toast } = useToast();
  const { isPlatformDeveloper } = useAuth();
  const queryClient = useQueryClient();
  const [historyAccess, setHistoryAccess] = useState<PortalAccessRecord | null>(null);
  const [roleAccess, setRoleAccess] = useState<PortalAccessRecord | null>(null);
  const [devFixtureSetupUrl, setDevFixtureSetupUrl] = useState<string | null>(null);
  const [impersonationPendingId, setImpersonationPendingId] = useState<string | null>(null);
  const isEmbedded = layoutMode === "embedded";
  const contacts = customer.contacts || [];
  const portalAccessPath = isPlatformDeveloper
    ? `/api/customers/${customer.id}/portal-impersonation/access`
    : `/api/customers/${customer.id}/portal-access`;
  const queryKey = [portalAccessPath];
  const canUseDevFixtureSetup =
    typeof window !== "undefined" &&
    window.location.hostname === "dev.printershero.com" &&
    String(customer.companyName || "").trim().startsWith("DEV TEST ONLY - Stage 18P");

  const { data: portalAccessData, isLoading, isError, refetch } = useQuery<{ success: boolean; data: PortalAccessRecord[] }>({
    queryKey,
    queryFn: async () => {
      const response = await fetch(portalAccessPath, { credentials: "include" });
      if (!response.ok) throw new Error("Failed to load portal access");
      return response.json();
    },
    enabled: !isEmbedded,
  });

  const records = portalAccessData?.data || [];
  const unlinkedRecords = records.filter(record => !contacts.some(contact => contact.id === record.contactId));

  const portalMutation = useMutation({
    mutationFn: async ({ path, label, requestKey }: { path: string; label: string; requestKey: string }) => {
      const response = await fetch(path, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", 'Idempotency-Key': requestKey },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.message || `${label} failed`);
      }
      return response.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey });
      queryClient.invalidateQueries({ queryKey: [`/api/customers/${customer.id}`] });
      toast({ title: "Portal access updated", description: _data?.data?.submissionId ? 'Portal email submitted. See onboarding batches for delivery status.' : variables.label });
    },
    onError: (error: Error) => {
      toast({ title: "Portal access error", description: error.message, variant: "destructive" });
    },
  });

  const runAction = (path: string, label: string) => portalMutation.mutate({ path, label, requestKey:crypto.randomUUID() });

  const loginAsCustomer = async (access: PortalAccessRecord) => {
    const accessId = access.id;
    if (!access.selectionRevision || !window.confirm(`Open a read-only diagnostic view for ${access.email} (${access.accessRole}) at ${customer.companyName}?`)) return;
    const portalWindow = window.open("about:blank", "_blank");
    if (portalWindow) portalWindow.opener = null;
    setImpersonationPendingId(accessId);
    try {
      const response = await apiRequest("POST", "/api/portal/impersonation/start", {
        customerId: customer.id,
        accessId,
        selectionRevision: access.selectionRevision,
        returnTo: `${window.location.pathname}${window.location.search}`,
      });
      const payload = await response.json() as { data?: { redirectTo?: string } };
      const destination = payload.data?.redirectTo || "/portal?impersonation=1";
      try { window.localStorage.setItem("titan-portal-identity-change", String(Date.now())); } catch { /* Storage may be disabled. */ }
      if (portalWindow) portalWindow.location.assign(destination);
      else window.location.assign(destination);
    } catch (error) {
      portalWindow?.close();
      toast({ title: "Customer login unavailable", description: error instanceof Error ? error.message : "Could not start diagnostic session.", variant: "destructive" });
    } finally {
      setImpersonationPendingId(null);
    }
  };

  const devFixtureSetupMutation = useMutation({
    mutationFn: async (contactId: string) => {
      const response = await fetch(`/api/customers/${customer.id}/contacts/${contactId}/dev-stage18p-portal-setup`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDevFixtureSetup: true }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.message || "DEV fixture portal setup failed");
      return payload as { data?: { portalSetupUrl?: string } };
    },
    onSuccess: (payload) => {
      const setupUrl = payload.data?.portalSetupUrl;
      if (!setupUrl) {
        toast({ title: "DEV fixture setup error", description: "No setup link was returned.", variant: "destructive" });
        return;
      }
      setDevFixtureSetupUrl(setupUrl);
      queryClient.invalidateQueries({ queryKey });
      toast({ title: "DEV fixture setup link created", description: "No invite email was sent." });
    },
    onError: (error: Error) => {
      toast({ title: "DEV fixture setup error", description: error.message, variant: "destructive" });
    },
  });

  if (isEmbedded) return null;

  const renderPortal = (contact: CustomerWithRelations["contacts"][number]) => {
    if (isLoading) return <span className="text-titan-text-secondary">Loading portal access…</span>;
    if (isError) return <div className="text-titan-text-secondary">Portal access unavailable. Owner / Admin access is required.<Button size="sm" variant="link" onClick={() => refetch()}>Retry</Button></div>;
    const matches = records.filter(record => record.contactId === contact.id);
    if (matches.length > 1) return <div className="text-titan-text-primary">Multiple portal identities linked. <a className="underline" href="/settings/customer-portal">Review portal access</a> before changing this contact.</div>;
    const access = matches[0];
    const status = access?.status || "DISABLED";
    const actionDisabled = portalMutation.isPending || !contact.email;
    return <div className="flex flex-wrap items-center justify-end gap-2">
      <span className={cn("rounded px-1.5 py-0.5 text-xs font-medium", portalStatusClass(status))}>{access ? portalStatusLabel(status) : 'Not enabled'}</span>
      {access?.accessRole && <span className="text-xs text-titan-text-secondary">{access.accessRole.replaceAll("_", " ").toLowerCase()}</span>}
      {isPlatformDeveloper && access?.status === "ACTIVE" && access.userId && access.selectionRevision && <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={Boolean(impersonationPendingId)} onClick={() => void loginAsCustomer(access)}>Login as Customer</Button>}

      {!contact.email && <span className="text-titan-text-secondary">Add an email to create access.</span>}
      {(!access || status === "DISABLED") && (<Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      disabled={actionDisabled}
                      onClick={() =>
                        runAction(
                          `/api/customers/${customer.id}/contacts/${contact.id}/portal-access`,
                          "Portal invite created and sent",
                        )
                      }
                    >
                      <Mail className="mr-1 h-3.5 w-3.5" />
                      Create Access
                    </Button>)}
      {status === "PENDING_INVITE" && (<Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/resend-invite`, "Portal invite resent")}
                      >
                        <Mail className="mr-1 h-3.5 w-3.5" />
                        Resend
                      </Button>)}
      {status === "SUSPENDED" && (<Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/activate`, "Portal access activated")}
                      >
                        Activate
                      </Button>)}
      {(access || canUseDevFixtureSetup) && <DropdownMenu>
        <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label={`Portal actions for ${contact.firstName} ${contact.lastName}`}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {access && <DropdownMenuItem onSelect={() => setHistoryAccess(access)}>Access History</DropdownMenuItem>}
          {access && isPortalRole(access.accessRole) && <DropdownMenuItem disabled={portalMutation.isPending} onSelect={() => setRoleAccess(access)}>Change Role</DropdownMenuItem>}
          {canUseDevFixtureSetup && (<DropdownMenuItem
                      disabled={actionDisabled || devFixtureSetupMutation.isPending}
                      onClick={() => devFixtureSetupMutation.mutate(contact.id)}
                    >
                      Create DEV Setup Link
                    </DropdownMenuItem>)}
          {access?.status === "PENDING_INVITE" && (<DropdownMenuItem
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/cancel-invite`, "Portal invite cancelled")}
                      >
                        Disable
                      </DropdownMenuItem>)}
          {access?.status === "ACTIVE" && <>
            <DropdownMenuItem
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/reset-password`, "Password reset sent")}
                      >
                        Reset Password
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/suspend`, "Portal access suspended")}
                      >
                        Suspend
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/disable`, "Portal access disabled")}
                      >
                        Disable
                      </DropdownMenuItem>
          </>}
          {access?.status === "SUSPENDED" && (<DropdownMenuItem
                        disabled={portalMutation.isPending}
                        onClick={() => runAction(`/api/customer-portal-access/${access.id}/reset-password`, "Password reset sent")}
                      >
                        Reset Password
                      </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>;
  };

  return (
    <>
      {children(renderPortal, unlinkedRecords.length > 0 ? <details className="mt-2 border-t border-titan-border-subtle pt-2 text-xs text-titan-text-secondary"><summary className="cursor-pointer">Unlinked portal identities ({unlinkedRecords.length}) — contact linkage needs review</summary><ul className="max-h-32 overflow-auto">{unlinkedRecords.map(record => <li className="py-1 break-words" key={record.id}>{record.displayName || record.email} · {record.email} · {portalStatusLabel(record.status)}</li>)}</ul><p>No contact access is inferred from an email match.</p></details> : null, isLoading ? "Loading invitations…" : isError ? "Portal status unavailable" : `${records.filter(record => record.status === "PENDING_INVITE").length} pending invitations`)}
      {roleAccess && isPortalRole(roleAccess.accessRole) && <PortalRoleDialog key={roleAccess.id} customerId={customer.id} access={{ id: roleAccess.id, email: roleAccess.email, accessRole: roleAccess.accessRole }} onClose={() => setRoleAccess(null)} />}
      <Dialog open={Boolean(historyAccess)} onOpenChange={(open) => !open && setHistoryAccess(null)}>
        <DialogContent><DialogHeader><DialogTitle>Access History</DialogTitle><DialogDescription>Saved portal identity and access dates.</DialogDescription></DialogHeader>
          {historyAccess && <dl className="space-y-2 break-words text-sm"><div><dt>Identity</dt><dd>{historyAccess.email}</dd></div><div><dt>Created</dt><dd>{formatDate(historyAccess.createdAt)}</dd></div><div><dt>Invite</dt><dd>{formatDate(historyAccess.inviteSentAt)}</dd></div><div><dt>Last login</dt><dd>{formatDate(historyAccess.lastLoginAt)}</dd></div></dl>}
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(devFixtureSetupUrl)} onOpenChange={(open) => !open && setDevFixtureSetupUrl(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>DEV Stage 18P Portal Setup</DialogTitle>
            <DialogDescription>
              This one-time link is available only for the labelled DEV fixture and no invite email was sent.
            </DialogDescription>
          </DialogHeader>
          <Input value={devFixtureSetupUrl || ""} readOnly aria-label="DEV portal setup link" />
          {devFixtureSetupUrl && (
            <Button asChild>
              <a href={devFixtureSetupUrl}>Open DEV Setup Link</a>
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function StatCard({ stat, compact }: { stat: StatCardConfig; compact?: boolean }) {
  const IconComponent = stat.icon;
  const isPositive = stat.trendType === "up";

  return (
    <div
      className={cn(
        "rounded-titan-md border transition-all",
        compact ? "px-2 py-1.5" : "px-2.5 py-2",
        stat.highlight
          ? "bg-titan-accent/10 border-titan-accent/20"
          : "bg-titan-bg-card border-titan-border-subtle"
      )}
    >
      <div className="flex items-center justify-between mb-1">
        <span className="text-[9px] font-medium text-titan-text-muted uppercase tracking-wider truncate">
          {stat.label}
        </span>
        <div
          className={cn(
            "rounded-titan-sm flex items-center justify-center flex-shrink-0",
            compact ? "w-4 h-4" : "w-5 h-5",
            stat.iconBg
          )}
        >
          <IconComponent className={cn("text-white", compact ? "w-2 h-2" : "w-2.5 h-2.5")} />
        </div>
      </div>
      <div className={cn(
        "font-bold text-titan-text-primary leading-tight",
        compact ? "text-sm" : "text-base"
      )}>
        {stat.value}
      </div>
      {stat.trend !== undefined && stat.trend !== null && (
        <div
          className={cn(
            "flex items-center gap-0.5 text-[9px] mt-0.5",
            isPositive ? "text-titan-success" : "text-titan-error"
          )}
        >
          {isPositive ? (
            <TrendingUp className="w-2 h-2" />
          ) : (
            <TrendingDown className="w-2 h-2" />
          )}
          {Math.abs(stat.trend).toFixed(1)}%
        </div>
      )}
      {stat.subtext && (
        <div className="text-[9px] text-titan-text-muted truncate mt-0.5">{stat.subtext}</div>
      )}
    </div>
  );
}

function CustomerStatsGrid({
  customer,
  orders,
  quotes,
  invoices,
  period,
  layoutMode,
  onPeriodChange,
}: {
  customer: CustomerWithRelations;
  orders: Order[];
  quotes: any[];
  invoices: any[];
  period: TimePeriod;
  layoutMode: LayoutMode;
  onPeriodChange: (p: TimePeriod) => void;
}) {
  const isEmbedded = layoutMode === "embedded";

  // Load visible stats from localStorage
  const [visibleStats, setVisibleStats] = useState<string[]>(() => {
    if (isEmbedded) return ["quotes", "orders", "sales", "avgOrder"];
    try {
      const saved = localStorage.getItem("customer_stats_visible");
      return saved ? JSON.parse(saved) : ["quotes", "orders", "sales", "avgOrder", "pending", "lastContact", "rank"];
    } catch {
      return ["quotes", "orders", "sales", "avgOrder", "pending", "lastContact", "rank"];
    }
  });

  // Persist visible stats to localStorage
  useEffect(() => {
    if (!isEmbedded) {
      localStorage.setItem("customer_stats_visible", JSON.stringify(visibleStats));
    }
  }, [visibleStats, isEmbedded]);

  const stats = useMemo<StatCardConfig[]>(() => {
    const totalSales = orders.reduce(
      (sum, o) => sum + parseFloat(o.total || "0"),
      0
    );
    const avgOrder = orders.length > 0 ? totalSales / orders.length : 0;
    const pendingQuotes = quotes.filter(
      (q) => q.status === "pending_approval" || q.status === "draft"
    ).length;

    const lastActivity = [...orders, ...quotes]
      .map((item) => new Date(item.createdAt))
      .sort((a, b) => b.getTime() - a.getTime())[0];
    const lastContactStr = lastActivity
      ? formatDistanceToNow(lastActivity, { addSuffix: false })
      : "Never";

    const baseStats: StatCardConfig[] = [
      {
        key: "quotes",
        label: "QUOTES",
        value: quotes.length.toString(),
        trend: 8.5,
        trendType: "up" as const,
        icon: FileText,
        iconBg: "bg-amber-500",
      },
      {
        key: "orders",
        label: "ORDERS",
        value: orders.length.toString(),
        trend: 15.2,
        trendType: "up" as const,
        icon: ShoppingCart,
        iconBg: "bg-purple-500",
      },
      {
        key: "sales",
        label: "SALES",
        value: `$${(totalSales / 1000).toFixed(1)}k`,
        trend: 12.3,
        trendType: "up" as const,
        icon: DollarSign,
        iconBg: "bg-teal-500",
      },
      {
        key: "avgOrder",
        label: "AVG ORDER",
        value: `$${(avgOrder / 1000).toFixed(1)}k`,
        trend: -2.1,
        trendType: "down" as const,
        icon: TrendingUp,
        iconBg: "bg-blue-500",
      },
    ];

    if (isEmbedded) {
      return baseStats;
    }

    return [
      ...baseStats,
      {
        key: "pending",
        label: "PENDING QUOTES",
        value: pendingQuotes.toString(),
        icon: Clock,
        iconBg: "bg-orange-500",
        highlight: true,
      },
      {
        key: "lastContact",
        label: "LAST CONTACT",
        value: lastContactStr,
        subtext: "Follow-up recommended",
        icon: Calendar,
        iconBg: "bg-pink-500",
        highlight: true,
      },
      {
        key: "rank",
        label: "CUSTOMER RANK",
        value: "#12",
        subtext: "of 247",
        icon: Star,
        iconBg: "bg-emerald-500",
        highlight: true,
      },
    ];
  }, [customer, orders, quotes, invoices, period, isEmbedded]);

  // Filter stats based on visibility
  const visibleStatsData = stats.filter((stat) => visibleStats.includes(stat.key));

  // All possible stat keys for the visibility controls
  const allStatKeys = stats.map((s) => ({ key: s.key, label: s.label }));

  const toggleStatVisibility = (key: string) => {
    setVisibleStats((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const selectAllStats = () => {
    setVisibleStats(allStatKeys.map((s) => s.key));
  };

  const resetStatsVisibility = () => {
    setVisibleStats(["quotes", "orders", "sales", "avgOrder", "pending", "lastContact", "rank"]);
  };

  return (
    <div className={cn(
      "grid gap-1.5",
      isEmbedded ? "grid-cols-4" : "grid-cols-2 sm:grid-cols-4 xl:grid-cols-8"
    )}>
      {/* First slot: Overview Controls Card (only in full mode) */}
      {!isEmbedded && (
        <div
          className="rounded-titan-md border bg-titan-bg-card border-titan-border-subtle px-2.5 py-2 flex flex-col justify-between"
        >
          {/* Top row: Overview label + settings gear */}
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[9px] font-medium text-titan-text-muted uppercase tracking-wider">
              OVERVIEW
            </span>
            <Popover>
              <PopoverTrigger asChild>
                <button className="w-5 h-5 rounded-titan-sm bg-slate-700 hover:bg-slate-600 flex items-center justify-center transition-colors">
                  <Settings2 className="w-2.5 h-2.5 text-white" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-64 p-3 bg-titan-bg-card border-titan-border" align="start">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-semibold text-titan-text-primary">Visible Stats</h4>
                    <div className="flex gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={selectAllStats}
                        className="h-6 px-2 text-xs text-titan-text-secondary hover:text-titan-text-primary"
                      >
                        All
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={resetStatsVisibility}
                        className="h-6 px-2 text-xs text-titan-text-secondary hover:text-titan-text-primary"
                      >
                        Reset
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-2">
                    {allStatKeys.map((stat) => (
                      <div key={stat.key} className="flex items-center gap-2">
                        <Checkbox
                          id={`stat-${stat.key}`}
                          checked={visibleStats.includes(stat.key)}
                          onCheckedChange={() => toggleStatVisibility(stat.key)}
                        />
                        <WorkspaceLabel
                          htmlFor={`stat-${stat.key}`}
                          className="text-sm text-titan-text-primary cursor-pointer flex-1"
                        >
                          {stat.label}
                        </WorkspaceLabel>
                      </div>
                    ))}
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          {/* Time period selector pills - horizontal compact */}
          <div className="flex gap-1">
            {(["month", "year", "all"] as const).map((p) => (
              <button
                key={p}
                onClick={() => onPeriodChange(p)}
                className={cn(
                  "px-2 py-1 rounded-titan-sm text-[10px] font-medium transition-colors",
                  period === p
                    ? "bg-titan-accent text-white shadow-titan-sm"
                    : "bg-titan-bg-card-elevated text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-highlight"
                )}
              >
                {p === "month" ? "Month" : p === "year" ? "Year" : "All"}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Visible stat cards */}
      {visibleStatsData.map((stat) => (
        <StatCard key={stat.key} stat={stat} compact={isEmbedded} />
      ))}
    </div>
  );
}

const CUSTOMER_ORDER_COLUMNS: (ColumnConfig & { sortable: boolean })[] = [
  { id: "orderNumber", label: "Order #", visible: true, sortable: true, order: 0, width: 150, maxWidth: null },
  { id: "poNumber", label: "PO #", visible: true, sortable: true, order: 1, width: 150, maxWidth: null },
  { id: "jobName", label: "Job Name", visible: true, sortable: true, order: 2, width: 230, autoSizing: { grow: 3 }, maxWidth: null },
  { id: "date", label: "Date", visible: true, sortable: true, order: 3, width: 150, maxWidth: null },
  { id: "product", label: "Product", visible: true, sortable: true, order: 4, width: 200, autoSizing: { grow: 2 }, maxWidth: null },
  { id: "amount", label: "Amount", visible: true, sortable: true, order: 5, width: 150, maxWidth: null },
  { id: "status", label: "Status", visible: true, sortable: true, order: 6, width: 150, maxWidth: null },
  { id: "invoice", label: "Invoice", visible: true, sortable: false, order: 7, width: 180, maxWidth: null },
  { id: "actions", label: "Actions", visible: true, sortable: false, order: 8, width: 370, fixedWidth: true },
];

function readCustomerOrderColumns() {
  const visible = JSON.parse(localStorage.getItem("customerOrders_visibleColumns") ?? "null");
  const order = JSON.parse(localStorage.getItem("customerOrders_columnOrder") ?? "null");
  const widths = JSON.parse(localStorage.getItem("customerOrders_columnSizing") ?? "{}");
  return CUSTOMER_ORDER_COLUMNS.map((column, index) => {
    const position = Array.isArray(order) ? order.indexOf(column.id) : -1;
    return {
      id: column.id,
      width: widths?.[column.id],
      order: position < 0 ? (Array.isArray(order) ? order.length : 0) + index : position,
      visible: Array.isArray(visible) && visible.length
        ? visible.includes(column.id) || column.id === "jobName" || column.id === "invoice"
        : column.visible,
    };
  });
}

function OrdersTable({
  customerId,
  orders,
  searchQuery,
  statusFilter,
  compact,
  customerName,
  quoteCount,
  invoiceFilter,
}: {
  customerId: string;
  orders: Order[];
  searchQuery: string;
  statusFilter: string;
  compact?: boolean;
  customerName?: string;
  quoteCount?: number;
  invoiceFilter?: "all" | "no_invoice" | "has_invoice";
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { user, isAdmin } = useAuth();
  const [overrideTarget, setOverrideTarget] = useState<CloseJobOverrideTarget | null>(null);
  const isAdminOrOwner = Boolean(isAdmin || ["owner", "admin"].includes(String(user?.role || "").toLowerCase()));
  const orderTableRef = useRef<HTMLTableElement>(null);
  const layout = useTableColumnConfig("customerOrders", CUSTOMER_ORDER_COLUMNS, readCustomerOrderColumns);
  const sizing = useConfiguredColumnLayout(layout, orderTableRef, { hiddenColumn: compact ? "product" : undefined });
  const { renderedColumns } = sizing;
  const [sorting, setSorting] = useState<Array<{ id: string; desc: boolean }>>([]);
  const [draggedColumn, setDraggedColumn] = useState<string | null>(null);
  const resetToDefault = () => {
    sizing.editorProps.onReset();
    setSorting([]);
  };

  // Sorting handlers
  const handleSort = (columnId: string, shiftKey: boolean) => {
    const column = CUSTOMER_ORDER_COLUMNS.find(col => col.id === columnId);
    if (!column?.sortable) return;
    
    setSorting(prev => {
      const existing = prev.find(s => s.id === columnId);
      
      if (shiftKey) {
        // Multi-sort: shift+click adds/modifies this column in the sort order
        if (existing) {
          if (existing.desc) {
            // Remove from sorting
            return prev.filter(s => s.id !== columnId);
          } else {
            // Toggle to desc
            return prev.map(s => s.id === columnId ? { ...s, desc: true } : s);
          }
        } else {
          // Add as asc
          return [...prev, { id: columnId, desc: false }];
        }
      } else {
        // Single sort: replace all sorting with this column
        if (existing && prev.length === 1) {
          if (existing.desc) {
            // Remove sorting
            return [];
          } else {
            // Toggle to desc
            return [{ id: columnId, desc: true }];
          }
        } else {
          // Set as asc
          return [{ id: columnId, desc: false }];
        }
      }
    });
  };
  
  // Drag and drop handlers
  const handleDragStart = (event: React.DragEvent, columnId: string) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", columnId);
    setDraggedColumn(columnId);
  };
  
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };
  
  const handleDrop = (targetColumnId: string) => {
    if (!draggedColumn || draggedColumn === targetColumnId) {
      setDraggedColumn(null);
      return;
    }
    
    const columns = [...layout.columns];
    const from = columns.findIndex(column => column.id === draggedColumn);
    const to = columns.findIndex(column => column.id === targetColumnId);
    const [column] = columns.splice(from, 1);
    columns.splice(to, 0, column);
    layout.setColumns(columns.map((entry, order) => ({ ...entry, order })));
    setDraggedColumn(null);
  };
  
  const filteredOrders = useMemo(() => {
    let result = orders.filter((order: any) => {
      const matchesSearch =
        !searchQuery ||
        documentNumberMatchesSearch({
          query: searchQuery,
          displayNumber: order.displayNumber,
          numberCore: order.numberCore,
          legacyNumber: order.orderNumber,
        }) ||
        order.poNumber?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        order.label?.toLowerCase().includes(searchQuery.toLowerCase());
      const matchesStatus = statusFilter === "all"
        || (statusFilter === CUSTOMER_ORDER_PRODUCTION_COMPLETE_FILTER
          ? order.state === "production_complete"
          : order.status === statusFilter);
      return matchesSearch && matchesStatus;
    });
    
    // Apply sorting
    if (sorting.length > 0) {
      result = [...result].sort((a: any, b: any) => {
        for (const sort of sorting) {
          let aVal: any;
          let bVal: any;
          
          switch (sort.id) {
            case "orderNumber":
              aVal = (a.numberCore ?? Number.parseInt(String(a.orderNumber || ""), 10)) || 0;
              bVal = (b.numberCore ?? Number.parseInt(String(b.orderNumber || ""), 10)) || 0;
              break;
            case "poNumber":
              aVal = a.poNumber || "";
              bVal = b.poNumber || "";
              break;
            case "date":
              aVal = new Date(a.createdAt).getTime();
              bVal = new Date(b.createdAt).getTime();
              break;
            case "jobName":
              aVal = a.label || "";
              bVal = b.label || "";
              break;
            case "product":
              const aProduct = a.lineItems?.[0]?.description || a.lineItems?.[0]?.productName || "";
              const bProduct = b.lineItems?.[0]?.description || b.lineItems?.[0]?.productName || "";
              aVal = aProduct.toLowerCase();
              bVal = bProduct.toLowerCase();
              break;
            case "amount":
              aVal = parseFloat(a.total || "0");
              bVal = parseFloat(b.total || "0");
              break;
            case "status":
              aVal = a.status || "";
              bVal = b.status || "";
              break;
            default:
              continue;
          }
          
          if (aVal < bVal) return sort.desc ? 1 : -1;
          if (aVal > bVal) return sort.desc ? -1 : 1;
        }
        return 0;
      });
    }
    
    return result;
  }, [orders, searchQuery, statusFilter, sorting]);
  const orderNavigationSource = useMemo(() => {
    const params = new URLSearchParams({ customerId, page: "1", pageSize: "50" });
    if (searchQuery) params.set("search", searchQuery);
    if (statusFilter === CUSTOMER_ORDER_PRODUCTION_COMPLETE_FILTER) {
      params.set("state", "production_complete");
    } else if (statusFilter !== "all") {
      params.set("status", statusFilter);
    }
    if (invoiceFilter && invoiceFilter !== "all") params.set("invoice", invoiceFilter);
    const primarySort = sorting.length === 1 ? sorting[0] : null;
    const canonicalSortBy = primarySort?.id === "orderNumber" || primarySort?.id === "amount" || primarySort?.id === "status"
      ? ({ orderNumber: "orderNumber", amount: "total", status: "status" } as const)[primarySort.id]
      : undefined;
    if (canonicalSortBy) {
      params.set("sortBy", canonicalSortBy);
      params.set("sortDir", primarySort!.desc ? "desc" : "asc");
    }
    return `/orders?${params.toString()}`;
  }, [customerId, invoiceFilter, searchQuery, sorting, statusFilter]);
  const orderReturnParams = new URLSearchParams({ tab: "orders" });
  if (searchQuery) orderReturnParams.set("search", searchQuery);
  if (statusFilter !== "all") orderReturnParams.set("status", statusFilter);
  if (invoiceFilter && invoiceFilter !== "all") orderReturnParams.set("invoice", invoiceFilter);
  const orderReturnPath = `${ROUTES.customers.detail(customerId)}?${orderReturnParams.toString()}`;
  const orderDetailPath = (order: Order) => buildListDetailPath(
    "order",
    order.id,
    orderNavigationSource,
    Math.max(0, filteredOrders.indexOf(order)),
    orderReturnPath,
  );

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
      return data as { data?: { displayNumber?: string | null; invoiceNumber?: string | number | null }; created?: boolean };
    },
    onSuccess: (result, orderId) => {
      queryClient.invalidateQueries({ queryKey: ["orders", "list"] });
      queryClient.invalidateQueries({ queryKey: ["orders", "detail", orderId] });
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      const invoiceNumber = result.data?.displayNumber || result.data?.invoiceNumber;
      toast({
        title: result.created === false ? "Invoice already exists" : "Invoice created",
        description: invoiceNumber
          ? `${result.created === false ? "Using existing" : "Created"} invoice ${invoiceNumber}.`
          : result.created === false ? "The Order was refreshed with its existing invoice." : "The first invoice was created from the Order.",
      });
    },
    onError: (error: Error) => toast({ title: "Invoice not created", description: error.message, variant: "destructive" }),
  });

  if (filteredOrders.length === 0) {
    const isFiltered = searchQuery || statusFilter !== "all" || invoiceFilter !== "all";
    return (
      <div className="py-12 text-center text-titan-text-secondary">
        {isFiltered ? (
          <>
            <p className="text-sm">No orders match your filters.</p>
            <button
              type="button"
              onClick={() => {}}
              className="mt-2 text-xs text-titan-accent hover:underline"
            >
              Clear filters
            </button>
          </>
        ) : (
          <>
            <p className="text-sm">
              No orders yet{customerName ? ` for ${customerName}` : ""}.{" "}
              {quoteCount && quoteCount > 0
                ? `This customer has ${quoteCount} quote${quoteCount === 1 ? "" : "s"} available.`
                : ""}
            </p>
          </>
        )}
      </div>
    );
  }

  const orderedVisibleColumns = renderedColumns.filter(column => column.visible && !(compact && column.id === "product"));
  const tableWidth = orderedVisibleColumns.reduce((sum, column) => sum + (column.width ?? 120), 0);

  return (
    <>
      <div className="flex justify-end pb-2">
        <ConfiguredColumnEditor {...sizing.editorProps} onReset={resetToDefault} />
      </div>
      <div role="region" aria-label="Customer orders table" tabIndex={0} className="w-full min-w-0 overflow-x-auto rounded-titan-xl border border-titan-border-subtle bg-titan-bg-card">
        <table ref={orderTableRef} className={configuredTableClassName} style={{ width: tableWidth }}>
          <colgroup>
            {orderedVisibleColumns.map(column => <col key={column.id} style={{ width: column.width }} />)}
          </colgroup>
          <thead>
            <tr className="bg-titan-bg-card-elevated border-b border-titan-border-subtle">
              {orderedVisibleColumns.map(column => {
                const { id } = column;
                const label = columnHeading(column);
                const sortable = CUSTOMER_ORDER_COLUMNS.find(col => col.id === id)?.sortable;
                const sortPosition = sorting.findIndex(entry => entry.id === id);
                const primarySort = sorting[sortPosition];
                return <ConfiguredColumnHead key={id} label={label} width={column.width}
                  sort={primarySort ? primarySort.desc ? "desc" : "asc" : "none"}
                  sortIndex={sorting.length > 1 && sortPosition >= 0 ? sortPosition + 1 : undefined}
                  onSort={sortable ? shift => handleSort(id, shift) : undefined}
                  onDragOver={handleDragOver} onDrop={() => handleDrop(id)}
                  className={draggedColumn === id ? "opacity-50" : undefined}
                  resize={column.fixedWidth ? undefined : (width, save) => sizing.resize(id, width, save)}
                  accessory={id === "actions" ? undefined : (
                    <span draggable title={`Reorder ${label}`} className="inline-flex shrink-0 cursor-grab"
                      onDragStart={event => handleDragStart(event, id)} onDragEnd={() => setDraggedColumn(null)}>
                      <GripVertical className="size-3 text-titan-text-muted" aria-hidden="true" />
                    </span>
                  )} />;
              })}
            </tr>
          </thead>
        <tbody>
          {filteredOrders.map((order: any) => {
            const lineItems = order.lineItems || [];
            const firstProduct = lineItems[0]?.description || lineItems[0]?.productName || "—";
            
            const renderCell = (columnId: string) => {
              switch (columnId) {
                case "orderNumber":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId}>
                      <span className="text-titan-sm font-medium text-titan-accent">
                        {resolveDocumentDisplayNumber({
                          displayNumber: order.displayNumber,
                          numberCore: order.numberCore,
                          legacyNumber: order.orderNumber,
                        }) || order.orderNumber}
                      </span>
                    </ResizableTableCell>
                  );
                
                case "poNumber":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId}>
                      <span className="block truncate text-titan-sm font-mono text-titan-text-secondary" title={order.poNumber || undefined}>
                        {order.poNumber || "—"}
                      </span>
                    </ResizableTableCell>
                  );

                case "jobName": {
                  const jobName = order.label || "—";
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId}>
                      <span className="block truncate text-titan-sm text-titan-text-primary" title={order.label || undefined}>
                        {jobName}
                      </span>
                    </ResizableTableCell>
                  );
                }
                  
                case "date":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId} className="text-titan-text-secondary">
                      {formatDate(order.createdAt)}
                    </ResizableTableCell>
                  );
                  
                case "product":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId}>
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 shrink-0 bg-purple-500/20 rounded-titan-sm flex items-center justify-center">
                          <Package className="w-3 h-3 text-purple-400" />
                        </div>
                      <span className="text-titan-sm text-titan-text-primary truncate" title={firstProduct}>
                          {firstProduct}
                        </span>
                      </div>
                    </ResizableTableCell>
                  );
                  
                case "amount":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId} className="font-medium text-titan-success">
                      {formatCurrency(order.total)}
                    </ResizableTableCell>
                  );
                  
                case "status":
                  return (
                    <ResizableTableCell key={columnId} columnId={columnId} className="[&_button]:max-w-full">
                      <OrdersListStatusCell row={order} compactCompletionWarning />
                    </ResizableTableCell>
                  );

                case "invoice": {
                  const linkedInvoices = order.invoiceSummary?.invoices ?? [];
                  const primaryInvoice = linkedInvoices[0];
                  if (!primaryInvoice) {
                    return <ResizableTableCell key={columnId} columnId={columnId}><span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-titan-xs font-medium text-slate-700">No Invoice</span></ResizableTableCell>;
                  }
                  const invoiceLabel = primaryInvoice.displayNumber || String(primaryInvoice.invoiceNumber ?? "Invoice");
                  return <ResizableTableCell key={columnId} columnId={columnId} onClick={(event) => event.stopPropagation()}><div className="flex items-center gap-1.5"><WorkspaceLink to={ROUTES.invoices.detail(primaryInvoice.id)} className="text-titan-sm font-medium text-titan-accent hover:underline">{invoiceLabel}</WorkspaceLink>{linkedInvoices.length > 1 ? <span className="text-xs text-titan-text-secondary">+{linkedInvoices.length - 1}</span> : null}</div></ResizableTableCell>;
                }
                  
                  case "actions":
                    return (
                    <td key={columnId} className="whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center gap-1 [&_button]:h-7 [&_button]:px-2 [&_button]:text-xs">
                        {(order.invoiceSummary?.invoiceCount ?? 0) === 0 ? <Button variant="outline" size="sm" disabled={!order.invoiceCreationEligibility?.canCreate || createFirstInvoiceMutation.isPending} title={order.invoiceCreationEligibility?.canCreate ? "Create the first linked invoice" : order.invoiceCreationEligibility?.reason || "This Order cannot create an invoice."} onClick={() => createFirstInvoiceMutation.mutate(order.id)}>{createFirstInvoiceMutation.isPending ? "Creating…" : "Create Invoice"}</Button> : null}
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => navigate(orderDetailPath(order))}
                          aria-label={`View order ${order.orderNumber}`}
                        >
                          <Eye className="size-3.5" />View Order
                        </Button>
                        <Button variant="outline" size="sm" onClick={() => window.open(ROUTES.orders.traveler(order.id), "_blank", "noopener,noreferrer")} aria-label={`Open traveler for order ${order.orderNumber}`}>
                          <Ticket className="size-3.5" />Traveler
                        </Button>
                        <CloseJobOverrideAction target={{
                            orderId: order.id,
                            orderNumber: order.orderNumber,
                            jobName: order.label,
                            purchaseOrderNumber: order.poNumber,
                            customerName: customerName || null,
                            jobStatus: getOrderJobStatus({ orderId: order.id, orderState: order.state, orderStatus: order.status, orderStatusPillValue: order.statusPillValue, orderFulfillmentStatus: order.fulfillmentStatus }),
                          }} isAdminOrOwner={isAdminOrOwner} onOpen={setOverrideTarget} />
                      </div>
                    </td>
                  );
                  
                default:
                  return null;
              }
            };

            return (
              <tr
                key={order.id}
                className="border-b border-titan-border-subtle last:border-0 hover:bg-titan-bg-table-row transition-colors cursor-pointer"
                onClick={() => navigate(orderDetailPath(order))}
              >
                {orderedVisibleColumns.map(({ id }) => renderCell(id))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>


    <CloseJobOverrideDialog target={overrideTarget} onOpenChange={(open) => !open && setOverrideTarget(null)} />
  </>
  );
}

function QuotesTable({
  quotes,
  searchQuery,
  statusFilter,
  compact,
  customerName,
}: {
  quotes: any[];
  searchQuery: string;
  statusFilter: string;
  compact?: boolean;
  customerName?: string;
}) {
  const navigate = useNavigate();

  const filteredQuotes = useMemo(() => {
    return quotes.filter((quote) => {
      const matchesSearch =
        !searchQuery ||
        documentNumberMatchesSearch({
          query: searchQuery,
          displayNumber: quote.displayNumber,
          numberCore: quote.numberCore,
          legacyNumber: quote.quoteNumber,
        });
      const matchesStatus =
        statusFilter === "all" || quote.status === statusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [quotes, searchQuery, statusFilter]);

  if (filteredQuotes.length === 0) {
    const isFiltered = searchQuery || statusFilter !== "all";
    return (
      <div className="py-12 text-center text-titan-text-secondary">
        {isFiltered ? (
          <p className="text-sm">No quotes match your filters.</p>
        ) : (
          <p className="text-sm">
            No quotes yet{customerName ? ` for ${customerName}` : ""}.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="bg-titan-bg-card border border-titan-border-subtle rounded-titan-xl overflow-hidden">
      <table className="w-full">
        <thead>
          <tr className="bg-titan-bg-card-elevated border-b border-titan-border-subtle">
            <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
              Quote #
            </th>
            <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
              Date
            </th>
            {!compact && (
              <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
                Description
              </th>
            )}
            <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
              Total
            </th>
            <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
              Status
            </th>
            <th className="px-4 py-3 text-left text-titan-xs font-semibold text-titan-text-muted uppercase tracking-wider">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {filteredQuotes.map((quote: any) => {
            const firstLine = quote.lineItems?.[0]?.description || "Quote items";

            return (
              <tr
                key={quote.id}
                className="border-b border-titan-border-subtle last:border-0 hover:bg-titan-bg-table-row transition-colors cursor-pointer"
                onClick={() => navigate(ROUTES.quotes.detail(quote.id))}
              >
                <td className="px-4 py-3">
                  <span className="text-titan-sm font-medium text-titan-accent">
                    {resolveDocumentDisplayNumber({
                      displayNumber: quote.displayNumber,
                      numberCore: quote.numberCore,
                      legacyNumber: quote.quoteNumber,
                    }) || "Draft"}
                  </span>
                </td>
                <td className="px-4 py-3 text-titan-sm text-titan-text-secondary">
                  {formatDate(quote.createdAt)}
                </td>
                {!compact && (
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className="w-6 h-6 bg-amber-500/20 rounded-titan-sm flex items-center justify-center">
                        <FileText className="w-3 h-3 text-amber-400" />
                      </div>
                      <span className="text-titan-sm text-titan-text-primary truncate max-w-[250px]">
                        {firstLine}
                      </span>
                    </div>
                  </td>
                )}
                <td className="px-4 py-3 text-titan-sm font-medium text-titan-success">
                  {formatCurrency(quote.totalPrice)}
                </td>
                <td className="px-4 py-3">
                  <span
                    className={cn(
                      "inline-flex items-center px-2 py-0.5 rounded-full text-titan-xs font-medium border",
                      getStatusStyle(quote.status || "draft")
                    )}
                  >
                    {formatStatusLabel(quote.status || "draft")}
                  </span>
                </td>
                <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated"
                      onClick={() => navigate(ROUTES.quotes.detail(quote.id))}
                    >
                      <Eye className="w-4 h-4" />
                    </Button>
                    {!compact && (
                      <>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated">
                          <Download className="w-4 h-4" />
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" className="h-8 w-8 text-titan-text-secondary hover:text-titan-text-primary hover:bg-titan-bg-card-elevated">
                              <MoreHorizontal className="w-4 h-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="bg-titan-bg-card border-titan-border">
                            <DropdownMenuItem className="text-titan-text-primary hover:bg-titan-bg-card-elevated">Convert to Order</DropdownMenuItem>
                            <DropdownMenuItem className="text-titan-text-primary hover:bg-titan-bg-card-elevated">Send Email</DropdownMenuItem>
                            <DropdownMenuItem className="text-titan-text-primary hover:bg-titan-bg-card-elevated">Duplicate</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const CUSTOMER_INVOICE_PAYMENT_COLUMN_WIDTH = 48;

const CUSTOMER_INVOICE_COLUMNS: ColumnConfig[] = [
  { id: "invoiceNumber", label: "Invoice #", visible: true, order: 0, locked: true, width: 140, maxWidth: null },
  { id: "jobOrder", label: "Job / Order", visible: true, order: 1, width: 220, autoSizing: { grow: 1 }, maxWidth: null },
  { id: "poNumber", label: "PO / Reference", visible: true, order: 2, width: 130, maxWidth: null },
  { id: "orderNumber", label: "Order #", visible: true, order: 3, width: 130, maxWidth: null },
  { id: "invoiceDate", label: "Invoice Date", visible: true, order: 4, width: 145, maxWidth: null },
  { id: "lastSent", label: "Last Sent", visible: true, order: 5, width: 145, maxWidth: null },
  { id: "dueDate", label: "Due Date", visible: true, order: 6, width: 135, maxWidth: null },
  { id: "approval", label: "Approval", visible: true, order: 7, width: 130, maxWidth: null },
  { id: "jobStatus", label: "Job Status", visible: true, order: 8, width: 150, maxWidth: null },
  { id: "total", label: "Total", visible: true, order: 9, width: 120, maxWidth: null },
  { id: "balance", label: "Remaining Balance", visible: true, order: 10, width: 150, maxWidth: null },
  { id: "invoiceStatus", label: "Invoice Status", visible: true, order: 11, width: 150, maxWidth: null },
  { id: "actions", label: "Actions", visible: true, order: 12, locked: true, width: 270, minWidth: 200, maxWidth: 500 },
  { id: "daysOverdue", label: "Days Overdue", visible: true, order: 13, width: 135, maxWidth: null },
];

function receivableMoney(cents: number, currency = "USD") {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: currency === "USD" ? "symbol" : "code" }).format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}

export function InvoicesTable({
  customerId,
  searchQuery,
  statusFilter,
  customerName,
  drillDown = false,
}: {
  customerId: string;
  searchQuery: string;
  statusFilter: string;
  customerName?: string;
  drillDown?: boolean;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeOrganization = useActiveOrganizationRole();
  const { user, isAdmin } = useAuth();
  const { toast } = useToast();
  const approveInvoices = useApproveInvoicesForAccounting();
  const organizationId = user?.lastActiveOrgId;
  // Share the exact effective-permission query/cache used by the Invoices page.
  const { data: bulkPermissions } = useQuery<InvoiceBulkActionPermissions>({
    queryKey: ["invoice-bulk-action-permissions", user?.id, activeOrganization.activeOrgId ?? user?.lastActiveOrgId],
    enabled: Boolean(user?.id),
    queryFn: async () => {
      const response = await apiFetch('/api/invoices/bulk-action-permissions');
      if (!response.ok) throw new Error('Unable to load Invoice permissions.');
      const body = await response.json();
      return body.data;
    },
    staleTime: 0,
  });
  const canTakePayment = bulkPermissions?.payment === true;
  const [paymentSelection, setPaymentSelection] = useState<{ scope: string; entries: Map<string, CustomerInvoicePaymentSelection> } | null>(null);
  const [paymentDialog, setPaymentDialog] = useState<{ scope: string; entries: CustomerInvoicePaymentSelection[]; ids: string[] } | null>(null);
  const [matchingRequest, setMatchingRequest] = useState<AbortController | null>(null);
  const [selectionError, setSelectionError] = useState("");
  const selectionAnchor = useRef<string | null>(null);
  const checkboxClick = useRef<{ id: string; shift: boolean } | null>(null);
  const columnConfig = useTableColumnConfig(`customer_detail_invoices:org_${organizationId || "unknown"}:user_${user?.id || "anonymous"}`, CUSTOMER_INVOICE_COLUMNS);
  const invoiceTableRef = useRef<HTMLTableElement>(null);
  const sizing = useConfiguredColumnLayout(columnConfig, invoiceTableRef, {
    leadingWidth: canTakePayment ? CUSTOMER_INVOICE_PAYMENT_COLUMN_WIDTH : 0,
  });
  const { renderedColumns } = sizing;
  const [overrideTarget, setOverrideTarget] = useState<CloseJobOverrideTarget | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sortPreference, setSortPreference] = useState<CustomerInvoiceTableSortPreference>(() => readCustomerInvoiceTableSortPreference(user?.id, organizationId));
  const [drillDownSort, setDrillDownSort] = useState<CustomerInvoiceTableSortPreference>({ version: 1, sortBy: "dueDate", sortDir: "asc" });
  const sort = drillDown ? drillDownSort : sortPreference;
  const isAdminOrOwner = Boolean(isAdmin || ["owner", "admin"].includes(String(user?.role || "").toLowerCase()));

  // Layout and sort settings are personal operator preferences. They are
  // deliberately keyed without a customer id so a backlog workflow carries
  // across Customer A, Customer B, and browser navigation.
  useEffect(() => {
    setSortPreference(readCustomerInvoiceTableSortPreference(user?.id, organizationId));
  }, [organizationId, user?.id]);

  useEffect(() => {
    setPage(1);
  }, [customerId, searchQuery, statusFilter]);

  const updateSort = (sortBy: CustomerInvoiceSortField) => {
    const next: CustomerInvoiceTableSortPreference = {
      version: 1,
      sortBy,
      sortDir: sort.sortBy === sortBy && sort.sortDir === "asc" ? "desc" : "asc",
    };
    if (drillDown) setDrillDownSort(next);
    else {
      setSortPreference(next);
      persistCustomerInvoiceTableSortPreference(user?.id, organizationId, next);
    }
    setPage(1);
  };

  const resetTable = () => {
    sizing.editorProps.onReset();
    if (drillDown) setDrillDownSort({ version: 1, sortBy: "dueDate", sortDir: "asc" });
    else {
      clearCustomerInvoiceTableSortPreference(user?.id, organizationId);
      setSortPreference(DEFAULT_CUSTOMER_INVOICE_TABLE_SORT);
    }
    setPage(1);
  };

  const customerInvoiceFilter = normalizeCustomerInvoiceFilter(statusFilter);
  const invoicePage = useCustomerInvoicesPage({
    customerId,
    customerInvoiceFilter,
    search: searchQuery || undefined,
    sortBy: customerInvoiceSortApiField(sort.sortBy),
    sortDir: sort.sortDir,
    page,
    pageSize,
  });
  const invoices = invoicePage.data?.items ?? [];
  const pagination = invoicePage.data?.pagination;
  // A selection snapshots exact balances for this customer and filter across pages.
  const paymentScope = JSON.stringify([customerId, user?.id, activeOrganization.activeOrgId ?? organizationId, searchQuery.trim(), customerInvoiceFilter]);
  useEffect(() => {
    setPaymentSelection(null);
    setPaymentDialog(null);
    setSelectionError("");
  }, [paymentScope, canTakePayment]);
  useEffect(() => {
    selectionAnchor.current = null;
    checkboxClick.current = null;
  }, [paymentScope, page, pageSize, sort]);
  useEffect(() => () => matchingRequest?.abort(), [matchingRequest, paymentScope, canTakePayment]);
  useEffect(() => { if (pagination && pagination.page !== page) setPage(pagination.page); }, [page, pagination]);

  const selected = paymentSelection?.scope === paymentScope ? paymentSelection.entries : new Map<string, CustomerInvoicePaymentSelection>();
  const selectedTotals = new Map<string, number>();
  for (const entry of selected.values()) selectedTotals.set(entry.currency, (selectedTotals.get(entry.currency) ?? 0) + entry.remainingCents);
  const selectedAmount = Array.from(selectedTotals).map(([currency, cents]) => receivableMoney(cents, currency)).join(" · ");
  const payableInvoices = invoices.filter(inv => inv.customerReceivable && !inv.customerReceivable.paymentBlockReason);
  const payableIds = new Set(payableInvoices.map(inv => inv.id));
  const pageSelectedCount = payableInvoices.filter(inv => selected.has(inv.id)).length;
  const filteredTotals = invoicePage.data?.totals ?? [];
  const payableMatches = filteredTotals.reduce((total, row) => total + row.payableCount, 0);
  const blockedTotals = filteredTotals.filter(row => row.blockedCount > 0);
  const paymentOpen = canTakePayment && paymentDialog?.scope === paymentScope;
  const updateSelection = (nextIds: ReadonlySet<string>) => {
    const next = new Map(selected);
    for (const id of next.keys()) if (!nextIds.has(id)) next.delete(id);
    for (const invoice of payableInvoices) {
      if (!nextIds.has(invoice.id) || next.has(invoice.id)) continue;
      const { currency, remainingCents } = invoice.customerReceivable!;
      next.set(invoice.id, { invoiceId: invoice.id, currency, remainingCents });
    }
    setPaymentSelection({ scope: paymentScope, entries: next });
  };
  const selectPage = (checked: boolean) => {
    const ids = new Set(selected.keys());
    for (const invoice of payableInvoices) {
      if (checked) ids.add(invoice.id);
      else ids.delete(invoice.id);
    }
    updateSelection(ids);
  };
  const selectInvoice = (invoiceId: string, checked: boolean) => {
    const click = checkboxClick.current;
    checkboxClick.current = null;
    const result = applyVisibleRowSelection({
      currentSelection: new Set(selected.keys()), rows: invoices, getId: inv => inv.id,
      anchorId: selectionAnchor.current, targetId: invoiceId, checked,
      shiftKey: click?.id === invoiceId && click.shift,
      isSelectable: inv => payableIds.has(inv.id) || (!checked && selected.has(inv.id)),
    });
    selectionAnchor.current = result.nextAnchorId;
    updateSelection(result.selectedIds);
  };
  const selectMatching = async () => {
    const request = new AbortController();
    setMatchingRequest(request);
    setSelectionError("");
    const params = new URLSearchParams({ customerId, filter: customerInvoiceFilter });
    if (searchQuery.trim()) params.set("search", searchQuery.trim());
    try {
      const response = await apiFetch(`/api/invoices/customer-payment/matching?${params}`, { signal: request.signal });
      if (!response.ok) throw new Error("Unable to select matching invoices. Try again.");
      const body: { data: CustomerInvoicePaymentSelection[] } = await response.json();
      if (request.signal.aborted) return;
      selectionAnchor.current = null;
      setPaymentSelection({ scope: paymentScope, entries: new Map(body.data.map(entry => [entry.invoiceId, entry])) });
    } catch (error) {
      if (!request.signal.aborted) setSelectionError(error instanceof Error ? error.message : "Unable to select matching invoices.");
    } finally {
      setMatchingRequest(current => current === request ? null : current);
    }
  };
  const openPayment = (entries: CustomerInvoicePaymentSelection[]) => {
    if (!canTakePayment || paymentOpen || entries.length === 0 || entries.length > CUSTOMER_PAYMENT_INVOICE_LIMIT) return;
    setPaymentDialog({ scope: paymentScope, entries, ids: entries.map(entry => entry.invoiceId) });
  };
  const paymentSucceeded = () => {
    setPaymentSelection(null);
    setPaymentDialog(null);
    // The existing dialog owns payment success; this entry point only refreshes views.
    for (const queryKey of [
      ["invoices"], ["/api/customers"], [`/api/customers/${customerId}`],
      ["/api/customers", customerId, "activity"], [`/api/customers/${customerId}/transactions`],
      ["customer-current-statement", customerId], ["customerFinancialExposure"], ["payments"], ["accounts-receivable-report"],
      ["orders"], ["/api/operational-summary"], ["/api/timeline"],
    ]) void queryClient.invalidateQueries({ queryKey });
  };
  const { setTableViewport, dataColumns, actionsColumn, tableWidth, actionsWidth, spareWidth, columnCount, renderResizeHandle } =
    useInvoiceTableWidths(renderedColumns, sizing.resize, canTakePayment ? CUSTOMER_INVOICE_PAYMENT_COLUMN_WIDTH : 0);
  const tableColumns = actionsColumn ? [...dataColumns, null, actionsColumn] : dataColumns;
  const invoiceNavigationSource = useMemo(() => {
    const params = new URLSearchParams({ customerId, customerInvoiceFilter, page: String(page), pageSize: String(pageSize), sortBy: customerInvoiceSortApiField(sort.sortBy), sortDir: sort.sortDir });
    params.set("includePaidHistorical", "1");
    params.set("includeCanceled", "1");
    if (searchQuery) params.set("search", searchQuery);
    return `/invoices?${params.toString()}`;
  }, [customerId, customerInvoiceFilter, page, pageSize, searchQuery, sort.sortBy, sort.sortDir]);
  const invoiceReturnParams = new URLSearchParams({ tab: "invoices" });
  if (searchQuery) invoiceReturnParams.set("search", searchQuery);
  if (statusFilter !== "all") invoiceReturnParams.set("status", statusFilter);
  const invoiceReturnPath = `${ROUTES.customers.detail(customerId)}?${invoiceReturnParams.toString()}`;
  const invoiceDetailPath = (invoice: InvoiceListItem) => buildListDetailPath(
    "invoice",
    invoice.id,
    invoiceNavigationSource,
    (page - 1) * pageSize + Math.max(0, invoices.indexOf(invoice)),
    invoiceReturnPath,
  );

  const approvalLabel = (invoice: any) => {
    const currentVersion = Number(invoice.invoiceVersion || 1);
    if (invoice.accountingApprovedAt && !invoice.accountingApprovalRevokedAt && Number(invoice.accountingApprovedVersion || 0) === currentVersion) return "Approved";
    return "Not Approved";
  };
  const canApprove = (invoice: any) => !["void", "canceled", "cancelled"].includes(String(invoice.status || "").toLowerCase())
    && String(invoice.importSource || "").toLowerCase() !== "quickbooks"
    && !invoice.isHistorical
    && approvalLabel(invoice) !== "Approved";
  const approve = async (invoice: any) => {
    try {
      await approveInvoices.mutateAsync([invoice.id]);
      toast({ title: "Approved for Accounting" });
    } catch (error) {
      toast({ variant: "destructive", title: "Accounting approval failed", description: error instanceof Error ? error.message : "Unable to approve the invoice." });
    }
  };

  return (
    <>
    <div className="flex flex-wrap items-center justify-between gap-2 px-1 pb-3">
      <p className="text-sm text-titan-text-secondary" aria-live="polite">
        {CUSTOMER_INVOICE_FILTER_LABELS[customerInvoiceFilter]}{pagination && <> · {pagination.totalCount} invoices · {filteredTotals.length ? filteredTotals.map(row => receivableMoney(row.remainingCents, row.currency)).join(" · ") : receivableMoney(0)} remaining</>}
      </p>
      <ConfiguredColumnEditor {...sizing.editorProps} onReset={resetTable} />
    </div>
    {blockedTotals.length > 0 && <p className="mb-3 px-1 text-sm text-titan-text-secondary">
      {blockedTotals.reduce((count, row) => count + row.blockedCount, 0)} invoices with {blockedTotals.map(row => receivableMoney(row.blockedCents, row.currency)).join(" · ")} remaining require separate payment or accounting review. See each invoice’s balance for the reason.
    </p>}
    {canTakePayment && (payableMatches > 0 || selected.size > 0) && <div role="toolbar" aria-label="Selected invoice payments" className="mb-3 flex flex-wrap items-center gap-3 px-1">
      <Button size="sm" variant="outline" disabled={paymentOpen || !!matchingRequest || !payableMatches} onClick={() => void selectMatching()}>
        {matchingRequest ? "Selecting…" : "Select All Matching"}
      </Button>
      <span className="text-sm" aria-live="polite">{selected.size > 0 ? `${selected.size} invoices selected · ${selectedAmount}` : `${payableMatches} payable across all pages`}</span>
      {selected.size > 0 && <>
        <Button size="sm" disabled={paymentOpen || !!matchingRequest || selected.size > CUSTOMER_PAYMENT_INVOICE_LIMIT || selectedTotals.size !== 1}
          onClick={() => openPayment(Array.from(selected.values()))}>Add Payment ({selectedAmount})</Button>
        <Button size="sm" variant="outline" disabled={paymentOpen || !!matchingRequest} onClick={() => { setPaymentSelection(null); selectionAnchor.current = null; }}>Clear Selection</Button>
      </>}
      {selected.size > CUSTOMER_PAYMENT_INVOICE_LIMIT && <span className="text-sm">Select up to {CUSTOMER_PAYMENT_INVOICE_LIMIT} invoices for one payment.</span>}
      {selectedTotals.size > 1 && <span className="text-sm">Select invoices in one currency per payment.</span>}
    </div>}
    {selectionError && <p role="alert" className="mb-3 px-1 text-sm text-destructive">{selectionError}</p>}
    <div
      ref={setTableViewport}
      role="region"
      aria-label="Customer invoices table"
      tabIndex={0}
      className="w-full min-w-0 overflow-x-auto rounded-titan-xl border border-titan-border-subtle bg-titan-bg-card"
      style={{ scrollPaddingRight: actionsWidth }}
    >
      <table ref={invoiceTableRef} className={configuredTableClassName} style={{ width: tableWidth, tableLayout: "fixed" }}>
        <colgroup>
          {canTakePayment && <col style={{ width: CUSTOMER_INVOICE_PAYMENT_COLUMN_WIDTH }} />}
          {dataColumns.map((column) => <col key={column.id} style={{ width: column.width }} />)}
          {actionsColumn && <><col style={{ width: spareWidth }} /><col style={{ width: actionsWidth }} /></>}
        </colgroup>
        <thead>
          <tr className="bg-titan-bg-card-elevated border-b border-titan-border-subtle">
            {canTakePayment ? <th className="px-3 py-3"><Checkbox aria-label="Select all payable invoices on this page" title="Select current page" disabled={paymentOpen || !!matchingRequest || !payableInvoices.length} checked={pageSelectedCount > 0 && pageSelectedCount === payableInvoices.length ? true : pageSelectedCount ? "indeterminate" : false} onCheckedChange={checked => selectPage(checked === true)} /></th> : null}
            {tableColumns.map((column) => {
              if (!column) return <th key="spacer" aria-hidden="true" className="p-0" />;
              const sortable = (CUSTOMER_INVOICE_SORT_FIELDS as readonly string[]).includes(column.id);
              const active = sort.sortBy === column.id;
              const isActions = column.id === "actions";
              const alignRight = isActions || column.id === "total" || column.id === "balance" || column.id === "daysOverdue";
              return <ConfiguredColumnHead key={column.id} label={columnHeading(column)}
                align={alignRight ? "right" : "left"}
                sort={active ? sort.sortDir : "none"}
                onSort={sortable ? () => updateSort(column.id as CustomerInvoiceSortField) : undefined}
                className={isActions ? "sticky right-0 z-10 bg-titan-bg-card-elevated" : undefined}
                divider={renderResizeHandle(column)} />;
            })}
          </tr>
        </thead>
        <tbody>
          {invoicePage.isLoading ? <tr><td className="px-3 py-8 text-center text-titan-text-secondary" colSpan={columnCount + (canTakePayment ? 1 : 0)}>Loading invoices…</td></tr> : null}
          {invoicePage.isError && <tr><td className="px-3 py-8 text-center text-destructive" colSpan={columnCount + (canTakePayment ? 1 : 0)}><p role="alert">Unable to load customer invoices.</p><Button variant="link" onClick={() => void invoicePage.refetch()}>Retry</Button></td></tr>}
          {invoicePage.isSuccess && !invoices.length && <tr><td className="px-3 py-8 text-center text-titan-text-secondary" colSpan={columnCount + (canTakePayment ? 1 : 0)}>No invoices match your filters.</td></tr>}
          {invoices.map((inv: InvoiceListItem) => (
            <tr data-bulk-selected={selected.has(inv.id)}
              key={inv.id}
              className="border-b border-titan-border-subtle last:border-0 hover:bg-titan-bg-table-row transition-colors cursor-pointer"
              onClick={() => navigate(invoiceDetailPath(inv))}
            >
              {canTakePayment ? <td className="px-3 py-3" onClick={event => event.stopPropagation()}><Checkbox aria-label={`Select invoice ${inv.invoiceNumber} for payment`} disabled={paymentOpen || !!matchingRequest || (!payableIds.has(inv.id) && !selected.has(inv.id))} checked={selected.has(inv.id)}
                onClickCapture={event => { checkboxClick.current = { id: inv.id, shift: event.shiftKey }; }} onCheckedChange={checked => selectInvoice(inv.id, checked === true)} /></td> : null}
              {tableColumns.map((column) => {
                if (!column) return <td key="spacer" aria-hidden="true" className="p-0" />;
                switch (column.id) {
                  case "invoiceNumber": {
                    const number = resolveDocumentDisplayNumber({ displayNumber: inv.displayNumber, numberCore: inv.numberCore, legacyNumber: inv.invoiceNumber }) || inv.invoiceNumber;
                    return <ResizableTableCell key={column.id} columnId={column.id}>
                      <WorkspaceLink to={invoiceDetailPath(inv)} className="text-titan-sm font-medium text-titan-accent hover:underline"
                        onClick={event => event.stopPropagation()} title={`Open invoice ${number}`}>{number}</WorkspaceLink>
                      {inv.isHistorical && inv.qbDocNumber && inv.qbDocNumber !== String(number) && (
                        <div className="text-xs text-titan-text-secondary">QuickBooks {inv.qbDocNumber}</div>
                      )}
                    </ResizableTableCell>;
                  }
                  case "jobOrder": { const jobOrder = inv.jobName || inv.orderName || inv.orderNumber || "—"; return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary"><span className="block truncate" title={jobOrder}>{jobOrder}</span></ResizableTableCell>; }
                  case "poNumber": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary"><span className="block truncate" title={inv.purchaseOrderNumber || undefined}>{inv.purchaseOrderNumber || "—"}</span></ResizableTableCell>;
                  case "orderNumber": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{inv.orderNumber || "—"}</ResizableTableCell>;
                  case "invoiceDate": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{formatInvoiceDocumentDate(inv as unknown as Record<string, unknown>, formatDate)}</ResizableTableCell>;
                  case "lastSent": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{inv.lastSentAt ? formatDate(inv.lastSentAt) : "Not sent"}</ResizableTableCell>;
                  case "dueDate": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{inv.customerReceivable?.dueDate ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(inv.customerReceivable.dueDate)) : "—"}</ResizableTableCell>;
                  case "daysOverdue": return <ResizableTableCell key={column.id} columnId={column.id} className={cn("text-right", inv.customerReceivable?.daysOverdue ? "font-medium text-destructive" : "text-titan-text-secondary")}>{inv.customerReceivable?.daysOverdue ?? "—"}</ResizableTableCell>;
                  case "approval": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{approvalLabel(inv)}</ResizableTableCell>;
                  case "jobStatus": return <ResizableTableCell key={column.id} columnId={column.id} className="text-titan-text-secondary">{getOrderJobStatus(inv)}</ResizableTableCell>;
                  case "total": return <ResizableTableCell key={column.id} columnId={column.id} className="text-right font-medium text-titan-text-primary">{formatCurrency(inv.displayTotal || inv.total)}</ResizableTableCell>;
                  case "balance": return <ResizableTableCell key={column.id} columnId={column.id} className="text-right font-medium text-titan-warning">
                    {inv.customerReceivable ? receivableMoney(inv.customerReceivable.remainingCents, inv.customerReceivable.currency) : "—"}
                    {inv.customerReceivable?.remainingCents && inv.customerReceivable.paymentBlockReason ? <span className="block text-xs text-titan-text-secondary" title={inv.customerReceivable.paymentBlockReason}>Payment review required</span> : null}
                  </ResizableTableCell>;
                  case "invoiceStatus": return <ResizableTableCell key={column.id} columnId={column.id}><span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-titan-xs font-medium border", getStatusStyle(inv.status))}>{inv.displayStatus || formatStatusLabel(inv.status)}</span></ResizableTableCell>;
                  case "actions": return <td key={column.id} className="sticky right-0 z-10 bg-titan-bg-card px-3 py-3" onClick={(event) => event.stopPropagation()}><div className="flex flex-wrap items-center justify-end gap-1 [&>button]:h-7 [&>button]:gap-1 [&>button]:px-1.5 [&>button]:text-xs [&>button>svg]:size-3.5"><Button variant="outline" size="sm" onClick={() => navigate(invoiceDetailPath(inv))} title="View invoice" aria-label={`View invoice ${inv.invoiceNumber}`}><Eye className="size-3.5" aria-hidden="true" /></Button>{canTakePayment && payableIds.has(inv.id) && inv.customerReceivable ? <Button variant="outline" size="sm" disabled={paymentOpen || !!matchingRequest} onClick={() => openPayment([{ invoiceId: inv.id, currency: inv.customerReceivable!.currency, remainingCents: inv.customerReceivable!.remainingCents }])} title="Take payment" aria-label={`Take payment for invoice ${inv.invoiceNumber}`}><DollarSign className="size-3.5" aria-hidden="true" /></Button> : null}{isAdminOrOwner && canApprove(inv) ? <Button variant="outline" size="sm" disabled={approveInvoices.isPending} onClick={() => void approve(inv)}><Check className="size-3.5" />Approve</Button> : null}{isAdminOrOwner && String(inv.importSource || "").toLowerCase() !== "quickbooks" ? <InvoiceSendQuickAction invoiceId={inv.id} invoiceNumber={inv.invoiceNumber} alreadySent={Boolean(inv.lastSentAt)} /> : null}<CloseJobOverrideAction target={inv.orderId ? { orderId: inv.orderId, orderNumber: inv.orderNumber, jobName: inv.jobName || inv.orderName, purchaseOrderNumber: inv.purchaseOrderNumber, customerName: inv.companyName || customerName || null, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, jobStatus: getOrderJobStatus(inv) } : null} isAdminOrOwner={isAdminOrOwner} onOpen={setOverrideTarget} /></div></td>;
                  default: return null;
                }
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {pagination ? <div className="flex flex-wrap items-center justify-between gap-3 px-1 pt-3 text-sm text-titan-text-secondary"><span>{pagination.totalCount === 0 ? "0 invoices" : `${(pagination.page - 1) * pagination.pageSize + 1}-${Math.min(pagination.page * pagination.pageSize, pagination.totalCount)} of ${pagination.totalCount} invoices`}</span><div className="flex items-center gap-2"><Select value={String(pageSize)} onValueChange={(value) => { setPageSize(Number(value)); setPage(1); }}><SelectTrigger className="h-8 w-[118px]"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="25">25 per page</SelectItem><SelectItem value="50">50 per page</SelectItem><SelectItem value="100">100 per page</SelectItem></SelectContent></Select><Button variant="outline" size="sm" disabled={pagination.page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</Button><span>Page {pagination.page} of {pagination.totalPages}</span><Button variant="outline" size="sm" disabled={pagination.page >= pagination.totalPages} onClick={() => setPage((current) => Math.min(pagination.totalPages, current + 1))}>Next</Button></div></div> : null}

    {paymentOpen && paymentDialog ? <MultiInvoicePaymentDialog open onOpenChange={open => { if (!open) setPaymentDialog(null); }} invoiceIds={paymentDialog.ids}
      reviewedSelection={{ customerId, entries: paymentDialog.entries }} onSuccess={paymentSucceeded}
      onReviewSelection={() => { setPaymentDialog(null); setPaymentSelection(null); void queryClient.invalidateQueries({ queryKey: ["invoices"] }); }} /> : null}
    <CloseJobOverrideDialog target={overrideTarget} onOpenChange={(open) => !open && setOverrideTarget(null)} />
    </>
  );
}

// StatementTab is now imported from ./StatementTab

// ============================================================
// LOADING SKELETON
// ============================================================

function LoadingSkeleton({ layoutMode }: { layoutMode: LayoutMode }) {
  const isEmbedded = layoutMode === "embedded";

  return (
    <div className={cn("space-y-6", isEmbedded ? "p-4" : "p-4 lg:p-5")}>
      {/* Header skeleton */}
      <div className="bg-titan-bg-card border border-titan-border-subtle rounded-titan-xl p-5">
        <div className="flex items-center gap-4">
          <Skeleton className="w-14 h-14 rounded-titan-lg bg-titan-bg-card-elevated" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-48 bg-titan-bg-card-elevated" />
            <Skeleton className="h-4 w-32 bg-titan-bg-card-elevated" />
            <Skeleton className="h-3 w-64 bg-titan-bg-card-elevated" />
          </div>
        </div>
      </div>

      {/* Stats skeleton */}
      <div className={cn("grid gap-3", isEmbedded ? "grid-cols-4" : "grid-cols-7")}>
        {Array.from({ length: isEmbedded ? 4 : 7 }).map((_, i) => (
          <div key={i} className="bg-titan-bg-card border border-titan-border-subtle rounded-titan-lg p-4">
            <div className="flex justify-between mb-3">
              <Skeleton className="h-3 w-16 bg-titan-bg-card-elevated" />
              <Skeleton className="h-8 w-8 rounded-titan-md bg-titan-bg-card-elevated" />
            </div>
            <Skeleton className="h-8 w-20 mb-1 bg-titan-bg-card-elevated" />
            <Skeleton className="h-3 w-24 bg-titan-bg-card-elevated" />
          </div>
        ))}
      </div>

      {/* Table skeleton */}
      <div className="bg-titan-bg-card border border-titan-border-subtle rounded-titan-xl p-4">
        <div className="flex gap-2 mb-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-24 rounded-titan-md bg-titan-bg-card-elevated" />
          ))}
        </div>
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full rounded bg-titan-bg-card-elevated" />
          ))}
        </div>
      </div>
    </div>
  );
}

// ============================================================
// MAIN COMPONENT
// ============================================================

export default function EnhancedCustomerView({
  customerId,
  layoutMode = "full",
  onBack,
  onSectionHome,
  notFoundFallback,
}: EnhancedCustomerViewProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [activeTab, setActiveTab] = useState<TabType>("orders");
  const [period, setPeriod] = useState<TimePeriod>("month");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [invoiceFilter, setInvoiceFilter] = useState<"all" | "no_invoice" | "has_invoice">("all");
  const [receivableDrillDown, setReceivableDrillDown] = useState<{ customerId: string; revision: number } | null>(null);
  const activitySection = useRef<HTMLDivElement>(null);
  const openReceivables = (filter: ReceivableDrillDown) => {
    setActiveTab("invoices");
    setSearchQuery("");
    setStatusFilter(filter);
    setInvoiceFilter("all");
    setReceivableDrillDown(current => ({ customerId, revision: (current?.revision ?? 0) + 1 }));
  };

  const isEmbedded = layoutMode === "embedded";

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tab = params.get("tab");
    if (tab === "orders" || tab === "quotes" || tab === "invoices" || (!isEmbedded && (tab === "transactions" || tab === "statement"))) {
      setActiveTab(tab);
    }
    const invoice = params.get("invoice");
    setSearchQuery(params.get("search") || "");
    setStatusFilter(params.get("status") || "all");
    setInvoiceFilter(invoice === "no_invoice" || invoice === "has_invoice" ? invoice : "all");
    setReceivableDrillDown(null);
  }, [isEmbedded, location.search]);
  useEffect(() => {
    if (activeTab === "invoices" && receivableDrillDown?.customerId === customerId) {
      activitySection.current?.scrollIntoView?.({ block: "start" });
    }
  }, [activeTab, customerId, receivableDrillDown]);

  // Data fetching
  const { data: customer, isLoading: isLoadingCustomer } = useCustomer(customerId);
  useWorkspaceTitle(layoutMode === "full" ? customer?.companyName || (isLoadingCustomer ? "Loading Customer" : "Customer unavailable") : undefined);
  const { data: orders = [], isLoading: isLoadingOrders } = useOrders({
    customerId,
    invoice: invoiceFilter === "all" ? undefined : invoiceFilter,
  });
  const invoicePage = useInvoicesPage({
    customerId,
    includePaidHistorical: true,
    page: 1,
    pageSize: 50,
  });
  const invoices = invoicePage.data?.items ?? [];
  const invoiceTotalCount = invoicePage.data?.pagination?.totalCount ?? invoices.length;

  // Historical customer URLs remain useful after a merge: resolve the
  // archived source record to the retained canonical survivor.
  useEffect(() => {
    if (customer?.mergedIntoCustomerId && customer.mergedIntoCustomerId !== customerId) {
      navigate(ROUTES.customers.detail(customer.mergedIntoCustomerId), { replace: true });
    }
  }, [customer?.mergedIntoCustomerId, customerId, navigate]);

  // Quotes from customer data
  const quotes = customer?.quotes || [];

  // Activity summary (lightweight — open jobs, overdue invoices, last dates)
  const { data: activitySummary = null } = useQuery<CustomerActivitySummary>({
    queryKey: ["/api/customers", customerId, "activity"],
    queryFn: async () => {
      const res = await fetch(`/api/customers/${customerId}/activity`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch customer activity");
      return res.json();
    },
    staleTime: 60_000,
    enabled: !!customerId,
  });

  // Tab configuration with counts
  const tabs = [
    { key: "orders" as const, label: "Orders", count: orders.length },
    { key: "quotes" as const, label: "Quotes", count: quotes.length },
    { key: "invoices" as const, label: "Invoices", count: invoiceTotalCount },
    ...(!isEmbedded ? [{ key: "transactions" as const, label: "Transactions" }] : []),
    ...(!isEmbedded ? [{ key: "statement" as const, label: "Statement" }] : []),
  ];

  // Loading state
  if (isLoadingCustomer) {
    return <LoadingSkeleton layoutMode={layoutMode} />;
  }

  // Not found state
  if (!customer) {
    if (notFoundFallback) {
      return <>{notFoundFallback}</>;
    }

    return (
      <div className={cn(
        "flex items-center justify-center",
        isEmbedded ? "p-4 min-h-[300px]" : "p-6 min-h-[400px]"
      )}>
        <div className="text-center">
          <Building2 className="w-16 h-16 text-titan-text-secondary mx-auto mb-4" />
          <h2 className="text-titan-xl font-semibold text-titan-text-primary mb-2">
            Customer Not Found
          </h2>
          <p className="text-titan-text-secondary mb-4">
            The customer you're looking for doesn't exist or has been removed.
          </p>
          {!isEmbedded && (
            <div className="flex items-center justify-center">
              <BackNavControls
                onBack={() => (onBack ? onBack() : navigate(ROUTES.customers.list))}
                sectionLabel="Customers"
                onSectionHome={() => (onSectionHome ? onSectionHome() : navigate(ROUTES.customers.list))}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={cn(
      "w-full space-y-3",
      isEmbedded ? "p-4" : "p-4 lg:p-5"
    )}>
      {/* Customer Header Card */}
      <CustomerHeader
        customer={customer}
        layoutMode={layoutMode}
        onBack={onBack}
        onSectionHome={onSectionHome}
        onSwitchTab={(tab) => setActiveTab(tab as TabType)}
        onReceivableDrillDown={openReceivables}
        activitySummary={activitySummary}
      />

      {/* Stats Cards Grid */}
      <CustomerStatsGrid
        customer={customer}
        orders={orders}
        quotes={quotes}
        invoices={invoices}
        period={period}
        layoutMode={layoutMode}
        onPeriodChange={setPeriod}
      />

      {/* Contacts Panel - Only in full mode */}
      <ContactsPanel customer={customer} layoutMode={layoutMode} />


      {/* Activity Section */}
      <div ref={activitySection} className="mt-4 scroll-mt-4">
        {/* Compact Header Bar: Search Left, Tabs Center, Status Right */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-2xl bg-[#111827] border border-slate-800 px-4 py-2">
          {/* Left: Search Input */}
          <div className="flex items-center">
            {activeTab !== "transactions" && activeTab !== "statement" && (
              <div className="relative w-64 max-w-xs">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <Input
                  type="text"
                  placeholder={`Search ${activeTab}...`}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-9 h-9 text-sm bg-slate-900/50 border-slate-700 text-white placeholder:text-slate-500 rounded-lg"
                />
              </div>
            )}
          </div>

          {/* Center: Tabs */}
          <div className="min-w-0 basis-full xl:basis-auto xl:flex-1 flex xl:justify-center">
            <div className="flex flex-wrap items-center gap-2">
              {tabs.map((tab) => (
                <button
                  key={tab.key}
                  onClick={() => {
                    setActiveTab(tab.key);
                    setSearchQuery("");
                    setStatusFilter("all");
                    setInvoiceFilter("all");
                    setReceivableDrillDown(null);
                  }}
                  className={cn(
                    "px-3 py-1 text-sm font-medium rounded-full flex items-center gap-2 transition-colors",
                    activeTab === tab.key
                      ? "bg-blue-600 text-white"
                      : "text-slate-400 hover:bg-slate-800 hover:text-white"
                  )}
                >
                  {tab.label}
                  {tab.count !== undefined && (
                    <span
                      className={cn(
                        "text-xs px-1.5 py-0.5 rounded-full",
                        activeTab === tab.key
                          ? "bg-white/20"
                          : "bg-slate-700"
                      )}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>

          {/* Right: Status Filter */}
          <div className="flex items-center">
            {activeTab !== "transactions" && activeTab !== "statement" && (
              <div className="flex items-center gap-2">
                {activeTab === "orders" ? <Select value={invoiceFilter} onValueChange={(value) => setInvoiceFilter(value as "all" | "no_invoice" | "has_invoice")}><SelectTrigger className="w-[165px] h-9 text-sm bg-slate-900/50 border-slate-700 text-white rounded-lg"><SelectValue placeholder="Invoice: All" /></SelectTrigger><SelectContent className="bg-slate-900 border-slate-700"><SelectItem value="all" className="text-white">Invoice: All</SelectItem><SelectItem value="no_invoice" className="text-white">Invoice: No Invoice</SelectItem><SelectItem value="has_invoice" className="text-white">Invoice: Has Invoice</SelectItem></SelectContent></Select> : null}
                <Select value={activeTab === "invoices" ? normalizeCustomerInvoiceFilter(statusFilter) : statusFilter} onValueChange={value => { setStatusFilter(value); setReceivableDrillDown(null); }}>
                  <SelectTrigger aria-label={activeTab === "invoices" ? "Invoice filter" : "Status filter"} className={cn("h-9 text-sm bg-slate-900/50 border-slate-700 text-white rounded-lg", activeTab === "invoices" ? "w-[210px]" : "w-[140px]")}>
                    <SelectValue placeholder="All Status" />
                  </SelectTrigger>
                  <SelectContent className="bg-slate-900 border-slate-700">
                    {activeTab !== "invoices" && <SelectItem value="all" className="text-white">All Status</SelectItem>}
                    {activeTab === "orders" && <><SelectItem value="new" className="text-white">New</SelectItem><SelectItem value="in_production" className="text-white">In Production</SelectItem><SelectItem value={CUSTOMER_ORDER_PRODUCTION_COMPLETE_FILTER} className="text-white">Production Complete</SelectItem><SelectItem value="completed" className="text-white">Completed</SelectItem><SelectItem value="shipped" className="text-white">Shipped</SelectItem></>}
                    {activeTab === "quotes" && <><SelectItem value="draft" className="text-white">Draft</SelectItem><SelectItem value="pending_approval" className="text-white">Pending</SelectItem><SelectItem value="approved" className="text-white">Approved</SelectItem><SelectItem value="rejected" className="text-white">Rejected</SelectItem></>}
                    {activeTab === "invoices" && Object.entries(CUSTOMER_INVOICE_FILTER_LABELS).map(([value, label]) => <SelectItem key={value} value={value} className="text-white">{label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        </div>

        {/* Table Container - Seamlessly Connected */}
        <div className="bg-titan-bg-card border border-slate-800 border-t-0 rounded-b-2xl overflow-hidden shadow-titan-card">
          <div className={cn("min-h-[300px]", isEmbedded && "min-h-[200px]")}>
            {activeTab === "orders" && (
              isLoadingOrders ? (
                <div className="p-8 text-center text-titan-text-secondary">
                  Loading orders...
                </div>
              ) : (
                <OrdersTable
                  customerId={customer.id}
                  orders={orders}
                  searchQuery={searchQuery}
                  statusFilter={statusFilter}
                  compact={isEmbedded}
                  customerName={customer.companyName}
                  quoteCount={quotes.length}
                  invoiceFilter={invoiceFilter}
                />
              )
            )}
            {activeTab === "quotes" && (
              <QuotesTable
                quotes={quotes}
                searchQuery={searchQuery}
                statusFilter={statusFilter}
                compact={isEmbedded}
                customerName={customer.companyName}
              />
            )}
            {activeTab === "invoices" && (
                <InvoicesTable
                  key={JSON.stringify([customer.id, statusFilter, searchQuery.trim(), receivableDrillDown?.revision])}
                  customerId={customer.id}
                  searchQuery={searchQuery}
                  statusFilter={statusFilter}
                  customerName={customer.companyName}
                  drillDown={receivableDrillDown?.customerId === customerId}
                />
            )}
            {activeTab === "transactions" && <TransactionsTab customerId={customer.id} customer={customer} />}
            {activeTab === "statement" && <CurrentCustomerStatement customerId={customer.id} />}
          </div>
        </div>
      </div>
    </div>
  );
}
