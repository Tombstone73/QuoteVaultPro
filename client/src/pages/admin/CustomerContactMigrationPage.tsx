import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, CheckCircle2, DatabaseZap, Download, Loader2, PlayCircle, RefreshCw, Upload } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import NotFound from "@/pages/not-found";
import { canUsePlatformTools } from "@/lib/platformAccess";
import {
  createCustomerContactMigrationBatch,
  customerContactMigrationReportUrl,
  finalizeCustomerContactMigrationBatch,
  getCustomerContactMigrationBatch,
  getCustomerContactMigrationQuickBooksSourceStatus,
  listCustomerContactMigrationBatches,
  listPlatformSeedOrganizations,
  platformReauth,
  retrieveCustomerContactMigrationQuickBooksSource,
  saveCustomerContactMigrationReviewDecision,
  uploadCustomerContactMigrationQuickBooksSource,
  type CustomerContactMigrationBatch,
  type CustomerContactMigrationBatchDetail,
  type CustomerContactQuickBooksSourceSnapshot,
  type CustomerContactQuickBooksSourceStatus,
  type PlatformSeedOrganization,
} from "@/lib/api/platform";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const reportKinds = [
  "completed-mappings",
  "exceptions",
  "rejected-records",
  "conflicts",
  "failed-records",
];

async function readFileText(file: File | null): Promise<string> {
  if (!file) return "";
  return file.text();
}

function countRows(rows: Array<Record<string, any>>, statuses: string[]) {
  return rows.filter((row) => statuses.includes(String(row.status))).length;
}

function formatDateTime(value?: string | null) {
  if (!value) return "Not available";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not available";
  return date.toLocaleString();
}

const finalizableBatchStatuses = new Set(["ready_to_finalize", "completed_with_exceptions", "needs_review"]);

export type CustomerContactFinalizeState = {
  canSubmit: boolean;
  visibleReason: string;
  batchStatusLabel: string;
};

export function getCustomerContactFinalizeState(args: {
  hasDetail: boolean;
  batchStatus?: string | null;
  confirmationText: string;
  remainingUnresolved: number;
  allowUnresolvedSkips: boolean;
  finalizing: boolean;
  hasOrganizationId: boolean;
}): CustomerContactFinalizeState {
  const status = String(args.batchStatus || "none");
  if (!args.hasDetail) {
    return { canSubmit: false, batchStatusLabel: "No batch selected", visibleReason: "Select a migration batch before finalizing." };
  }
  if (!args.hasOrganizationId) {
    return { canSubmit: false, batchStatusLabel: status, visibleReason: "Choose a target organization before finalizing." };
  }
  if (args.finalizing) {
    return { canSubmit: false, batchStatusLabel: status, visibleReason: "Finalization is already running." };
  }
  if (!finalizableBatchStatuses.has(status)) {
    const action = status === "completed"
      ? "This batch is already finalized."
      : status === "finalizing"
        ? "Wait for the current finalization attempt to finish."
        : status === "failed"
          ? "Review the failure, fix the staged batch, or create a new batch."
          : "Resolve review exceptions until the batch is ready to finalize.";
    return { canSubmit: false, batchStatusLabel: status, visibleReason: `Batch is in ${status}; ${action}` };
  }
  if (args.remainingUnresolved > 0 && !args.allowUnresolvedSkips) {
    return {
      canSubmit: false,
      batchStatusLabel: status,
      visibleReason: `Approve unresolved skips or resolve the ${args.remainingUnresolved} remaining unresolved record(s).`,
    };
  }
  if (args.confirmationText !== "FINALIZE") {
    return { canSubmit: false, batchStatusLabel: status, visibleReason: "Type FINALIZE exactly to enable finalization." };
  }
  return { canSubmit: true, batchStatusLabel: status, visibleReason: "Ready to finalize. Step-up authentication will open if required." };
}

