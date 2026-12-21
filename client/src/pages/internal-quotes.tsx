import { ConfiguredColumnHead, configuredTableClassName } from "@/components/titan/ConfiguredTableColumns";
import { ResizableTableCell } from "@/components/titan/ResizableTableCell";
import { TableAutoFitControls } from "@/components/titan/ConfiguredColumnEditor";
import { useColumnSettingsFit } from "@/hooks/useColumnSettingsFit";
import { quoteFileAccess } from '@shared/quoteFileAccess';
import { useState, useMemo, useEffect, Fragment, useRef } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, Link } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { buildListDetailPath } from "@/lib/listDetailNavigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AttachmentViewerDialog } from "@/components/AttachmentViewerDialog";
import { ViewAllAttachmentsDialog } from "@/components/ViewAllAttachmentsDialog";
import { toAttachmentViewerAttachments } from "@/lib/attachmentViewer";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { ConvertQuoteToOrderDialog, type ConvertQuoteFormValues } from "@/components/convert-quote-to-order-dialog";
import { QuoteListNote } from "@/components/quote-list-note";
import { objectsUrlFromKey } from "@/lib/getThumbSrc";
import {
  FileText,
  Plus,
  Search,
  Edit,
  Package,
  Eye,
  ChevronUp,
  ChevronDown,
  Check,
  X,
  Loader2,
} from "lucide-react";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { useConvertQuoteToOrder } from "@/hooks/useOrders";
import { QuoteSourceBadge } from "@/components/quote-source-badge";
import { QuoteWorkflowBadge } from "@/components/QuoteWorkflowBadge";
import { useQuoteWorkflowState } from "@/hooks/useQuoteWorkflowState";
import { useAuth } from "@/hooks/useAuth";
import { useOrgPreferences } from "@/hooks/useOrgPreferences";
import { buildCsv, type CsvValue } from "@shared/csv";
import {
  Page,
  PageHeader,
  ContentLayout,
  DataCard,
  ColumnConfig,
  useColumnSettings,
  isColumnVisible,
  getColumnOrder,
  getColumnDisplayName,
  type ColumnDefinition,
} from "@/components/titan";
import type { QuoteWithRelations, Product } from "@shared/schema";
import type { Organization } from "@shared/schema";
import type { QuoteWorkflowState } from "@shared/quoteWorkflow";
import { useSmartBack } from "@/hooks/useSmartBack";
import BackNavControls from "@/components/BackNavControls";
import { resolveDocumentDisplayNumber } from "@shared/documentNumbering";

type SortKey = "date" | "quoteNumber" | "customer" | "total" | "items" | "source" | "createdBy" | "listLabel" | "jobLabel";

type InboundReviewLink = {
  inboundRecordId: string;
  status: string;
  reviewOutcome: string | null;
  isActive: boolean;
  convertedLineItemCount: number | null;
  skippedLineItemCount: number | null;
};

type QuoteRow = QuoteWithRelations & {
  label?: string | null; // This is the job label from quote record
  listLabel?: string | null; // List-only note, always editable
  visibleInCustomerPortal?: boolean;
  previewThumbnails?: string[];
  thumbsCount?: number;
  lineItemsCount?: number;
  workflowState?: QuoteWorkflowState | null;
  inboundReview?: InboundReviewLink | null;
};