function CustomerContactStepUpModal({
  open,
  onClose,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setVerifying(true);
    try {
      const result = await platformReauth(password);
      if (!result.success) {
        setError(result.message || "Step-up authentication failed. Check your password and try again.");
        return;
      }
      setPassword("");
      onSuccess();
    } catch {
      setError("Step-up authentication failed because the server could not be reached.");
    } finally {
      setVerifying(false);
    }
  };

  const close = () => {
    if (verifying) return;
    setPassword("");
    setError(null);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) close(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Confirm your identity</DialogTitle>
          <DialogDescription>
            Finalizing this migration requires recent platform authentication.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <Label className="block space-y-1">
            <span>Password</span>
            <Input
              type="password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={verifying}
              placeholder="Enter your password"
            />
          </Label>
          {error ? <div className="text-sm text-destructive">{error}</div> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close} disabled={verifying}>Cancel</Button>
            <Button type="submit" disabled={verifying || !password}>
              {verifying ? "Verifying..." : "Confirm"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default function CustomerContactMigrationPage() {
  const { user, isLoading } = useAuth();
  const { toast } = useToast();
  const canAccess = canUsePlatformTools(user);
  const [organizations, setOrganizations] = useState<PlatformSeedOrganization[]>([]);
  const [organizationId, setOrganizationId] = useState("");
  const [sourceLabel, setSourceLabel] = useState("Titan Graphics dry run");
  const [qbJson, setQbJson] = useState("");
  const [qbStatus, setQbStatus] = useState<CustomerContactQuickBooksSourceStatus | null>(null);
  const [qbSnapshot, setQbSnapshot] = useState<CustomerContactQuickBooksSourceSnapshot | null>(null);
  const [qbProgress, setQbProgress] = useState<string | null>(null);
  const [qbApiError, setQbApiError] = useState<string | null>(null);
  const [showQbFallback, setShowQbFallback] = useState(false);
  const [companyFile, setCompanyFile] = useState<File | null>(null);
  const [contactsFile, setContactsFile] = useState<File | null>(null);
  const [batches, setBatches] = useState<CustomerContactMigrationBatch[]>([]);
  const [detail, setDetail] = useState<CustomerContactMigrationBatchDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const finalizationInFlightRef = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [finalizeText, setFinalizeText] = useState("");
  const [allowUnresolvedSkips, setAllowUnresolvedSkips] = useState(false);
  const [manualEntityIds, setManualEntityIds] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!canAccess) return;
    let cancelled = false;
    listPlatformSeedOrganizations().then(({ body }) => {
      if (cancelled || !body.success) return;
      setOrganizations(body.data ?? []);
      const requested=new URLSearchParams(window.location.search).get('organizationId');
      if(requested){if(body.data?.some(o=>o.id===requested)){setOrganizationId(requested);setShowQbFallback(new URLSearchParams(window.location.search).get('sourceAction')==='upload');}else setOrganizationId('');}
      else if (!organizationId && body.data?.[0]?.id) setOrganizationId(body.data[0].id);
    });
    return () => {
      cancelled = true;
    };
  }, [canAccess]);

  const selectedOrg = useMemo(
    () => organizations.find((org) => org.id === organizationId) ?? null,
    [organizations, organizationId],
  );

  const refreshBatches = async () => {
    if (!organizationId) return;
    const { body } = await listCustomerContactMigrationBatches(organizationId, 25);
    if (body.success) setBatches(body.data ?? []);
  };

  const refreshQuickBooksStatus = async () => {
    if (!organizationId) return;
    const { body } = await getCustomerContactMigrationQuickBooksSourceStatus(organizationId);
    if (body.success) setQbStatus(body.data ?? null);
  };

  useEffect(() => {
    if (!canAccess || !organizationId) return;
    setQbSnapshot(null);
    setQbProgress(null);
    setQbApiError(null);
    setShowQbFallback(false);
    void refreshBatches();
    void refreshQuickBooksStatus();
  }, [canAccess, organizationId]);

  const retrieveQuickBooksCustomers = async () => {
    if (!organizationId) {
      setMessage("Choose a target organization.");
      return;
    }
    setLoading(true);
    setMessage(null);
    setQbApiError(null);
    setQbProgress("Connecting to QuickBooks...");
    try {
      const { body } = await retrieveCustomerContactMigrationQuickBooksSource(organizationId);
      if (!body.success || !body.data) {
        setQbProgress(null);
        setQbApiError(body.message ?? "Failed to retrieve QuickBooks customers.");
        return;
      }
      setQbStatus(body.data.status);
      setQbSnapshot(body.data.snapshot);
      setQbProgress(`Retrieved ${body.data.customerCount} QuickBooks customers.`);
    } finally {
      setLoading(false);
    }
  };

  const uploadQuickBooksFallback = async () => {
    if (!organizationId) {
      setMessage("Choose a target organization.");
      return;
    }
    setLoading(true);
    setMessage(null);
    setQbApiError(null);
    setQbProgress("Validating uploaded QuickBooks JSON...");
    try {
      let quickBooksCustomers: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(qbJson || "[]");
        quickBooksCustomers = Array.isArray(parsed) ? parsed : [];
      } catch {
        setQbProgress(null);
        setQbApiError("QuickBooks source JSON must be an array.");
        return;
      }

      const { body } = await uploadCustomerContactMigrationQuickBooksSource({ organizationId, quickBooksCustomers });
      if (!body.success || !body.data) {
        setQbProgress(null);
        setQbApiError(body.message ?? "Failed to stage uploaded QuickBooks customers.");
        return;
      }
      if (body.data.status) setQbStatus(body.data.status);
      setQbSnapshot(body.data.snapshot);
      setQbProgress(`Staged ${body.data.customerCount} uploaded QuickBooks customers.`);
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (batchId: string) => {
    if (!organizationId) return;
    setLoading(true);
    setMessage(null);
    try {
      const { body } = await getCustomerContactMigrationBatch(organizationId, batchId);
      if (!body.success || !body.data) {
        setMessage(body.message ?? "Failed to load batch.");
        return;
      }
      setDetail(body.data);
    } finally {
      setLoading(false);
    }
  };

  const createBatch = async () => {
    if (!organizationId) {
      setMessage("Choose a target organization.");
      return;
    }
    setLoading(true);
    setMessage(null);
    try {
      if (!qbSnapshot) {
        setMessage("Retrieve QuickBooks customers or stage the developer JSON fallback first.");
        return;
      }

      const [infoFloCompanyCsv, infoFloContactsCsv] = await Promise.all([
        readFileText(companyFile),
        readFileText(contactsFile),
      ]);

      const { body } = await createCustomerContactMigrationBatch({
        organizationId,
        sourceLabel,
        quickBooksSourceSnapshotId: qbSnapshot.id,
        qbSourceLabel: qbSnapshot.sourceMode === "live"
          ? `Connected QuickBooks: ${qbSnapshot.connectedCompanyName ?? qbSnapshot.quickBooksCompanyId ?? "unknown company"}`
          : "Uploaded QuickBooks customer JSON fallback",
        infoFloCompanyCsv,
        infoFloCompanyFilename: companyFile?.name,
        infoFloContactsCsv,
        infoFloContactsFilename: contactsFile?.name,
      });

      if (!body.success || !body.data) {
        setMessage(body.message ?? "Failed to create batch.");
        return;
      }
      setMessage(`Batch ${body.data.batch.id} staged with status ${body.data.batch.status}.`);
      await refreshBatches();
      await loadDetail(body.data.batch.id);
    } finally {
      setLoading(false);
    }
  };

  const finalizeBatch = async (source: "click" | "step_up_success" = "click") => {
    if (finalizationInFlightRef.current) {
      const reason = "Finalization is already running.";
      setMessage(reason);
      toast({ title: "Finalize already running", description: reason });
      return;
    }
    const state = getCustomerContactFinalizeState({
      hasDetail: Boolean(detail),
      batchStatus: detail?.batch.status,
      confirmationText: finalizeText,
      remainingUnresolved: finalizePreview.remainingUnresolved,
      allowUnresolvedSkips,
      finalizing,
      hasOrganizationId: Boolean(organizationId),
    });
    if (!state.canSubmit) {
      setMessage(state.visibleReason);
      toast({ title: "Finalize blocked", description: state.visibleReason, variant: "destructive" });
      return;
    }
    if (!detail) {
      const reason = "Select a migration batch before finalizing.";
      setMessage(reason);
      toast({ title: "Finalize blocked", description: reason, variant: "destructive" });
      return;
    }
    finalizationInFlightRef.current = true;
    setFinalizing(true);
    setMessage(null);
    toast({ title: "Finalizing import", description: "Submitting finalization request..." });
    try {
      const { body, httpStatus } = await finalizeCustomerContactMigrationBatch(organizationId, detail.batch.id, allowUnresolvedSkips);
      if (!body.success) {
        if (httpStatus === 401 && body.code === "STEP_UP_REQUIRED") {
          const promptMessage = source === "step_up_success"
            ? "Step-up authentication expired before finalization could complete. Please confirm again."
            : "Confirm your identity to finalize this migration.";
          setMessage(promptMessage);
          setStepUpOpen(true);
          toast({ title: "Step-up required", description: promptMessage });
          return;
        }
        const errorMessage = body.message ?? "Finalize failed.";
        setMessage(errorMessage);
        toast({ title: "Finalize failed", description: errorMessage, variant: "destructive" });
        return;
      }
      const counts = body.data?.counts ?? {};
      const summary = [
        `Companies created ${Number(counts.newCompaniesCreated ?? 0)}`,
        `contacts created ${Number(counts.newContactsCreated ?? 0)}`,
        `relationships created ${Number(counts.relationshipsCreated ?? 0)}`,
        `skipped ${Number(counts.rejectedRecords ?? 0)}`,
        `failed ${Number(counts.failedRecords ?? 0)}`,
      ].join(", ");
      toast({ title: "Import finalized", description: summary });
      await refreshBatches();
      await loadDetail(detail.batch.id);
      setMessage(`Finalized ${detail.batch.id}. ${summary}.`);
      setFinalizeText("");
      setAllowUnresolvedSkips(false);
    } catch (error: any) {
      const errorMessage = error?.message || "Finalize failed because the server could not be reached.";
      setMessage(errorMessage);
      toast({ title: "Finalize failed", description: errorMessage, variant: "destructive" });
    } finally {
      finalizationInFlightRef.current = false;
      setFinalizing(false);
    }
  };

  const handleStepUpClose = () => {
    setStepUpOpen(false);
    const cancelled = "Step-up authentication was cancelled. Finalization has not started.";
    setMessage(cancelled);
    toast({ title: "Step-up cancelled", description: cancelled, variant: "destructive" });
  };

  const handleStepUpSuccess = () => {
    setStepUpOpen(false);
    toast({ title: "Step-up confirmed", description: "Continuing finalization..." });
    void finalizeBatch("step_up_success");
  };

  const saveReviewDecision = async (
    recordType: "company" | "contact",
    recordId: string,
    action: "accept_proposed" | "choose_existing" | "create_new" | "select_staged" | "consolidate_staged" | "link_company" | "ignore",
    selectedEntityId?: string,
    selectedEntityIds?: string[],
  ) => {
    if (!detail) return;
    setLoading(true);
    setMessage(null);
    try {
      const { body } = await saveCustomerContactMigrationReviewDecision({
        organizationId,
        batchId: detail.batch.id,
        recordType,
        recordId,
        action,
        selectedEntityId,
        selectedEntityIds,
      });
      if (!body.success || !body.data) {
        setMessage(body.message ?? "Failed to save review decision.");
        return;
      }
      setDetail(body.data);
      await refreshBatches();
      setMessage("Review decision saved; resolved rows leave the active queue after refresh.");
    } finally {
      setLoading(false);
    }
  };

  if (isLoading) {
    return (
      <div className="space-y-4 p-6">
        <Skeleton className="h-8 w-72" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!canAccess) return <NotFound />;

  const summary = detail?.batch.summaryJson ?? {};
  const unresolved = detail
    ? countRows(detail.companyRows, ["ambiguous", "failed"]) +
      countRows(detail.contactRows, ["ambiguous_person", "company_missing", "failed"]) +
      countRows(detail.relationshipRows, ["ambiguous", "failed"])
    : 0;
  const finalizePreview = detail?.finalizePreview ?? {
    companiesToCreate: 0,
    companiesToUpdate: 0,
    contactsToCreate: 0,
    contactsToUpdate: 0,
    relationshipsToCreate: 0,
    relationshipsToUpdate: 0,
    remainingUnresolved: unresolved,
  };
  const finalizeState = getCustomerContactFinalizeState({
    hasDetail: Boolean(detail),
    batchStatus: detail?.batch.status,
    confirmationText: finalizeText,
    remainingUnresolved: finalizePreview.remainingUnresolved,
    allowUnresolvedSkips,
    finalizing,
    hasOrganizationId: Boolean(organizationId),
  });

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold">Customer & Contact Migration</h1>
            <Badge variant="outline">Platform developer</Badge>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            Stage QuickBooks, InfoFlo company, and InfoFlo contact sources before any permanent customer data changes.
          </p>
        </div>
        <Button type="button" variant="outline" className="gap-2" onClick={refreshBatches} disabled={!organizationId || loading}>
          <RefreshCw className="h-4 w-4" />
          Refresh
        </Button>
      </div>

      {message && (
        <Card className="border-amber-500/30 bg-amber-500/5">
          <CardContent className="flex items-start gap-3 p-4 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-500" />
            <span>{message}</span>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Stage Batch</CardTitle>
          <CardDescription>Select the tenant, retrieve QuickBooks customers, upload InfoFlo files, then stage a dry-run batch.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="space-y-3">
            <div className="text-sm font-medium">1. Select organization</div>
            <div className="grid gap-3 lg:grid-cols-2">
              <Label className="block space-y-1">
                <span>Target organization</span>
                <select
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  value={organizationId}
                  onChange={(event) => setOrganizationId(event.target.value)}
                >
                  {organizations.map((org) => (
                    <option key={org.id} value={org.id}>{org.name} ({org.slug})</option>
                  ))}
                </select>
              </Label>
              <Label className="block space-y-1">
                <span>Source label</span>
                <Input value={sourceLabel} onChange={(event) => setSourceLabel(event.target.value)} />
              </Label>
            </div>
            {selectedOrg && <div className="font-mono text-xs text-muted-foreground">{selectedOrg.id}</div>}
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm font-medium">2. Retrieve QuickBooks customers</div>
              <Button type="button" variant="outline" size="sm" className="gap-2" onClick={refreshQuickBooksStatus} disabled={!organizationId || loading}>
                <RefreshCw className="h-4 w-4" />
                Refresh status
              </Button>
            </div>
            <div className="rounded-md border p-4">
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                <div>
                  <div className="text-xs text-muted-foreground">Connected QuickBooks company</div>
                  <div className="mt-1 text-sm font-medium">{qbStatus?.connectedCompanyName ?? "Not connected"}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Last successful sync</div>
                  <div className="mt-1 text-sm font-medium">{formatDateTime(qbStatus?.lastSuccessfulSyncAt)}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Customers retrieved</div>
                  <div className="mt-1 text-sm font-medium">{qbSnapshot?.retrievedCount ?? 0}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Retrieve progress</div>
                  <div className="mt-1 text-sm font-medium">{qbProgress ?? (qbStatus?.connected ? "Ready" : "Waiting for connection")}</div>
                </div>
              </div>

              {qbStatus?.healthState === "transient_error" || qbStatus?.healthMessage ? (
                <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-amber-900">
                  {qbStatus.healthMessage ?? "QuickBooks reported a transient API error."}
                </div>
              ) : null}

              <div className="mt-3">
                <div className="text-xs text-muted-foreground">API errors</div>
                <div className="mt-1 text-sm font-medium">{qbApiError ?? "None"}</div>
              </div>

              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  type="button"
                  className="gap-2"
                  onClick={retrieveQuickBooksCustomers}
                  disabled={loading || !organizationId || !qbStatus?.connected}
                >
                  <DatabaseZap className="h-4 w-4" />
                  Fetch from connected QuickBooks
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowQbFallback((value) => !value)}
                  disabled={loading || !organizationId}
                >
                  Upload QuickBooks customer JSON
                </Button>
              </div>

              {!qbStatus?.connected && (
                <p className="mt-3 text-sm text-muted-foreground">
                  Connect QuickBooks for this organization to fetch automatically, or use the developer fallback for offline staging.
                </p>
              )}

              {showQbFallback && (
                <div className="mt-4 space-y-3 rounded-md border bg-muted/30 p-3">
                  <Label className="block space-y-1">
                    <span>Advanced / offline fallback JSON</span>
                    <Textarea rows={7} value={qbJson} onChange={(event) => setQbJson(event.target.value)} className="font-mono text-xs" />
                  </Label>
                  <Button type="button" variant="secondary" className="gap-2" onClick={uploadQuickBooksFallback} disabled={loading || !organizationId}>
                    <Upload className="h-4 w-4" />
                    Stage uploaded QuickBooks source
                  </Button>
                </div>
              )}
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Label className="block space-y-1">
              <span>3. Upload InfoFlo company CSV</span>
              <Input type="file" accept=".csv,text/csv" onChange={(event) => setCompanyFile(event.target.files?.[0] ?? null)} />
            </Label>
            <Label className="block space-y-1">
              <span>4. Upload InfoFlo contacts CSV</span>
              <Input type="file" accept=".csv,text/csv" onChange={(event) => setContactsFile(event.target.files?.[0] ?? null)} />
            </Label>
          </div>

          <div className="flex justify-end">
            <Button type="button" className="gap-2" onClick={createBatch} disabled={loading || !organizationId || !qbSnapshot}>
              <Upload className="h-4 w-4" />
              5. Parse, Validate, and Match
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 xl:grid-cols-[340px_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Batches</CardTitle>
            <CardDescription>Recent staged imports for the selected tenant.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {batches.length === 0 ? (
              <p className="text-sm text-muted-foreground">No batches yet.</p>
            ) : batches.map((batch) => (
              <button
                key={batch.id}
                type="button"
                className="w-full rounded-md border p-3 text-left text-sm hover:bg-muted"
                onClick={() => loadDetail(batch.id)}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs">{batch.id}</span>
                  <Badge variant={batch.status === "completed" ? "default" : batch.status === "failed" ? "destructive" : "secondary"}>
                    {batch.status}
                  </Badge>
                </div>
                <div className="mt-1 truncate text-xs text-muted-foreground">{batch.sourceLabel || batch.createdAt}</div>
              </button>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base">Preview & Reports</CardTitle>
                <CardDescription>Inspect staged rows and exact permanent-change counts before finalization.</CardDescription>
              </div>
              {detail && <Badge variant={unresolved > 0 ? "destructive" : "default"}>{unresolved} unresolved</Badge>}
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {!detail ? (
              <p className="text-sm text-muted-foreground">Select or create a batch to inspect it.</p>
            ) : (
              <>
                <div className="grid gap-2 md:grid-cols-3 xl:grid-cols-6">
                  {[
                    ["QB companies", summary.quickBooksCompaniesRead],
                    ["InfoFlo companies", summary.infoFloCompaniesRead],
                    ["InfoFlo contacts", summary.infoFloContactsRead],
                    ["Companies", detail.companyRows.length],
                    ["Contacts", detail.contactRows.length],
                    ["Relationships", detail.relationshipRows.length],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="rounded-md border p-3">
                      <div className="text-xs text-muted-foreground">{String(label)}</div>
                      <div className="mt-1 text-xl font-semibold">{String(value ?? 0)}</div>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap gap-2">
                  {reportKinds.map((kind) => (
                    <a
                      key={kind}
                      href={customerContactMigrationReportUrl(organizationId, detail.batch.id, kind)}
                      className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm hover:bg-muted"
                    >
                      <Download className="h-4 w-4" />
                      {kind}
                    </a>
                  ))}
                </div>

                <ExceptionReviewPanel
                  detail={detail}
                  manualEntityIds={manualEntityIds}
                  setManualEntityIds={setManualEntityIds}
                  onDecision={saveReviewDecision}
                  loading={loading}
                />

                <div className="grid gap-4 lg:grid-cols-3">
                  <RecordPreview title="Company Records" rows={detail.companyRows} />
                  <RecordPreview title="Contact Records" rows={detail.contactRows} />
                  <RecordPreview title="Relationships" rows={detail.relationshipRows} />
                </div>

                <div className="rounded-md border p-4">
                  <div className="mb-3 flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-primary" />
                    <div className="font-medium">Finalize</div>
                  </div>
                  <div className="mb-4 grid gap-2 md:grid-cols-3 xl:grid-cols-7">
                    {[
                      ["Companies to create", finalizePreview.companiesToCreate],
                      ["Companies to update", finalizePreview.companiesToUpdate],
                      ["Contacts to create", finalizePreview.contactsToCreate],
                      ["Contacts to update", finalizePreview.contactsToUpdate],
                      ["Relationships to create", finalizePreview.relationshipsToCreate],
                      ["Relationships to update", finalizePreview.relationshipsToUpdate],
                      ["Remaining unresolved", finalizePreview.remainingUnresolved],
                    ].map(([label, value]) => (
                      <div key={String(label)} className="rounded-md border p-3">
                        <div className="text-xs text-muted-foreground">{String(label)}</div>
                        <div className="mt-1 text-lg font-semibold">{String(value ?? 0)}</div>
                      </div>
                    ))}
                  </div>
                  {finalizePreview.remainingUnresolved > 0 && (
                    <Label className="mb-3 flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={allowUnresolvedSkips}
                        onChange={(event) => setAllowUnresolvedSkips(event.target.checked)}
                        disabled={loading}
                      />
                      <span>Approve unresolved skips</span>
                    </Label>
                  )}
                  <div className="grid gap-3 md:grid-cols-[1fr_auto]">
                    <Input
                      placeholder="Type FINALIZE"
                      value={finalizeText}
                      onChange={(event) => setFinalizeText(event.target.value)}
                      disabled={!finalizableBatchStatuses.has(String(detail.batch.status)) || loading || finalizing}
                    />
                    <Button type="button" className="gap-2" onClick={() => void finalizeBatch("click")} disabled={!finalizeState.canSubmit}>
                      {finalizing ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
                      {finalizing ? "Finalizing..." : "Finalize Import"}
                    </Button>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground" aria-live="polite">
                    Current batch status: <span className="font-mono">{finalizeState.batchStatusLabel}</span>. {finalizeState.visibleReason}
                  </p>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
      <CustomerContactStepUpModal
        open={stepUpOpen}
        onClose={handleStepUpClose}
        onSuccess={handleStepUpSuccess}
      />
    </div>
  );
}

function RecordPreview({ title, rows }: { title: string; rows: Array<Record<string, any>> }) {
  return (
    <div className="rounded-md border">
      <div className="flex items-center justify-between border-b p-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <DatabaseZap className="h-4 w-4 text-muted-foreground" />
          {title}
        </div>
        <Badge variant="secondary">{rows.length}</Badge>
      </div>
      <div className="max-h-80 divide-y overflow-auto">
        {rows.slice(0, 30).map((row) => (
          <div key={row.id} className="p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono">{row.sourceRecordId || row.rowNumber || row.id}</span>
              <Badge variant={String(row.status).includes("failed") || String(row.status).includes("ambiguous") ? "destructive" : "outline"}>
                {row.status}
              </Badge>
            </div>
            <pre className="mt-2 max-h-24 overflow-auto rounded bg-muted p-2 text-[11px]">
              {JSON.stringify(row.normalizedJson ?? row.proposedChangesJson ?? {}, null, 2)}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}

function unresolvedCompanyRows(detail: CustomerContactMigrationBatchDetail) {
  return detail.companyRows.filter((row) => ["ambiguous", "failed"].includes(String(row.status)));
}

function unresolvedContactRows(detail: CustomerContactMigrationBatchDetail) {
  return detail.contactRows.filter((row) => ["ambiguous_person", "company_missing", "failed"].includes(String(row.status)));
}

function unresolvedRelationshipRows(detail: CustomerContactMigrationBatchDetail) {
  return detail.relationshipRows.filter((row) => ["ambiguous", "failed"].includes(String(row.status)));
}

function resolvedReviewRows(rows: Array<Record<string, any>>, unresolvedStatuses: string[]) {
  return rows.filter((row) => Boolean(row.reviewDecisionJson) || (!unresolvedStatuses.includes(String(row.status)) && String(row.status) !== "pending"));
}

function sortedCandidates(row: Record<string, any>) {
  return Array.isArray(row.matchCandidatesJson)
    ? [...row.matchCandidatesJson].sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
    : [];
}

function sourceLabel(row: Record<string, any>) {
  const normalized = row.normalizedJson ?? {};
  return normalized.name || normalized.fullName || [normalized.firstName, normalized.lastName].filter(Boolean).join(" ") || row.sourceRecordId || row.id;
}

function valueOrDash(value: unknown) {
  const text = String(value ?? "").trim();
  return text || "-";
}

function addressLine(record: Record<string, any>, prefix = "") {
  return [record[`${prefix}Street1`] ?? record.street1, record[`${prefix}Street2`] ?? record.street2].filter(Boolean).join(", ");
}

function cityStateLine(record: Record<string, any>, prefix = "") {
  return [record[`${prefix}City`] ?? record.city, record[`${prefix}State`] ?? record.state, record[`${prefix}PostalCode`] ?? record.postalCode].filter(Boolean).join(" ");
}

function candidateReasonParts(reason: unknown) {
  const text = String(reason ?? "").trim();
  if (!text) return ["No reason recorded"];
  const lower = text.toLowerCase();
  const factors = ["normalized name", "email domain", "phone", "address", "quickbooks", "infoflo", "relationship", "email", "mobile"]
    .filter((factor) => lower.includes(factor));
  return factors.length > 0 ? factors : [text];
}

function companyCandidateLabel(candidate: Record<string, any>) {
  const name = candidate.companyName || candidate.displayName || candidate.fullyQualifiedName || candidate.id;
  const identifiers = [candidate.quickBooksCustomerId, candidate.sourceRecordId, candidate.phone, candidate.email].filter(Boolean).join(" | ");
  return identifiers ? `${name} (${identifiers})` : String(name);
}

function suggestedCompanyReason(contact: Record<string, any>, candidate: Record<string, any>) {
  const normalized = contact.normalizedJson ?? {};
  const reasons: string[] = [];
  const companyName = String(normalized.companyName ?? "").trim().toLowerCase();
  const candidateName = String(candidate.companyName ?? candidate.displayName ?? "").trim().toLowerCase();
  if (companyName && candidateName && companyName === candidateName) reasons.push("exact company name");
  if (companyName && candidateName && normalizeLoose(companyName) === normalizeLoose(candidateName)) reasons.push("normalized company name");
  const contactDomain = String(normalized.email ?? "").split("@")[1]?.toLowerCase();
  const candidateDomain = String(candidate.email ?? "").split("@")[1]?.toLowerCase();
  if (contactDomain && candidateDomain && contactDomain === candidateDomain) reasons.push("contact email domain");
  if (normalized.phone && candidate.phone && normalizeLoose(normalized.phone) === normalizeLoose(candidate.phone)) reasons.push("matching phone");
  return reasons.length > 0 ? reasons.join(", ") : "manual search candidate";
}

function normalizeLoose(value: unknown) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function FieldRows({ rows }: { rows: Array<[string, unknown]> }) {
  return (
    <div className="divide-y rounded-md border">
      {rows.map(([label, value]) => (
        <div key={label} className="grid gap-1 p-2 text-xs md:grid-cols-[150px_minmax(0,1fr)]">
          <div className="font-medium text-muted-foreground">{label}</div>
          <div className="break-words">{valueOrDash(value)}</div>
        </div>
      ))}
    </div>
  );
}

function CandidateComparison({
  recordType,
  row,
  candidate,
  detail,
}: {
  recordType: "company" | "contact";
  row: Record<string, any>;
  candidate: Record<string, any> | null;
  detail: CustomerContactMigrationBatchDetail;
}) {
  if (!candidate) return null;
  const source = row.normalizedJson ?? {};
  const companyCandidate = recordType === "company" ? detail.reviewContext?.companyCandidates?.[candidate.id] : null;
  const contactCandidate = recordType === "contact" ? detail.reviewContext?.contactCandidates?.[candidate.id] : null;
  const existing = companyCandidate ?? contactCandidate;

  const sourceRows: Array<[string, unknown]> = recordType === "company"
    ? [
      ["Company name", source.name],
      ["QuickBooks ID", source.quickBooksCustomerId],
      ["Existing customer ID", row.selectedCustomerId],
      ["Address", source.street1],
      ["City/State", [source.city, source.state, source.postalCode].filter(Boolean).join(" ")],
      ["Phone", source.phone],
      ["Email", source.email],
      ["Payment terms", (row.rawJson?.quickBooks?.TermRef as any)?.name ?? source.paymentTerms],
      ["Source system(s)", row.sourceSystem],
      ["External identity mappings", [source.sourceRecordId, source.quickBooksCustomerId].filter(Boolean).join(", ")],
    ]
    : [
      ["Name", source.fullName || [source.firstName, source.lastName].filter(Boolean).join(" ")],
      ["Email", source.email],
      ["Phone", source.phone || source.mobile],
      ["Current linked companies", source.companyName],
      ["Source system(s)", row.sourceSystem],
      ["External identity mappings", source.sourceRecordId],
    ];

  const existingRows: Array<[string, unknown]> = recordType === "company"
    ? [
      ["Staged record ID", existing?.stagedRecordId],
      ["Company name", existing?.companyName],
      ["Display name", existing?.displayName],
      ["Fully qualified name", existing?.fullyQualifiedName],
      ["QuickBooks ID", existing?.quickBooksCustomerId ?? existing?.externalAccountingId],
      ["Source record ID", existing?.sourceRecordId],
      ["Existing customer ID", existing?.existingPrintersHeroCustomerId ?? existing?.id ?? candidate.id],
      ["Parent/sub-customer", existing?.isSubCustomer ? `Sub-customer of ${existing?.parentCustomerName ?? existing?.parentCustomerId ?? "parent"}` : "Parent/standalone"],
      ["Active", existing?.active == null ? null : existing.active ? "Active" : "Inactive"],
      ["Address", existing?.address || addressLine(existing ?? {}, "billing") || addressLine(existing ?? {}, "shipping")],
      ["City/State", [existing?.city, existing?.state, existing?.postalCode].filter(Boolean).join(" ") || cityStateLine(existing ?? {}, "billing") || cityStateLine(existing ?? {}, "shipping")],
      ["Phone", existing?.phone],
      ["Email", existing?.email],
      ["Payment terms", existing?.paymentTerms],
      ["Balance", existing?.balance],
      ["Existing contacts", (existing?.existingContacts ?? []).map((contact: any) => [contact.firstName, contact.lastName].filter(Boolean).join(" ")).filter(Boolean).join(", ")],
      ["Source system(s)", (existing?.sourceSystems ?? []).join(", ")],
      ["External identity mappings", (existing?.externalIdentityMappings ?? existing?.existingExternalIdentityMappings ?? []).map((identity: any) => `${identity.sourceSystem}:${identity.sourceRecordId}`).join(", ")],
      ["Dependent contacts", (existing?.dependentContacts ?? []).map((contact: any) => sourceLabel(contact)).join(", ")],
    ]
    : [
      ["Name", existing ? [existing.firstName, existing.lastName].filter(Boolean).join(" ") : candidate.id],
      ["Email", existing?.email],
      ["Phone", existing?.phone || existing?.mobile],
      ["Current linked companies", (existing?.linkedCompanies ?? []).map((company: any) => company.companyName).filter(Boolean).join(", ")],
      ["Source system(s)", (existing?.sourceSystems ?? []).join(", ")],
      ["External identity mappings", (existing?.externalIdentityMappings ?? []).map((identity: any) => `${identity.sourceSystem}:${identity.sourceRecordId}`).join(", ")],
    ];

  return (
    <div className="rounded-md border bg-muted/20 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-muted-foreground">Side-by-side candidate comparison</div>
        <Badge variant="outline">Score {String(candidate.score ?? "")}</Badge>
      </div>
      <div className="grid gap-3 xl:grid-cols-2">
        <div>
          <div className="mb-1 text-xs font-medium">Source record</div>
          <FieldRows rows={sourceRows} />
        </div>
        <div>
          <div className="mb-1 text-xs font-medium">Candidate</div>
          <FieldRows rows={existingRows} />
        </div>
      </div>
      <div className="mt-3">
        <div className="text-xs font-medium text-muted-foreground">Why this candidate matched</div>
        <div className="mt-2 flex flex-wrap gap-2">
          {candidateReasonParts(candidate.reason).map((part) => (
            <Badge key={part} variant="secondary">{part}</Badge>
          ))}
        </div>
        <div className="mt-2 text-xs text-muted-foreground">{String(candidate.reason ?? "")}</div>
      </div>
    </div>
  );
}

function ExceptionReviewPanel({
  detail,
  manualEntityIds,
  setManualEntityIds,
  onDecision,
  loading,
}: {
  detail: CustomerContactMigrationBatchDetail;
  manualEntityIds: Record<string, string>;
  setManualEntityIds: (value: Record<string, string>) => void;
  onDecision: (
    recordType: "company" | "contact",
    recordId: string,
    action: "accept_proposed" | "choose_existing" | "create_new" | "select_staged" | "consolidate_staged" | "link_company" | "ignore",
    selectedEntityId?: string,
    selectedEntityIds?: string[],
  ) => Promise<void>;
  loading: boolean;
}) {
  const [filter, setFilter] = useState<"unresolved" | "company" | "contact" | "relationship" | "resolved">("unresolved");
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<Record<string, string>>({});
  const companies = unresolvedCompanyRows(detail);
  const contacts = unresolvedContactRows(detail);
  const relationships = unresolvedRelationshipRows(detail);
  const resolvedRows = [
    ...resolvedReviewRows(detail.companyRows, ["ambiguous", "failed"]).map((row) => ({ recordType: "company" as const, row, isResolved: true })),
    ...resolvedReviewRows(detail.contactRows, ["ambiguous_person", "company_missing", "failed"]).map((row) => ({ recordType: "contact" as const, row, isResolved: true })),
    ...resolvedReviewRows(detail.relationshipRows, ["ambiguous", "failed"]).map((row) => ({ recordType: "relationship" as const, row, isResolved: true })),
  ];
  const contactById = new Map(detail.contactRows.map((row) => [row.id, row]));
  const relationshipsByCompanyId = new Map<string, Array<Record<string, any>>>();
  for (const relationship of detail.relationshipRows) {
    if (!relationship.companyRecordId) continue;
    const companyRelationships = relationshipsByCompanyId.get(relationship.companyRecordId) ?? [];
    companyRelationships.push(relationship);
    relationshipsByCompanyId.set(relationship.companyRecordId, companyRelationships);
  }
  const rows = [
    ...companies.map((row) => ({ recordType: "company" as const, row, isResolved: false })),
    ...contacts.map((row) => ({ recordType: "contact" as const, row, isResolved: false })),
    ...relationships.map((row) => ({ recordType: "relationship" as const, row, isResolved: false })),
  ];
  const visibleRows = filter === "resolved"
    ? resolvedRows
    : rows.filter((entry) =>
      filter === "unresolved" ||
      (filter === "company" && entry.recordType === "company") ||
      (filter === "contact" && entry.recordType === "contact") ||
      (filter === "relationship" && entry.recordType === "relationship")
    );
  const dependentContactCount = companies.reduce((count, company) => {
    const relationships = relationshipsByCompanyId.get(company.id) ?? [];
    return count + relationships.filter((relationship) => relationship.contactRecordId && contactById.has(relationship.contactRecordId)).length;
  }, 0);
  const filters = [
    ["unresolved", `Unresolved (${rows.length})`],
    ["company", `Company exceptions (${companies.length})`],
    ["contact", `Contact exceptions (${contacts.length})`],
    ["relationship", `Relationship exceptions (${relationships.length})`],
    ["resolved", `Resolved (${resolvedRows.length})`],
  ] as const;

  return (
    <div className="rounded-md border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div>
          <div className="text-sm font-medium">Exception Review</div>
          <div className="text-xs text-muted-foreground">Company exceptions with dependent contacts, plus true contact exceptions</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge variant={rows.length > 0 ? "destructive" : "default"}>{rows.length} exceptions</Badge>
          {dependentContactCount > 0 ? <Badge variant="outline">{dependentContactCount} dependent contacts</Badge> : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 border-b p-3">
        {filters.map(([value, label]) => (
          <Button
            key={value}
            type="button"
            size="sm"
            variant={filter === value ? "secondary" : "outline"}
            onClick={() => setFilter(value)}
          >
            {label}
          </Button>
        ))}
      </div>
      {visibleRows.length === 0 ? (
        <div className="p-4 text-sm text-muted-foreground">No records match this review filter.</div>
      ) : (
        <div className="divide-y">
          {visibleRows.map(({ recordType, row, isResolved }) => {
            const candidates = sortedCandidates(row);
            const proposed = candidates[0] ?? null;
            const manualKey = `${recordType}:${row.id}`;
            const selectedCandidateId = selectedCandidateIds[manualKey] ?? proposed?.id ?? "";
            const selectedCandidate = candidates.find((candidate: any) => candidate.id === selectedCandidateId) ?? proposed;
            const selectedCandidateContext = recordType === "company" && selectedCandidate
              ? detail.reviewContext?.companyCandidates?.[selectedCandidate.id]
              : recordType === "contact" && selectedCandidate
                ? detail.reviewContext?.contactCandidates?.[selectedCandidate.id]
                : null;
            const selectedCandidateSelectable = selectedCandidate ? Boolean(selectedCandidateContext && selectedCandidateContext.selectable !== false && selectedCandidateContext.missing !== true) : false;
            const stagedCandidateIds = recordType === "company"
              ? candidates
                .filter((candidate: any) => detail.reviewContext?.companyCandidates?.[candidate.id]?.candidateType === "staged_company")
                .map((candidate: any) => String(candidate.id))
              : [];
            const companyLinkKey = `${manualKey}:company`;
            const searchableCompanies = detail.reviewContext?.searchableCompanyCandidates ?? [];
            const searchableExistingCompanies = searchableCompanies.filter((company: any) => company.candidateType === "existing_company");
            const warnings = Array.isArray(row.warningsJson) ? row.warningsJson : [];
            const dependentContacts = recordType === "company"
              ? (relationshipsByCompanyId.get(row.id) ?? [])
                .map((relationship) => relationship.contactRecordId ? contactById.get(relationship.contactRecordId) : null)
                .filter((contact): contact is Record<string, any> => Boolean(contact))
              : [];
            return (
              <div key={manualKey} className="space-y-3 p-4 text-sm transition-all duration-300 ease-in-out">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-medium">{recordType === "company" ? "Company" : recordType === "contact" ? "Contact" : "Relationship"}: {sourceLabel(row)}</div>
                    <div className="font-mono text-xs text-muted-foreground">{row.sourceRecordId || row.id}</div>
                  </div>
                  <Badge variant={isResolved ? "default" : "destructive"}>{row.status}</Badge>
                </div>

                <div className="grid gap-3 lg:grid-cols-3">
                  <div className="rounded-md border p-3">
                    <div className="text-xs font-medium text-muted-foreground">Source record</div>
                    <pre className="mt-2 max-h-44 overflow-auto rounded bg-muted p-2 text-[11px]">
                      {JSON.stringify(row.normalizedJson ?? row.rawJson ?? {}, null, 2)}
                    </pre>
                  </div>
                  <div className="rounded-md border p-3">
                    <div className="text-xs font-medium text-muted-foreground">Proposed match</div>
                    {proposed ? (
                      <div className="mt-2 space-y-1">
                        <div className="font-mono text-xs">{proposed.id}</div>
                        <div>Score {String(proposed.score ?? "")}</div>
                        <div>{String(proposed.reason ?? "")}</div>
                      </div>
                    ) : (
                      <div className="mt-2 text-muted-foreground">No proposed match</div>
                    )}
                    <div className="mt-3 text-xs font-medium text-muted-foreground">Conflicting fields</div>
                    <div className="mt-1 text-xs">{warnings.length > 0 ? warnings.join("; ") : "None recorded"}</div>
                  </div>
                  <div className="rounded-md border p-3">
                    <div className="text-xs font-medium text-muted-foreground">All candidates</div>
                    <div className="mt-2 max-h-44 space-y-2 overflow-auto">
                      {candidates.length === 0 ? (
                        <div className="text-muted-foreground">No candidates</div>
                      ) : candidates.map((candidate: any) => (
                        (() => {
                          const context = recordType === "company"
                            ? detail.reviewContext?.companyCandidates?.[candidate.id]
                            : recordType === "contact"
                              ? detail.reviewContext?.contactCandidates?.[candidate.id]
                              : null;
                          const disabled = !context || context.selectable === false || context.missing === true;
                          return (
                        <button
                          key={`${candidate.id}:${candidate.reason}`}
                          type="button"
                          disabled={disabled}
                          className={`w-full rounded border p-2 text-left transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60 ${selectedCandidateId === candidate.id ? "border-primary bg-primary/5" : ""}`}
                          onClick={() => !disabled && setSelectedCandidateIds({ ...selectedCandidateIds, [manualKey]: candidate.id })}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs">{candidate.id}</span>
                            <Badge variant="outline">{String(candidate.score ?? "")}</Badge>
                          </div>
                          {context?.candidateType === "staged_company" ? <div className="mt-1 text-xs font-medium">{companyCandidateLabel(context)}</div> : null}
                          {disabled ? <div className="mt-1 text-xs text-destructive">Underlying candidate record could not be loaded.</div> : null}
                          <div className="mt-1 text-xs">{String(candidate.reason ?? "")}</div>
                        </button>
                          );
                        })()
                      ))}
                    </div>
                  </div>
                </div>

                {(recordType === "company" || recordType === "contact") && selectedCandidate ? (
                  <CandidateComparison recordType={recordType} row={row} candidate={selectedCandidate} detail={detail} />
                ) : null}

                {dependentContacts.length > 0 ? (
                  <div className="rounded-md border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-medium text-muted-foreground">Dependent contacts</div>
                      <Badge variant="outline">{dependentContacts.length}</Badge>
                    </div>
                    <div className="mt-2 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                      {dependentContacts.map((contact) => (
                        <div key={contact.id} className="rounded border p-2">
                          <div className="font-medium">{sourceLabel(contact)}</div>
                          <div className="mt-1 font-mono text-xs text-muted-foreground">{contact.sourceRecordId || contact.id}</div>
                          <div className="mt-1 text-xs text-muted-foreground">{contact.status}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {recordType === "relationship" ? (
                  <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
                    Resolve the related company or contact exception to refresh this relationship.
                  </div>
                ) : null}

                {recordType !== "relationship" && !isResolved ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={loading || !selectedCandidate || !selectedCandidateSelectable}
                    onClick={() => {
                      if (!selectedCandidate || !selectedCandidateSelectable) return;
                      if (recordType === "company" && selectedCandidateContext?.candidateType === "staged_company") {
                        void onDecision("company", row.id, "select_staged", undefined, [selectedCandidate.id]);
                        return;
                      }
                      void onDecision(recordType, row.id, "choose_existing", selectedCandidate.id);
                    }}
                  >
                    {recordType === "company" ? "Accept candidate" : "Link existing contact"}
                  </Button>
                  {recordType === "company" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={loading || stagedCandidateIds.length < 2}
                      onClick={() => onDecision("company", row.id, "consolidate_staged", undefined, stagedCandidateIds)}
                    >
                      Consolidate staged source records
                    </Button>
                  ) : null}
                  {recordType === "company" ? (
                    <>
                      <Input
                        className="h-9 w-80"
                        list={`existing-company-candidates-${row.id}`}
                        placeholder="Search existing companies"
                        value={manualEntityIds[companyLinkKey] ?? ""}
                        onChange={(event) => setManualEntityIds({ ...manualEntityIds, [companyLinkKey]: event.target.value })}
                      />
                      <datalist id={`existing-company-candidates-${row.id}`}>
                        {searchableExistingCompanies.map((company: any) => (
                          <option key={company.id} value={company.id} label={companyCandidateLabel(company)} />
                        ))}
                      </datalist>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={loading || !manualEntityIds[companyLinkKey]?.trim()}
                        onClick={() => onDecision("company", row.id, "choose_existing", manualEntityIds[companyLinkKey]?.trim())}
                      >
                        Link existing company
                      </Button>
                    </>
                  ) : null}
                  {recordType === "contact" ? (
                    <>
                      <Input
                        className="h-9 w-80"
                        list={`company-candidates-${row.id}`}
                        placeholder="Search companies by name, domain, or phone"
                        value={manualEntityIds[companyLinkKey] ?? ""}
                        onChange={(event) => setManualEntityIds({ ...manualEntityIds, [companyLinkKey]: event.target.value })}
                      />
                      <datalist id={`company-candidates-${row.id}`}>
                        {searchableCompanies.map((company: any) => (
                          <option key={company.id} value={company.id} label={`${companyCandidateLabel(company)} - ${suggestedCompanyReason(row, company)}`} />
                        ))}
                      </datalist>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={loading || !manualEntityIds[companyLinkKey]?.trim()}
                        onClick={() => onDecision("contact", row.id, "link_company", manualEntityIds[companyLinkKey]?.trim())}
                      >
                        Link contact to company
                      </Button>
                    </>
                  ) : null}
                  <Input
                    className="h-9 w-72"
                    placeholder={recordType === "company" ? "Existing company ID" : "Existing contact ID"}
                    value={manualEntityIds[manualKey] ?? ""}
                    onChange={(event) => setManualEntityIds({ ...manualEntityIds, [manualKey]: event.target.value })}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={loading || !manualEntityIds[manualKey]?.trim()}
                    onClick={() => onDecision(recordType, row.id, "choose_existing", manualEntityIds[manualKey]?.trim())}
                  >
                    Override by ID
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={loading}
                    onClick={() => onDecision(recordType, row.id, "create_new")}
                  >
                    Create new {recordType}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={loading}
                    onClick={() => onDecision(recordType, row.id, "ignore")}
                  >
                    Ignore source record
                  </Button>
                </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