type QuotesListResponse = {
  items: QuoteRow[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
};

// Column definitions for quotes table
const QUOTE_COLUMNS: ColumnDefinition[] = [
  { key: "quoteNumber", label: "Quote #", defaultVisible: true, defaultWidth: 100, autoSizing: { minWidth: 70 }, sortable: true },
  { key: "listLabel", label: "List Note", defaultVisible: true, defaultWidth: 150, sortable: true },
  { key: "jobLabel", label: "Job Label", defaultVisible: true, defaultWidth: 150, autoSizing: { grow: 3, minWidth: 92 }, sortable: true },
  { key: "thumbnails", label: "Preview", defaultVisible: true, defaultWidth: 140, autoSizing: { preferredWidth: 140, measure: false } },
  { key: "status", label: "Status", defaultVisible: true, defaultWidth: 110, autoSizing: { minWidth: 95 } },
  { key: "portalVisibility", label: "Portal", defaultVisible: true, defaultWidth: 145 },
  { key: "date", label: "Date", defaultVisible: true, defaultWidth: 110, sortable: true },
  { key: "customer", label: "Customer", defaultVisible: true, defaultWidth: 180, autoSizing: { grow: 2, minWidth: 95 }, sortable: true },
  { key: "items", label: "Items", defaultVisible: true, defaultWidth: 80, sortable: true },
  { key: "source", label: "Source", defaultVisible: true, defaultWidth: 100, sortable: true },
  { key: "createdBy", label: "Created By", defaultVisible: true, defaultWidth: 140, sortable: true },
  { key: "total", label: "Total", defaultVisible: true, defaultWidth: 110, sortable: true, align: "right" },
  { key: "actions", label: "Actions", defaultVisible: true, defaultWidth: 200, fixedWidth: false, minWidth: 36, maxWidth: 320 },
];

function NewQuoteButton() {
  const navigate = useNavigate();

  return (
    <Button
      size="sm"
      onClick={() => {
        navigate(ROUTES.quotes.new);
      }}
    >
      <Plus className="mr-2 h-4 w-4" />
      New Quote
    </Button>
  );
}

function InboundReviewBadge({ inboundReview }: { inboundReview?: InboundReviewLink | null }) {
  if (!inboundReview?.isActive) return null;

  const skipped = inboundReview.skippedLineItemCount ?? 0;

  return (
    <Badge
      variant="secondary"
      title={
        skipped > 0
          ? `${skipped} inbound line item${skipped === 1 ? "" : "s"} were skipped during quote draft creation.`
          : "Created from an inbound review record that remains available as the intake artifact."
      }
    >
      Inbound Review
    </Badge>
  );
}

export default function InternalQuotes() {
  const { toast } = useToast();
  const { user } = useAuth();
  const { preferences, isLoading: prefsLoading } = useOrgPreferences();
  const navigate = useNavigate();
  const { onSmartBack } = useSmartBack();
  const queryClient = useQueryClient();

  const { data: organization } = useQuery<Organization>({
    queryKey: ["/api/organization/current"],
    queryFn: async () => {
      const response = await fetch("/api/organization/current", { credentials: "include" });
      if (!response.ok) throw new Error("Failed to fetch organization");
      return response.json();
    },
    enabled: !!user,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

  const [searchText, setSearchText] = useState("");
  const [searchProduct, setSearchProduct] = useState("all");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [statusFilter, setStatusFilter] = useState<QuoteWorkflowState | "all">("all");
  const [portalVisibilityFilter, setPortalVisibilityFilter] = useState<"all" | "visible" | "hidden">("all");

  // Pagination + performance controls (persisted per org+user)
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [includeThumbnails, setIncludeThumbnails] = useState(false);
  const [convertDialogOpen, setConvertDialogOpen] = useState(false);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null);
  const [orderDueDate, setOrderDueDate] = useState("");
  const [orderPromisedDate, setOrderPromisedDate] = useState("");
  const [orderPriority, setOrderPriority] = useState<"normal" | "rush" | "low">("normal");
  const [orderNotes, setOrderNotes] = useState("");
  
  // Column settings - scoped per user for multi-tenant safety
  const storageKey = user?.id 
    ? `titan:listview:quotes:user_${user.id}` 
    : "quotes_column_settings"; // fallback for loading state
  const [columnSettings, setColumnSettings] = useColumnSettings(QUOTE_COLUMNS, storageKey);

  // Label editing state
  const [editingQuoteId, setEditingQuoteId] = useState<string | null>(null);
  const [editingField, setEditingField] = useState<'listLabel' | 'jobLabel' | null>(null);
  const [tempLabel, setTempLabel] = useState("");

  // Attachment viewer state (gallery mode)
  const [viewerAttachments, setViewerAttachments] = useState<any[]>([]);
  const [viewerInitialIndex, setViewerInitialIndex] = useState(0);
  const [attachmentViewerOpen, setAttachmentViewerOpen] = useState(false);
  const [attachmentsListOpen, setAttachmentsListOpen] = useState(false);
  const [loadingAttachments, setLoadingAttachments] = useState<string | null>(null);

  const modalAttachmentBuckets = useMemo(() => {
    const quoteLevel: any[] = [];
    const lineItemLevel: any[] = [];

    for (const attachment of viewerAttachments) {
      const normalized = { ...attachment, orderId: attachment.quoteId };
      if (attachment?.quoteLineItemId) {
        lineItemLevel.push({ ...normalized, source: "line-item" as const });
      } else {
        quoteLevel.push({ ...normalized, source: "order" as const });
      }
    }

    return {
      quoteLevel,
      lineItemLevel,
    };
  }, [viewerAttachments]);

  const orgIdForPrefs = organization?.id;
  const pageSizeKey = orgIdForPrefs && user?.id ? `titan:list:internalQuotes:pageSize:org_${orgIdForPrefs}:user_${user.id}` : null;

  useEffect(() => {
    if (!pageSizeKey) return;
    try {
      const savedPageSize = window.localStorage.getItem(pageSizeKey);
      if (savedPageSize) {
        const n = parseInt(savedPageSize, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 200) setPageSize(n);
      }
    } catch {
      // ignore
    }
    setIncludeThumbnails(false);
    // Reset paging when org/user changes
    setPage(1);
  }, [pageSizeKey]);

  useEffect(() => {
    if (!pageSizeKey) return;
    try {
      window.localStorage.setItem(pageSizeKey, String(pageSize));
    } catch {
      // ignore
    }
  }, [pageSizeKey, pageSize]);

  // Sorting state
  const [sortKey, setSortKey] = useState<SortKey>("date");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");

  // Reset page on any filter/sort/perf control changes
  useEffect(() => {
    setPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText, searchProduct, startDate, endDate, statusFilter, portalVisibilityFilter, sortKey, sortDirection, pageSize, includeThumbnails]);

  const hasWarnedPerf = useRef(false);
  useEffect(() => {
    if (pageSize === 200 && includeThumbnails && !hasWarnedPerf.current) {
      hasWarnedPerf.current = true;
      toast({
        title: "Performance tip",
        description: "200 rows with thumbnails can be slow. Turn off thumbnails for faster browsing.",
      });
    }
  }, [pageSize, includeThumbnails, toast]);

  // CSV Export
  const [exportOpen, setExportOpen] = useState(false);
  const [exportScope, setExportScope] = useState<"visible" | "all">("visible");
  const [exportIncludeHeaders, setExportIncludeHeaders] = useState(true);
  const defaultExportFilename = `quotes_${format(new Date(), "yyyy-MM-dd")}.csv`;
  const [exportFilename, setExportFilename] = useState(defaultExportFilename);
  const [isExporting, setIsExporting] = useState(false);

  const convertToOrder = useConvertQuoteToOrder();

  // Check if user is internal staff
  const isInternalUser =
    user && ["admin", "owner", "manager", "employee"].includes(user.role || "");
  
  // Check if approval workflow is enabled
  const requireApproval = preferences?.quotes?.requireApproval || false;
  
  const tableRef = useRef<HTMLTableElement>(null);
  const fit = useColumnSettingsFit(tableRef, QUOTE_COLUMNS, columnSettings, setColumnSettings, storageKey);

  // Helper to check column visibility
  const isVisible = (key: string) => isColumnVisible(columnSettings, key);
  
  // Get ordered columns based on settings
  const orderedColumns = useMemo(
    () => getColumnOrder(QUOTE_COLUMNS, columnSettings),
    [columnSettings]
  );
  
  const {
    data: quotesResponse,
    isLoading,
    isFetching,
    error,
  } = useQuery<QuotesListResponse, Error>({
    queryKey: [
      "/api/quotes",
      {
        source: "internal",
        search: searchText,
        searchProduct,
        startDate,
        endDate,
        status: statusFilter,
        portalVisibility: portalVisibilityFilter,
        sortBy: sortKey,
        sortDir: sortDirection,
        page,
        pageSize,
        includeThumbnails,
      },
    ],
    queryFn: async () => {
      const params = new URLSearchParams({ source: "internal" });
      if (searchText) params.set("search", searchText);
      if (searchProduct && searchProduct !== "all")
        params.set("searchProduct", searchProduct);
      if (startDate) params.set("startDate", startDate);
      if (endDate) params.set("endDate", endDate);

      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (portalVisibilityFilter !== 'all') params.set('portalVisibility', portalVisibilityFilter);
      params.set('sortBy', sortKey);
      params.set('sortDir', sortDirection);
      params.set('page', String(page));
      params.set('pageSize', String(pageSize));
      params.set('includeThumbnails', includeThumbnails ? 'true' : 'false');

      const url = `/api/quotes${
        params.toString() ? `?${params.toString()}` : ""
      }`;
      const response = await fetch(url, { credentials: "include" });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`${response.status}: ${text}`);
      }

      return response.json();
    },
    enabled: !!user,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
    retry: false,
  });

  const [hasEverLoaded, setHasEverLoaded] = useState(false);

  useEffect(() => {
    if (!hasEverLoaded && quotesResponse !== undefined) {
      setHasEverLoaded(true);
    }
  }, [quotesResponse, hasEverLoaded]);

  const quotesList: QuoteRow[] = (quotesResponse?.items ?? []) as QuoteRow[];
  const { data: products } = useQuery<Product[]>({
    queryKey: ["/api/products"],
  });

  const hasQuotes = quotesList.length > 0;
  const isInitialLoading = isLoading && !hasQuotes;
  const isRefreshing = isFetching && hasQuotes;

  console.log("[InternalQuotes] state", {
    isLoading,
    isFetching,
    hasQuotes,
    isInitialLoading,
    isRefreshing,
    hasError: !!error,
  });

  // Server already filters by status, so we just use the returned list directly
  const filteredAndSortedQuotes = quotesList;
  const quoteListSource = useMemo(() => {
    const params = new URLSearchParams({ source: "internal", sortBy: sortKey, sortDir: sortDirection, page: String(page), pageSize: String(pageSize), includeThumbnails: "false" });
    if (searchText) params.set("search", searchText);
    if (searchProduct && searchProduct !== "all") params.set("searchProduct", searchProduct);
    if (startDate) params.set("startDate", startDate);
    if (endDate) params.set("endDate", endDate);
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (portalVisibilityFilter !== "all") params.set("portalVisibility", portalVisibilityFilter);
    return `/quotes?${params.toString()}`;
  }, [sortKey, sortDirection, page, pageSize, searchText, searchProduct, startDate, endDate, statusFilter, portalVisibilityFilter]);
  const quoteDetailPath = (id: string) => {
    const pageIndex = filteredAndSortedQuotes.findIndex((quote) => quote.id === id);
    return pageIndex < 0 ? ROUTES.quotes.detail(id) : buildListDetailPath("quote", id, quoteListSource, (page - 1) * pageSize + pageIndex);
  };

  const exportableColumns = useMemo(() => {
    // Export ONLY visible columns, in current configured order.
    // Always exclude Actions.
    return orderedColumns.filter((col) => isVisible(col.key) && col.key !== "actions");
  }, [orderedColumns, columnSettings]);

  const getExportValue = (quote: QuoteRow, columnKey: string): CsvValue => {
    switch (columnKey) {
      case "quoteNumber":
        return resolveDocumentDisplayNumber({
          displayNumber: (quote as any).displayNumber,
          numberCore: (quote as any).numberCore,
          legacyNumber: quote.quoteNumber,
        }) ?? "";
      case "listLabel":
        return quote.listLabel ?? "";
      case "jobLabel":
        return quote.label ?? "";
      case "thumbnails": {
        if (!includeThumbnails) return "";
        const keys = quote.previewThumbnails ?? [];
        if (!keys.length) return "";
        // Export semicolon-separated URLs for compatibility.
        return keys
          .map((k) => objectsUrlFromKey(k))
          .filter((u): u is string => typeof u === "string" && u.length > 0)
          .join(";");
      }
      case "status": {
        const state = quote.workflowState ?? useQuoteWorkflowState(quote);
        return state ?? "";
      }
      case "date":
        return format(new Date(quote.createdAt), "MM/dd/yy");
      case "customer":
        return quote.customerName ?? "";
      case "items":
        return quote.lineItemsCount ?? quote.lineItems?.length ?? 0;
      case "source":
        return quote.source ?? "";
      case "createdBy": {
        const name = quote.user
          ? `${quote.user.firstName || ""} ${quote.user.lastName || ""}`.trim() || (quote.user.email ?? "")
          : "";
        return name;
      }
      case "total": {
        // Export currency as a number string (no $) for Excel compatibility.
        const n = Number(quote.totalPrice ?? 0);
        return Number.isFinite(n) ? n.toFixed(2) : "";
      }
      default:
        return "";
    }
  };

  const downloadCsv = async () => {
    try {
      setIsExporting(true);
      toast({ title: "Export started…", description: "Preparing CSV download." });

      const filename = (exportFilename || defaultExportFilename).trim();
      const safeFilename = filename.toLowerCase().endsWith(".csv") ? filename : `${filename}.csv`;

      if (exportScope === 'visible') {
        const rowsToExport = filteredAndSortedQuotes;
        const headerRow: CsvValue[] = exportableColumns.map((c) => c.label);
        const dataRows: CsvValue[][] = rowsToExport.map((q) => exportableColumns.map((c) => getExportValue(q, c.key)));
        const csv = buildCsv([headerRow, ...dataRows], { includeHeaders: exportIncludeHeaders });

        const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = safeFilename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } else {
        // All matching: server export ignores pagination but uses same filters/sort.
        const params = new URLSearchParams({ source: 'internal' });
        if (searchText) params.set('search', searchText);
        if (searchProduct && searchProduct !== 'all') params.set('searchProduct', searchProduct);
        if (startDate) params.set('startDate', startDate);
        if (endDate) params.set('endDate', endDate);
        if (statusFilter !== 'all') params.set('status', statusFilter);
        params.set('sortBy', sortKey);
        params.set('sortDir', sortDirection);
        params.set('includeHeaders', exportIncludeHeaders ? 'true' : 'false');
        params.set('columns', exportableColumns.map((c) => c.key).join(','));

        const url = `/api/quotes/export.csv?${params.toString()}`;
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(text || 'Export failed');
        }
        const blob = await response.blob();
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = safeFilename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(blobUrl);
      }

      toast({ title: "Download ready", description: safeFilename });
      setExportOpen(false);
    } catch (err: any) {
      console.error("[InternalQuotes] export failed", err);
      toast({
        title: "Export failed",
        description: err?.message || "Could not export CSV.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  };

  // Handle thumbnail click - fetch attachment details and open viewer (gallery mode)
  const handleThumbnailClick = async (quoteId: string, thumbKey: string) => {
    setLoadingAttachments(quoteId);
    
    try {
      // Fetch all attachments for the quote (including line item attachments)
      const response = await fetch(`/api/quotes/${quoteId}/attachments?includeLineItems=true`, {
        credentials: 'include'
      });
      
      if (!response.ok) {
        throw new Error('Failed to fetch attachments');
      }
      
      const result = await response.json();
      const attachments = result.data || [];
      
      if (attachments.length === 0) {
        toast({
          title: "No attachments found",
          description: "This quote has no attachments.",
          variant: "destructive"
        });
        return;
      }
      
      // Find the index of the clicked thumbnail
      let clickedIndex = attachments.findIndex((att: any) => att.thumbKey === thumbKey);
      
      // Fallback: if no exact match, try finding by attachment ID in thumbKey
      if (clickedIndex === -1 && thumbKey.includes('attachment_')) {
        const attachmentIdMatch = thumbKey.match(/attachment_([^.\/]+)/);
        if (attachmentIdMatch) {
          const attachmentId = attachmentIdMatch[1];
          clickedIndex = attachments.findIndex((att: any) => att.id.includes(attachmentId));
        }
      }
      
      // Default to first attachment if no match found
      if (clickedIndex === -1) {
        clickedIndex = 0;
      }
      
      // Open attachments list modal with all attachments
      setViewerAttachments(toAttachmentViewerAttachments(attachments));
      setViewerInitialIndex(0); // Reset to list view
      setAttachmentsListOpen(true);
    } catch (error: any) {
      console.error('[handleThumbnailClick] Error:', error);
      toast({
        title: "Failed to load attachments",
        description: error.message || "Could not fetch attachment details.",
        variant: "destructive"
      });
    } finally {
      setLoadingAttachments(null);
    }
  };

  // Handle attachment download
  const handleDownloadAttachment = async (attachment: any, fallbackQuoteId?: string) => {
    try {
      const fileName = attachment.originalFilename || attachment.fileName || 'download';
      const quoteId = attachment.quoteId || fallbackQuoteId;
      const access = quoteFileAccess(attachment);
      if (access.referenceUrl) { window.open(access.referenceUrl, '_blank', 'noopener,noreferrer'); return; }
      if (attachment.fileUrl && access.kind === 'unavailable') throw new Error('Attachment unavailable');
      
      if (!quoteId || !attachment.id) {
        // Fallback: use originalUrl if available
        if (attachment.originalUrl) {
          const anchor = document.createElement("a");
          anchor.href = attachment.originalUrl;
          anchor.download = fileName;
          anchor.target = "_blank";
          anchor.rel = "noreferrer";
          anchor.style.display = "none";
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
        }
        return;
      }
      
      // Use proxy endpoint for proper download (with intent parameter for future variants)
      const parent = attachment.quoteLineItemId ? `line-items/${encodeURIComponent(attachment.quoteLineItemId)}/files` : 'attachments';
      const proxyUrl = `/api/quotes/${encodeURIComponent(quoteId)}/${parent}/${encodeURIComponent(attachment.id)}/download/proxy?intent=original`;
      
      const anchor = document.createElement("a");
      anchor.href = proxyUrl;
      anchor.download = fileName;
      anchor.rel = "noreferrer";
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } catch (error: any) {
      console.error('[handleDownloadAttachment] Error:', error);
      toast({
        title: "Download failed",
        description: error.message || "Could not download file.",
        variant: "destructive"
      });
    }
  };

  // Handle download all attachments as zip for current quote
  const handleDownloadAllZip = () => {
    if (!viewerAttachments || viewerAttachments.length === 0) return;
    
    // Get quoteId from first attachment or from selected quote
    const quoteId = viewerAttachments[0]?.quoteId;
    if (!quoteId) {
      toast({
        title: "Download Failed",
        description: "Could not determine quote ID.",
        variant: "destructive"
      });
      return;
    }

    const zipUrl = `/api/quotes/${quoteId}/attachments.zip`;
    const anchor = document.createElement("a");
    anchor.href = zipUrl;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDirection(prev => prev === "asc" ? "desc" : "asc");
    } else {
      setSortKey(key);
      // Default direction based on column type
      setSortDirection(key === "customer" || key === "quoteNumber" || key === "source" || key === "createdBy" || key === "listLabel" || key === "jobLabel" ? "asc" : "desc");
    }
  };

  const renderCell = (quote: QuoteRow, columnKey: string) => {
    const workflowState = quote.workflowState ?? useQuoteWorkflowState(quote);
    const isApprovedLocked = workflowState === 'approved' || workflowState === 'converted';
    const lockedHint = workflowState === 'approved'
      ? "Approved quotes are locked. Revise to change."
      : workflowState === 'converted'
      ? "This quote has been converted to an order."
      : "";

    switch (columnKey) {
      case "quoteNumber":
        return (
          <ResizableTableCell columnId="quoteNumber">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-medium text-titan-accent hover:text-titan-accent-hover hover:underline cursor-pointer block truncate">
                {resolveDocumentDisplayNumber({
                  displayNumber: (quote as any).displayNumber,
                  numberCore: (quote as any).numberCore,
                  legacyNumber: quote.quoteNumber,
                }) || "N/A"}
              </span>
              <InboundReviewBadge inboundReview={quote.inboundReview} />
            </div>
          </ResizableTableCell>
        );
      
      case "listLabel":
        return (
          <ResizableTableCell columnId="listLabel"
            onClick={(e) => e.stopPropagation()}
          >
            {editingQuoteId === quote.id && editingField === 'listLabel' ? (
              <div className="flex items-center gap-1">
                <Input
                  value={tempLabel}
                  onChange={(e) => setTempLabel(e.target.value)}
                  className="h-8 w-[130px]"
                  placeholder="List note..."
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveListLabel(quote.id);
                    if (e.key === 'Escape') handleCancelLabelEdit();
                  }}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={updateListLabelMutation.isPending && editingQuoteId === quote.id}
                  onClick={() => handleSaveListLabel(quote.id)}
                >
                  {updateListLabelMutation.isPending && editingQuoteId === quote.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Check className="h-3 w-3" />
                  )}
                </Button>
                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleCancelLabelEdit}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            ) : quote.customerName?.trim() ? (
              <span className="block truncate" title={quote.customerName}>
                {quote.customerName}
              </span>
            ) : (
              <QuoteListNote
                note={quote.listLabel}
                onEdit={() => handleStartLabelEdit(quote.id, quote.listLabel || "", 'listLabel')}
              />
            )}
          </ResizableTableCell>
        );
      
      case "jobLabel":
        return (
          <ResizableTableCell columnId="jobLabel"
            onClick={(e) => e.stopPropagation()}
          >
            {editingQuoteId === quote.id && editingField === 'jobLabel' ? (
              <div className="flex items-center gap-1">
                <Input
                  value={tempLabel}
                  onChange={(e) => setTempLabel(e.target.value)}
                  className="h-8 w-[130px]"
                  placeholder="Job label..."
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveJobLabel(quote.id);
                    if (e.key === 'Escape') handleCancelLabelEdit();
                  }}
                  disabled={isApprovedLocked}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={(updateJobLabelMutation.isPending && editingQuoteId === quote.id) || isApprovedLocked}
                  onClick={() => handleSaveJobLabel(quote.id)}
                  title={isApprovedLocked ? lockedHint : undefined}
                >
                  {updateJobLabelMutation.isPending && editingQuoteId === quote.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Check className="h-3 w-3" />
                  )}
                </Button>
                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={handleCancelLabelEdit}>
                  <X className="h-3 w-3" />
                </Button>
              </div>
            ) : (
              <div 
                className={
                  isApprovedLocked
                    ? "px-2 py-1 rounded opacity-70 cursor-not-allowed"
                    : "cursor-pointer px-2 py-1 rounded hover:bg-muted/30"
                }
                onClick={() => {
                  if (isApprovedLocked) return;
                  handleStartLabelEdit(quote.id, quote.label || "", 'jobLabel');
                }}
                title={isApprovedLocked ? lockedHint : "Edit job label (locks with quote)"}
              >
                {quote.label ? (
                  <span className="text-sm">{quote.label}</span>
                ) : (
                  <span className="text-muted-foreground text-sm italic">
                    {isApprovedLocked ? "—" : "Click to add..."}
                  </span>
                )}
              </div>
            )}
          </ResizableTableCell>
        );
      
      case "thumbnails":
        return (
          <ResizableTableCell columnId="thumbnails"
            onClick={(e) => e.stopPropagation()}
          >
            {!includeThumbnails ? (
              <span className="text-xs text-muted-foreground">Off</span>
            ) : quote.previewThumbnails && quote.previewThumbnails.length > 0 ? (
              <div className="flex items-center gap-1">
                {quote.previewThumbnails.slice(0, 3).map((thumbKey, idx) => {
                  const thumbUrl = objectsUrlFromKey(thumbKey);
                  const isLoading = loadingAttachments === quote.id;
                  
                  return (
                    <button
                      key={idx}
                      type="button"
                      className="w-10 h-10 rounded border border-border bg-muted overflow-hidden hover:ring-2 hover:ring-primary cursor-pointer transition-shadow p-0 disabled:opacity-50 disabled:cursor-wait"
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        if (!isLoading) {
                          handleThumbnailClick(quote.id, thumbKey);
                        }
                      }}
                      disabled={isLoading}
                      title={isLoading ? "Loading attachment..." : "Click to preview attachment"}
                    >
                      {isLoading ? (
                        <div className="w-full h-full flex items-center justify-center">
                          <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                        </div>
                      ) : thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt="Preview"
                          className="w-full h-full object-cover"
                          loading="lazy"
                          onError={(e) => {
                            const img = e.currentTarget;
                            img.style.display = 'none';
                            const btn = img.parentElement;
                            if (btn && !btn.querySelector('.fallback-icon')) {
                              const iconDiv = document.createElement('div');
                              iconDiv.className = 'fallback-icon w-full h-full flex items-center justify-center bg-muted';
                              iconDiv.innerHTML = '<svg class="w-5 h-5 text-muted-foreground" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>';
                              btn.appendChild(iconDiv);
                            }
                          }}
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-muted">
                          <FileText className="w-5 h-5 text-muted-foreground" />
                        </div>
                      )}
                    </button>
                  );
                })}
                {quote.thumbsCount && quote.thumbsCount > 3 && (
                  <span className="text-xs text-muted-foreground">
                    +{quote.thumbsCount - 3}
                  </span>
                )}
              </div>
            ) : (
              <span className="text-xs text-muted-foreground">—</span>
            )}
          </ResizableTableCell>
        );
      
      case "date":
        return (
          <ResizableTableCell columnId="date">
            {format(new Date(quote.createdAt), "MM/dd/yy")}
          </ResizableTableCell>
        );
      
      case "customer":
        return (
          <ResizableTableCell columnId="customer"
            onClick={(e) => e.stopPropagation()}
          >
            {quote.customerId ? (
              <Link to={ROUTES.customers.detail(quote.customerId)} className="block min-w-0">
                <Button variant="link" className="h-auto p-0 font-normal max-w-full truncate block" title={quote.customerName || undefined}>
                  {quote.customerName?.trim()
                    ? quote.customerName
                    : "View Customer"}
                </Button>
              </Link>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </ResizableTableCell>
        );
      
      case "status":
        return (
          <ResizableTableCell columnId="status">
            <div className="flex flex-col items-start gap-1">
              {workflowState && <QuoteWorkflowBadge state={workflowState} />}
              <InboundReviewBadge inboundReview={quote.inboundReview} />
            </div>
          </ResizableTableCell>
        );

      case "portalVisibility":
        return (
          <ResizableTableCell columnId="portalVisibility">
            {quote.visibleInCustomerPortal ? (
              <Badge variant="default" title="This quote is visible in the customer portal.">
                Visible
              </Badge>
            ) : (
              <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100" title="Hidden quotes will not hydrate in the customer portal.">
                Hidden from customer
              </Badge>
            )}
          </ResizableTableCell>
        );
      
      case "items":
        return (
          <ResizableTableCell columnId="items">
            <Badge variant="secondary">
              {(quote.lineItemsCount ?? quote.lineItems?.length ?? 0)} items
            </Badge>
          </ResizableTableCell>
        );
      
      case "source":
        return (
          <ResizableTableCell columnId="source">
            <QuoteSourceBadge source={quote.source} />
          </ResizableTableCell>
        );
      
      case "createdBy":
        return (
          <ResizableTableCell columnId="createdBy">
            <span className="text-sm truncate" title={quote.user ? (`${quote.user.firstName || ""} ${quote.user.lastName || ""}`.trim() || quote.user.email || undefined) : undefined}>
              {quote.user
                ? (
                    `${quote.user.firstName || ""} ${
                      quote.user.lastName || ""
                    }`.trim() || quote.user.email
                  )
                : "—"}
            </span>
          </ResizableTableCell>
        );
      
      case "total":
        return (
          <ResizableTableCell className="text-right font-mono font-medium" columnId="total">
            ${parseFloat(quote.totalPrice).toFixed(2)}
          </ResizableTableCell>
        );
      
      case "actions":
        return (
          <ResizableTableCell columnId="actions" className="sticky right-0 z-10 bg-background [--resizable-table-gutter:0.25rem]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex gap-1 flex-nowrap">
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate(quoteDetailPath(quote.id))}
                title="View quote"
              >
                <Eye className="h-4 w-4" />
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate(ROUTES.quotes.edit(quote.id))}
                disabled={isApprovedLocked}
                title={isApprovedLocked ? lockedHint : "Edit quote"}
              >
                <Edit className="h-4 w-4" />
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => handleConvertToOrder(quote.id)}
                title="Convert to order"
              >
                <Package className="h-4 w-4" />
              </Button>
            </div>
          </ResizableTableCell>
        );
      
      default:
        return <ResizableTableCell key={columnKey}>—</ResizableTableCell>;
    }
  };

  // Handle label edit
  const handleStartLabelEdit = (quoteId: string, currentLabel: string, field: 'listLabel' | 'jobLabel') => {
    setEditingQuoteId(quoteId);
    setEditingField(field);
    setTempLabel(currentLabel || "");
  };

  // List Label Mutation (always editable, uses separate API)
  const updateListLabelMutation = useMutation({
    mutationFn: async ({ quoteId, listLabel }: { quoteId: string; listLabel: string }) => {
      const response = await fetch(`/api/quotes/${quoteId}/list-note`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listLabel }),
        credentials: "include",
      });

      if (!response.ok) {
        const json = await response.json().catch(() => null);
        const message =
          (json && (json.error || json.message)) ||
          (await response.text().catch(() => "")) ||
          "Failed to update list note";
        throw new Error(message);
      }
      return response.json();
    },
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
      toast({
        title: "Success",
        description: "List note updated",
      });
      setEditingQuoteId(null);
      setEditingField(null);
      setTempLabel("");
    },
    onError: (error: any) => {
      console.error("[InternalQuotes] list label update failed", error);
      toast({
        title: "Error",
        description: error?.message || "Failed to update list note",
        variant: "destructive",
      });
    },
  });

  // Job Label Mutation (respects quote lock, uses quote PATCH)
  const updateJobLabelMutation = useMutation({
    mutationFn: async ({ quoteId, label }: { quoteId: string; label: string }) => {
      const response = await fetch(`/api/quotes/${quoteId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
        credentials: "include",
      });

      if (!response.ok) {
        const json = await response.json().catch(() => null);
        const message =
          (json && (json.error || json.message)) ||
          (await response.text().catch(() => "")) ||
          "Failed to update job label";
        throw new Error(message);
      }
      return response.json();
    },
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({ queryKey: ["/api/quotes"] });
      toast({
        title: "Success",
        description: "Job label updated",
      });
      setEditingQuoteId(null);
      setEditingField(null);
      setTempLabel("");
    },
    onError: (error: any) => {
      console.error("[InternalQuotes] job label update failed", error);
      toast({
        title: "Error",
        description: error?.message || "Failed to update job label",
        variant: "destructive",
      });
    },
  });

  const handleSaveListLabel = async (quoteId: string) => {
    await updateListLabelMutation.mutateAsync({ quoteId, listLabel: tempLabel });
  };

  const handleSaveJobLabel = async (quoteId: string) => {
    await updateJobLabelMutation.mutateAsync({ quoteId, label: tempLabel });
  };

  const handleCancelLabelEdit = () => {
    setEditingQuoteId(null);
    setEditingField(null);
    setTempLabel("");
  };

  const handleClearFilters = () => {
    setSearchText("");
    setSearchProduct("all");
    setStartDate("");
    setEndDate("");
    setStatusFilter('all');
  };

  const handleConvertToOrder = (quoteId: string) => {
    setSelectedQuoteId(quoteId);
    setConvertDialogOpen(true);
  };

  const handleConfirmConvert = async (values: ConvertQuoteFormValues) => {
    if (!selectedQuoteId) return;

    const quote = quotesList.find((q) => q.id === selectedQuoteId);
    console.log("[INTERNAL QUOTES] Converting quote to order:", {
      quoteId: selectedQuoteId,
      quoteNumber: quote?.quoteNumber,
      customerId: quote?.customerId,
      contactId: quote?.contactId,
      source: quote?.source,
    });

    try {
      const result = await convertToOrder.mutateAsync({
        quoteId: selectedQuoteId,
        selectedLineIds: values.selectedLineIds,
        expectedSourceFingerprint: values.expectedSourceFingerprint,
        deadlineJson: values.deadlineJson,
        dueDate: values.dueDate || undefined,
        promisedDate: values.promisedDate || undefined,
        priority: values.priority,
        notesInternal: values.notes || undefined,
      });

      console.log("[INTERNAL QUOTES] Quote converted successfully:", result);

      setConvertDialogOpen(false);
      setSelectedQuoteId(null);
      setOrderDueDate("");
      setOrderPromisedDate("");
      setOrderPriority("normal");
      setOrderNotes("");

      toast({
        title: "Success",
        description: result?.data?.order?.orderNumber
          ? `Selected lines from quote ${quote?.quoteNumber} added to order ${result.data.order.orderNumber}`
          : `Quote ${quote?.quoteNumber} converted to order.`,
      });

      const orderId = result?.data?.order?.id;
      if (orderId) {
        navigate(ROUTES.orders.detail(orderId));
      }
    } catch (error) {
      console.error("[INTERNAL QUOTES] Conversion error:", error);
      toast({
        title: "Error Converting Quote",
        description:
          error instanceof Error
            ? error.message
            : "Failed to convert quote to order. Please try again.",
        variant: "destructive",
      });
    }
  };

  if (!isInternalUser) {
    return (
      <Page>
        <DataCard>
          <div className="py-16 text-center">
            <p className="text-muted-foreground">
              Access denied. This page is for internal staff only.
            </p>
          </div>
        </DataCard>
      </Page>
    );
  }

  if (error) {
    return (
      <Page maxWidth="full">
        <PageHeader
          title="Quotes"
          subtitle="Manage internal quotes and convert them to orders"
          className="pb-3"
          backButton={
            <BackNavControls onBack={onSmartBack} />
          }
          actions={<NewQuoteButton />}
        />
        <ContentLayout className="space-y-3">
          <DataCard
            title="Quotes"
            description="There was a problem loading quotes."
            className="mt-0"
          >
            <div className="text-sm text-destructive">
              Failed to load quotes. Please refresh the page or try again later.
            </div>
          </DataCard>
        </ContentLayout>
      </Page>
    );
  }

  if (!hasEverLoaded && isInitialLoading) {
    return (
      <Page maxWidth="full">
        <PageHeader
          title="Quotes"
          subtitle="Loading internal quotes..."
          className="pb-3"
          backButton={
            <BackNavControls onBack={onSmartBack} />
          }
          actions={<NewQuoteButton />}
        />
        <ContentLayout className="space-y-3">
          <Skeleton className="h-10 w-[420px] max-w-full" />
          <div className="flex flex-row items-center gap-3 flex-wrap">
            <Skeleton className="flex-1 min-w-[200px] h-9" />
            <Skeleton className="w-[180px] h-9" />
            <Skeleton className="w-[140px] h-9" />
            <Skeleton className="w-[140px] h-9" />
            <Skeleton className="w-[160px] h-9" />
            <Skeleton className="w-[120px] h-9" />
          </div>

          <DataCard
            title="Quotes"
            description="Loading quotes…"
            className="mt-0"
            headerActions={<Skeleton className="h-8 w-24" />}
          >
            <div className="space-y-2">
              {[...Array(6)].map((_, idx) => (
                <Skeleton key={idx} className="h-12 w-full" />
              ))}
            </div>
          </DataCard>
        </ContentLayout>
      </Page>
    );
  }

  return (
    <Page maxWidth="full">
      <PageHeader
        title="Quotes"
        subtitle="Manage internal quotes and convert them to orders"
        className="pb-3"
        backButton={
          <BackNavControls onBack={onSmartBack} />
        }
        actions={
          <NewQuoteButton />
        }
      />

      <ContentLayout className="space-y-3">
        {isInternalUser && (
          <Tabs value={statusFilter} onValueChange={(value) => setStatusFilter(value as QuoteWorkflowState | "all")}>
            <TabsList className="h-auto flex-wrap justify-start">
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="draft">Draft</TabsTrigger>
              {requireApproval && (
                <TabsTrigger value="pending_approval">Pending Approval</TabsTrigger>
              )}
              <TabsTrigger value="sent">Sent</TabsTrigger>
              <TabsTrigger value="approved">Approved</TabsTrigger>
              <TabsTrigger value="converted">Converted</TabsTrigger>
            </TabsList>
          </Tabs>
        )}

        {isInternalUser && requireApproval && (() => {
          const pendingApprovalCount = quotesList.filter((q: QuoteRow) => {
            return q.status === 'pending_approval' && !q.convertedToOrderId;
          }).length;

          if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development' && quotesList.length > 0) {
            console.log('[InternalQuotes] Approval status check:', {
              totalRows: quotesList.length,
              pendingApprovalCount,
              currentFilter: statusFilter,
            });
          }

          return pendingApprovalCount > 0 ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setStatusFilter('pending_approval')}
                title="Click to filter Pending Approval quotes"
              >
                <div className="h-2 w-2 rounded-full bg-amber-500" />
                <span>{pendingApprovalCount} need{pendingApprovalCount === 1 ? 's' : ''} approval (on this page)</span>
              </Button>
            </div>
          ) : null;
        })()}

        <div className="flex flex-row items-center gap-3 flex-wrap">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search quotes, customers, jobs, or PO numbers..."
              aria-label="Search quotes, customers, jobs, or PO numbers"
              value={searchText}
              onChange={(e) => { setSearchText(e.target.value); setPage(1); }}
              className="h-9 pl-8"
            />
          </div>
          <Select value={searchProduct} onValueChange={setSearchProduct}>
            <SelectTrigger className="h-9 w-[180px]">
              <SelectValue placeholder="All Products" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Products</SelectItem>
              {products?.map((product) => (
                <SelectItem key={product.id} value={product.id}>
                  {product.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={portalVisibilityFilter} onValueChange={(value) => setPortalVisibilityFilter(value as "all" | "visible" | "hidden")}>
            <SelectTrigger className="h-9 w-[180px]">
              <SelectValue placeholder="Portal visibility" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All portal states</SelectItem>
              <SelectItem value="visible">Visible</SelectItem>
              <SelectItem value="hidden">Hidden</SelectItem>
            </SelectContent>
          </Select>
          <Input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            placeholder="Start date"
            className="h-9 w-[140px]"
          />
          <Input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            placeholder="End date"
            className="h-9 w-[140px]"
          />
          <div className="flex flex-wrap items-center gap-3 whitespace-nowrap md:ml-auto">
            <div className="flex items-center gap-2 rounded-md border border-border bg-background/40 px-3 py-2">
              <Switch
                id="quotes-include-thumbnails"
                checked={includeThumbnails}
                onCheckedChange={(checked) => setIncludeThumbnails(checked === true)}
                aria-label="Toggle quote thumbnails"
              />
              <Label htmlFor="quotes-include-thumbnails" className="cursor-pointer text-sm text-foreground">
                Thumbnails
              </Label>
              <Badge variant={includeThumbnails ? "default" : "secondary"} className="pointer-events-none text-[10px] uppercase tracking-wide">
                {includeThumbnails ? "On" : "Off"}
              </Badge>
            </div>
            <div className="flex items-center gap-3">
              <Label className="text-sm text-muted-foreground">Rows per page</Label>
              <Select value={String(pageSize)} onValueChange={(v) => setPageSize(parseInt(v, 10))}>
                <SelectTrigger className="h-9 w-[100px]">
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


        {/* Quotes List */}
        <DataCard
          title="Quotes"
          description={
            quotesResponse
              ? `${quotesList.length} quote${quotesList.length !== 1 ? "s" : ""} on this page • ${quotesResponse.totalCount} total matching quotes`
              : `${quotesList.length ?? 0} quote${quotesList.length !== 1 ? "s" : ""} found`
          }
          className="mt-0"
          headerActions={
            <div className="flex items-center gap-2">
              {isRefreshing && (
                <span className="text-xs text-muted-foreground">Refreshing…</span>
              )}
              <ColumnConfig
                columns={QUOTE_COLUMNS}
                storageKey={storageKey}
                settings={columnSettings}
                onSettingsChange={fit.onSettingsChange}
                onAutoWidth={fit.onAutoWidth}
                renderedWidths={fit.widths}
                footerActions={<div className="space-y-2">
                  <TableAutoFitControls enabled={fit.autoFit} onChange={fit.setAutoFit} onReset={fit.resetAndFit} />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => {
                      setExportFilename(defaultExportFilename);
                      setExportOpen(true);
                    }}
                  >
                    Export CSV
                  </Button>
                </div>}
              />
            </div>
          }
          noPadding
        >
          {quotesList.length === 0 ? (
            <div className="p-8 text-center">
              <FileText className="mx-auto mb-3 h-8 w-8 text-muted-foreground" />
              <p className="mb-2 text-muted-foreground">No quotes found</p>
              <p className="mb-4 text-sm text-muted-foreground">
              {searchText || searchProduct || startDate || endDate
                  ? "Try adjusting your filters"
                  : "Create your first internal quote"}
              </p>
              <NewQuoteButton />
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <Table ref={tableRef} className={configuredTableClassName} style={{ width: fit.dataWidth + (isVisible("actions") ? fit.spareWidth : 0) }}>
                <colgroup>
                  {orderedColumns.filter(col => isVisible(col.key)).map(col => <Fragment key={col.key}>
                    {col.key === "actions" && <col style={{ width: fit.spareWidth }} />}
                    <col style={{ width: fit.widths[col.key] }} />
                  </Fragment>)}
                </colgroup>
                <TableHeader>
                  <TableRow>
                    {orderedColumns.map((col) => {
                      if (!isVisible(col.key)) return null;
                      
                      const isSortable = col.sortable !== false;
                      const actions = col.key === "actions";
                      return <Fragment key={col.key}>
                        {actions && <th aria-hidden="true" />}
                        <ConfiguredColumnHead label={getColumnDisplayName(columnSettings, col.key, col.label)} align={col.align}
                          sort={sortKey === col.key ? sortDirection : "none"}
                          onSort={isSortable && !actions ? () => handleSort(col.key as SortKey) : undefined}
                          width={fit.widths[col.key]} resize={(width, save) => fit.resize(col.key, width, save)}
                          resizeEdge={actions ? "left" : "right"}
                          className={actions ? "sticky right-0 z-20 bg-background" : undefined} />
                      </Fragment>;
                    })}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredAndSortedQuotes.map((quote) => (
                    <TableRow
                      key={quote.id}
                      className="cursor-pointer"
                      onClick={() => navigate(quoteDetailPath(quote.id))}
                    >
                      {orderedColumns.map((col) => {
                        if (!isVisible(col.key)) return null;
                        return <Fragment key={col.key}>{col.key === "actions" && <td aria-hidden="true" />}{renderCell(quote, col.key)}</Fragment>;
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3">
                <div className="text-sm text-muted-foreground">
                  Showing {quotesList.length} on this page
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!quotesResponse?.hasPrev}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Prev
                  </Button>
                  {quotesResponse ? (
                    <span className="min-w-[100px] text-center text-sm text-muted-foreground">
                      Page {quotesResponse.page} of {quotesResponse.totalPages}
                    </span>
                  ) : (
                    <span className="min-w-[100px] text-center text-sm text-muted-foreground">
                      Page —
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!quotesResponse?.hasNext}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </DataCard>
      </ContentLayout>

      <ConvertQuoteToOrderDialog
        quoteId={selectedQuoteId}
        open={convertDialogOpen}
        onOpenChange={(open) => {
          setConvertDialogOpen(open);
          if (!open) {
            setSelectedQuoteId(null);
            setOrderDueDate("");
            setOrderPromisedDate("");
            setOrderPriority("normal");
            setOrderNotes("");
          }
        }}
        isLoading={convertToOrder.isPending}
        onSubmit={(values) => {
          handleConfirmConvert(values);
        }}
        defaultValues={{
          dueDate: orderDueDate,
          promisedDate: orderPromisedDate,
          priority: orderPriority,
          notes: orderNotes,
        }}
      />

      <Dialog open={exportOpen} onOpenChange={setExportOpen}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>Export CSV</DialogTitle>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Scope</Label>
              <RadioGroup value={exportScope} onValueChange={(v) => setExportScope(v as any)}>
                <div className="flex items-center space-x-2">
                  <RadioGroupItem value="visible" id="export-scope-visible" />
                  <Label htmlFor="export-scope-visible">Visible rows (current page)</Label>
                </div>
                <div className="flex items-center space-x-2">
                  <RadioGroupItem value="all" id="export-scope-all" />
                  <Label htmlFor="export-scope-all">All matching (with current filters)</Label>
                </div>
              </RadioGroup>
              <p className="text-xs text-muted-foreground">
                Export respects current filters, status chips, sort, and visible column order.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <Checkbox
                id="export-headers"
                checked={exportIncludeHeaders}
                onCheckedChange={(v) => setExportIncludeHeaders(v === true)}
              />
              <Label htmlFor="export-headers">Include headers</Label>
            </div>

            <div className="space-y-2">
              <Label htmlFor="export-filename">Filename</Label>
              <Input
                id="export-filename"
                value={exportFilename}
                onChange={(e) => setExportFilename(e.target.value)}
                placeholder={defaultExportFilename}
              />
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setExportOpen(false)}>
              Cancel
            </Button>
            <Button type="button" onClick={downloadCsv} disabled={isExporting}>
              {isExporting ? "Exporting…" : "Download CSV"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Attachments List Modal */}
      <ViewAllAttachmentsDialog
        open={attachmentsListOpen}
        onOpenChange={setAttachmentsListOpen}
        orderAttachments={modalAttachmentBuckets.quoteLevel}
        lineItemAttachments={modalAttachmentBuckets.lineItemLevel}
        onViewAttachment={(a) => {
          const access = quoteFileAccess(a);
          if (access.referenceUrl) { window.open(access.referenceUrl, '_blank', 'noopener,noreferrer'); return; }
          if (access.kind === 'unavailable') return;
          const index = viewerAttachments.findIndex((att) => att.id === a.id);
          setViewerInitialIndex(Math.max(0, index));
          setAttachmentViewerOpen(true);
          setAttachmentsListOpen(false);
        }}
        onDownload={(a) => {
          void handleDownloadAttachment(a);
        }}
        onDownloadAll={viewerAttachments.some(a => quoteFileAccess(a).kind === 'canonical') ? handleDownloadAllZip : undefined}
        onDeleteAttachment={undefined}
        canDelete={false}
        orderId={viewerAttachments[0]?.quoteId || null}
        parentType="quote"
      />

      {/* Gallery Attachment Viewer */}
      <AttachmentViewerDialog
        attachments={viewerAttachments}
        initialIndex={viewerInitialIndex}
        open={attachmentViewerOpen}
        showMetaPanel={true}
        onOpenChange={(open) => {
          setAttachmentViewerOpen(open);
          if (!open) {
            setViewerAttachments([]);
            setViewerInitialIndex(0);
          }
        }}
        hideFilmstrip={true}
      />
    </Page>
  );
}
