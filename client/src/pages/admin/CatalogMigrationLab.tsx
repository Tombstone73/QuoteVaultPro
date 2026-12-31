import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  Brain,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FlaskConical,
  Loader2,
  PackagePlus,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import type { CatalogMigrationLabAnalyzerResult } from "@shared/catalogMigrationLabSchemas";
import { CATALOG_MIGRATION_LAB_MAX_UPLOAD_BYTES } from "@shared/catalogMigrationLabSchemas";
import type {
  ProductIntakeAnswer,
  ProductIntakeAiDiagnostic,
  ProductIntakeAiReadiness,
  ProductIntakeAiRun,
  ProductIntakeBrief,
  ProductIntakeOptionChoice,
  ProductIntakeQuestion,
  ProductIntakeReadiness,
  ProductIntakeSession,
  ProductIntakeCreateDraftResponse,
  ProductIntakeDraftQuality,
  ProductIntakeSessionDetail,
} from "@shared/productIntakeWizardSchemas";
import { isProductIntakeOptionQuestion, isRetiredProductIntakeQuestion } from "@shared/productIntakeWizardSchemas";
import { apiRequest } from "@/lib/queryClient";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/useAuth";
import { canUsePlatformTools } from "@/lib/platformAccess";
import { canUseProductPlanning } from "@/lib/productPlanningAccess";
import { useToast } from "@/hooks/use-toast";
import NotFound from "@/pages/not-found";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  SAMPLE_INFOFLO_JSON,
  resolveCatalogMigrationAnalyzerSource,
  type AnalyzerSourceKind,
} from "./catalogMigrationLabSource";
import { ROUTES } from "@/config/routes";

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadJson(data: unknown, fileName: string) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  downloadBlob(blob, fileName);
}

function downloadText(text: string, fileName: string, type = "text/csv;charset=utf-8") {
  downloadBlob(new Blob([text], { type }), fileName);
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function EmptyRow({ colSpan, text }: { colSpan: number; text: string }) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="text-center text-sm text-muted-foreground">
        {text}
      </TableCell>
    </TableRow>
  );
}

function SummaryCard({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs font-medium uppercase text-muted-foreground">{label}</div>
        <div className="mt-2 text-2xl font-semibold">{value}</div>
        {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
      </CardContent>
    </Card>
  );
}

function ConfidenceBadge({ value }: { value: number }) {
  const variant = value >= 75 ? "default" : value >= 45 ? "outline" : "secondary";
  return <Badge variant={variant}>{value}%</Badge>;
}

function formatDateTime(value: string | null | undefined) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function formatSeconds(ms: number) {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

function productNameForSession(session: ProductIntakeSession) {
  return session.brief.productIdentity.likelyProductName.value ?? "Untitled product";
}

function briefSourceValue(session: ProductIntakeSession): "live_ai" | "live_ai_repaired" | "analyzer_fallback" {
  if (session.brief.aiRepair?.accepted) return "live_ai_repaired";
  return session.brief.source === "live_ai" ? "live_ai" : "analyzer_fallback";
}

function briefSourceLabel(session: ProductIntakeSession) {
  const value = briefSourceValue(session);
  if (value === "live_ai_repaired") return "Live AI repaired";
  if (value === "live_ai") return "Live AI";
  return "Analyzer fallback";
}

function missingDecisionCount(session: ProductIntakeSession) {
  return (session.missingDecisions ?? []).length || session.brief.missingDecisions.length;
}

function answeredQuestionCount(session: ProductIntakeSession) {
  return typeof session.confidence?.answeredQuestionCount === "number" ? session.confidence.answeredQuestionCount : 0;
}

function currentSessionConfidence(session: ProductIntakeSession) {
  return typeof session.confidence?.currentConfidence === "number" ? session.confidence.currentConfidence : session.brief.overallConfidence;
}

function reviewStateLabel(value: ProductIntakeReadiness["reviewState"] | ProductIntakeSession["status"] | undefined) {
  if (value === "ready_for_draft") return "Ready For Draft";
  if (value === "needs_review") return "Needs Review";
  if (value === "not_ready") return "Not Ready";
  if (value === "needs_answers") return "Not Ready";
  return "Needs Review";
}

function reviewStateVariant(value: ProductIntakeReadiness["reviewState"] | ProductIntakeSession["status"] | undefined): "default" | "secondary" | "outline" | "destructive" {
  if (value === "ready_for_draft") return "default";
  if (value === "not_ready" || value === "needs_answers") return "destructive";
  return "outline";
}

function estimateSessionReviewState(session: ProductIntakeSession): ProductIntakeReadiness["reviewState"] {
  if (session.status === "abandoned") return "not_ready";
  if (session.status === "needs_answers") return "not_ready";
  if (session.status === "ready_for_draft" && currentSessionConfidence(session) >= 75) return "ready_for_draft";
  return "needs_review";
}

function productIntakeAiStatusLabel(readiness: ProductIntakeAiReadiness | null | undefined) {
  if (!readiness) return "Loading AI status";
  if (readiness.reason === "live_ai_ready") return "Live AI ready";
  if (readiness.reason === "missing_org_ai_settings") return "Missing org AI settings";
  if (readiness.reason === "ai_disabled") return "AI disabled";
  if (readiness.reason === "feature_review_disabled") return "Feature Review disabled";
  if (readiness.reason === "missing_provider_config") return "Missing provider config";
  if (readiness.reason === "missing_encryption_key") return "Missing encryption key";
  return "Provider unavailable";
}

function productIntakeAiStatusMessage(readiness: ProductIntakeAiReadiness | null | undefined) {
  if (!readiness) return "Checking Product Intake AI readiness for this organization.";
  if (readiness.reason === "live_ai_ready") return "Product Intake can attempt Live AI for this organization.";
  if (readiness.reason === "missing_org_ai_settings") return "No organization AI settings row was found. Analyzer fallback will be used.";
  if (readiness.reason === "feature_review_disabled") return "Feature Review is disabled for this organization. Analyzer fallback will be used.";
  if (readiness.reason === "missing_provider_config") return "Provider, model, endpoint, or API key configuration is incomplete. Analyzer fallback will be used.";
  if (readiness.reason === "missing_encryption_key") return "Bring-your-own-key settings exist, but the AI settings encryption key is not configured.";
  if (readiness.reason === "ai_disabled") return "Organization AI is disabled. Analyzer fallback will be used.";
  return "The configured provider is unavailable for Product Intake. Analyzer fallback will be used.";
}

function isProviderUnavailableFallback(reason: string | null | undefined) {
  return /live ai unavailable|provider unavailable|feature review is disabled|ai settings are missing/i.test(reason ?? "");
}

type ProductIntakeRunStatus =
  | "idle"
  | "running_live_ai"
  | "running_analyzer_fallback"
  | "completed_live_ai"
  | "completed_live_ai_repaired"
  | "completed_analyzer_fallback"
  | "timed_out"
  | "failed"
  | "canceled";

type ProductIntakeRunState = {
  status: ProductIntakeRunStatus;
  startedAt: number | null;
  completedAt: number | null;
  timeoutMs: number | null;
  sourceResult: ProductIntakeAiRun["sourceResult"] | null;
  provider: string | null;
  model: string | null;
  message: string;
};

const PRODUCT_INTAKE_UI_TIMEOUT_MS = 60000;

function initialProductIntakeRunState(): ProductIntakeRunState {
  return {
    status: "idle",
    startedAt: null,
    completedAt: null,
    timeoutMs: null,
    sourceResult: null,
    provider: null,
    model: null,
    message: "Idle",
  };
}

function productIntakeRunLabel(status: ProductIntakeRunStatus) {
  if (status === "running_live_ai") return "Running live AI";
  if (status === "running_analyzer_fallback") return "Running analyzer fallback";
  if (status === "completed_live_ai") return "Completed with Live AI";
  if (status === "completed_live_ai_repaired") return "Completed with Live AI repaired";
  if (status === "completed_analyzer_fallback") return "Completed with Analyzer Fallback";
  if (status === "timed_out") return "Timed out";
  if (status === "failed") return "Failed";
  if (status === "canceled") return "Canceled by user";
  return "Idle";
}

function productIntakeResultStatus(brief: ProductIntakeBrief, aiRun?: ProductIntakeAiRun | null): ProductIntakeRunStatus {
  if (aiRun?.sourceResult === "timeout_fallback") return "timed_out";
  if (aiRun?.sourceResult === "live_ai_repaired") return "completed_live_ai_repaired";
  if (aiRun?.sourceResult === "live_ai") return "completed_live_ai";
  if (aiRun?.sourceResult?.endsWith("_fallback")) return "completed_analyzer_fallback";
  if (brief.source === "live_ai" && brief.aiRepair?.accepted) return "completed_live_ai_repaired";
  if (brief.source === "live_ai") return "completed_live_ai";
  if (brief.fallbackReason?.toLowerCase().includes("timed out")) return "timed_out";
  return "completed_analyzer_fallback";
}

function sourceResultForBrief(brief: ProductIntakeBrief): ProductIntakeRunState["sourceResult"] {
  if (brief.source === "live_ai" && brief.aiRepair?.accepted) return "live_ai_repaired";
  if (brief.source === "live_ai") return "live_ai";
  return "analyzer_fallback";
}

function runCompletionMessage(status: ProductIntakeRunStatus, elapsedMs: number, fallbackReason?: string | null) {
  if (status === "completed_live_ai") return `Completed with Live AI in ${formatSeconds(elapsedMs)}.`;
  if (status === "completed_live_ai_repaired") return `Completed with Live AI repaired in ${formatSeconds(elapsedMs)}.`;
  if (status === "timed_out") return fallbackReason ?? `Live AI timed out after ${formatSeconds(elapsedMs)}. Analyzer fallback returned.`;
  if (status === "completed_analyzer_fallback") return `Completed with Analyzer Fallback in ${formatSeconds(elapsedMs)}.`;
  return `Completed in ${formatSeconds(elapsedMs)}.`;
}

function playProductIntakeCompletionSound() {
  try {
    const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextCtor) return;
    const context = new AudioContextCtor();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.08, context.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.22);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.24);
    setTimeout(() => {
      void context.close?.();
    }, 350);
  } catch {
    // Browsers may block audio without a user gesture; the preference stays quiet on failure.
  }
}

function requiredOpenCount(session: ProductIntakeSession) {
  if (session.status !== "needs_answers") return 0;
  return missingDecisionCount(session);
}

function statusVariant(status: ProductIntakeSession["status"]): "default" | "secondary" | "outline" | "destructive" {
  if (status === "ready_for_draft") return "default";
  if (status === "needs_answers") return "outline";
  if (status === "abandoned") return "secondary";
  return "outline";
}

function answerDraftsFromDetail(detail: ProductIntakeSessionDetail | null): Record<string, unknown> {
  if (!detail) return {};
  const byKey = new Map(detail.answers.map((answer) => [answer.questionKey, answer.answer]));
  return Object.fromEntries(detail.questions.map((question) => [
    question.questionKey,
    byKey.has(question.questionKey) ? byKey.get(question.questionKey) : question.defaultValue,
  ]));
}

function editableIntakeQuestions(detail: ProductIntakeSessionDetail) {
  return detail.questions.filter((question) => question.questionKey !== "confirm-category" && !isRetiredProductIntakeQuestion(question) &&
    !detail.brief.corrections?.optionGroups?.some((group) => isProductIntakeOptionQuestion(question.questionKey, group.normalizedGroup)));
}

function draftCreationUnavailableReason(session: ProductIntakeSession | undefined, readiness: ProductIntakeReadiness): string | null {
  if (session?.status === "draft_created" || session?.createdProductId || session?.createdPbv2TreeVersionId) {
    return "Draft product was already created for this session.";
  }
  if (session?.status === "abandoned") return "Abandoned sessions cannot create draft products.";
  if (session?.status && session.status !== "ready_for_draft") {
    return `Session status is ${session.status.replace(/_/g, " ")}; only Ready for Draft sessions can create draft products.`;
  }
  if (readiness.unansweredRequiredCount > 0) {
    return `${readiness.unansweredRequiredCount} required decision(s) still need answers.`;
  }
  const blocker = readiness.penalties?.find((penalty) => penalty.severity === "blocker");
  if (blocker) return blocker.label;
  if (readiness.reviewState && readiness.reviewState !== "ready_for_draft") {
    return `Review state is ${reviewStateLabel(readiness.reviewState)}.`;
  }
  if (!readiness.canCreateDraft) {
    return "The backend did not mark this session eligible for draft creation.";
  }
  return null;
}

export function ProductIntakeSessionSummary({ session, readiness, diagnosticsCount = 0 }: { session: ProductIntakeSession; readiness: ProductIntakeReadiness; diagnosticsCount?: number }) {
  const originalConfidence = typeof session.confidence?.originalConfidence === "number"
    ? session.confidence.originalConfidence
    : typeof session.confidence?.overallConfidence === "number"
      ? session.confidence.overallConfidence
      : session.brief.overallConfidence;
  const currentConfidence = typeof session.confidence?.currentConfidence === "number"
    ? session.confidence.currentConfidence
    : session.brief.overallConfidence;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base">Session Summary</CardTitle>
            <CardDescription>{session.id}</CardDescription>
          </div>
          <Badge variant={statusVariant(session.status)}>{session.status.replace(/_/g, " ")}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-6">
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Source</div>
          <div className="mt-1 font-medium">{session.sourceType.replace(/_/g, " ")}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Brief Source</div>
          <div className="mt-1 font-medium">{briefSourceLabel(session)}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Created</div>
          <div className="mt-1 font-medium">{formatDateTime(session.createdAt)}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Original Confidence</div>
          <div className="mt-1"><ConfidenceBadge value={Number(originalConfidence)} /></div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Current Confidence</div>
          <div className="mt-1"><ConfidenceBadge value={Number(currentConfidence)} /></div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Required Open</div>
          <div className="mt-1 font-medium">{readiness.unansweredRequiredCount}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Answered</div>
          <div className="mt-1 font-medium">{readiness.answeredCount}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Readiness</div>
          <div className="mt-1 font-medium">{reviewStateLabel(readiness.reviewState ?? readiness.status)}</div>
        </div>
        <div>
          <div className="text-xs font-medium uppercase text-muted-foreground">Review Score</div>
          <div className="mt-1 font-medium">{readiness.reviewScore ?? currentConfidence}%</div>
        </div>
        </div>
        <div className="rounded border bg-muted/30 p-3">
          <div className="flex flex-wrap gap-2">
            <Badge variant={readiness.status === "ready_for_draft" ? "default" : "outline"}>
              {readiness.status === "ready_for_draft" ? "Ready for draft" : `${readiness.unansweredRequiredCount} required open`}
            </Badge>
            <Badge variant={reviewStateVariant(readiness.reviewState ?? readiness.status)}>
              {reviewStateLabel(readiness.reviewState ?? readiness.status)}
            </Badge>
            <Badge variant={diagnosticsCount > 0 ? "secondary" : "outline"}>{diagnosticsCount} diagnostics</Badge>
            {session.brief.fallbackReason && <Badge variant="outline">AI fallback used</Badge>}
          </div>
          {readiness.penalties && readiness.penalties.length > 0 && (
            <div className="mt-2 text-xs text-muted-foreground">
              Still needs review: {readiness.penalties.map((penalty) => penalty.label).slice(0, 3).join("; ")}
            </div>
          )}
          {session.brief.source === "rule_based_fallback" && (
            <div className="mt-2 text-xs text-amber-600">
              {isProviderUnavailableFallback(session.brief.fallbackReason)
                ? "Live AI unavailable: Feature Review is disabled or AI settings are missing. Analyzer fallback returned."
                : "Draft creation should be reviewed carefully because this brief did not come from validated AI."}
            </div>
          )}
          {session.brief.source === "rule_based_fallback" && session.brief.fallbackReason && !isProviderUnavailableFallback(session.brief.fallbackReason) && (
            <div className="mt-2 text-xs text-muted-foreground">{session.brief.fallbackReason}</div>
          )}
          {session.brief.missingDecisions.length > 0 && (
            <div className="mt-2 text-xs text-muted-foreground">
              Needs review: {session.brief.missingDecisions.map((decision) => decision.question).slice(0, 3).join("; ")}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function renderQuestionInput(args: {
  question: ProductIntakeQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const { question, value, onChange } = args;
  if (question.questionType === "boolean") {
    return (
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={Boolean(value)}
          onChange={(event) => onChange(event.target.checked)}
        />
        Yes
      </label>
    );
  }
  if (question.questionType === "number") {
    return (
      <input
        type="number"
        className="h-9 w-full rounded-md border bg-background px-3 text-sm"
        value={typeof value === "number" ? value : ""}
        onChange={(event) => onChange(event.target.value === "" ? null : Number(event.target.value))}
      />
    );
  }
  if (question.questionType === "select") {
    return (
      <select
        className="h-9 w-full rounded-md border bg-background px-3 text-sm"
        value={typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : ""}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Select...</option>
        {(question.options ?? []).map((choice) => (
          <option key={String(choice.value)} value={String(choice.value)}>{choice.label}</option>
        ))}
      </select>
    );
  }
  if (question.questionType === "multiselect") {
    const selected = Array.isArray(value) ? value.map(String) : [];
    return (
      <select
        multiple
        className="min-h-24 w-full rounded-md border bg-background px-3 py-2 text-sm"
        value={selected}
        onChange={(event) => onChange(Array.from(event.target.selectedOptions).map((option) => option.value))}
      >
        {(question.options ?? []).map((choice) => (
          <option key={String(choice.value)} value={String(choice.value)}>{choice.label}</option>
        ))}
      </select>
    );
  }
  return (
    <Textarea
      rows={3}
      value={typeof value === "string" ? value : ""}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function questionEvidenceLabel(session: ProductIntakeSession | undefined, question: ProductIntakeQuestion): string | null {
  if (!question.sourcePath) return null;
  const sourcePath = question.sourcePath;
  if (session?.sourceType === "text_description" && sourcePath.startsWith("$.description")) {
    return "Evidence: source description";
  }
  if (sourcePath === "$.source_text") {
    return "Evidence: source text";
  }
  return `Evidence path: ${sourcePath}`;
}

export function ProductIntakeQuestionsWizard({
  session,
  questions,
  answers,
  readiness,
  answerDrafts,
  identity,
  onAnswerChange,
  onSave,
  onAbandon,
  onCreateDraft,
  draftQuality,
  isSaving = false,
  isAbandoning = false,
  isCreatingDraft = false,
}: {
  session?: ProductIntakeSession;
  questions: ProductIntakeQuestion[];
  answers: ProductIntakeAnswer[];
  readiness: ProductIntakeReadiness;
  answerDrafts: Record<string, unknown>;
  identity?: { name: string; category: string; onNameChange: (value: string) => void; onCategoryChange: (value: string) => void };
  onAnswerChange: (questionKey: string, value: unknown) => void;
  onSave: () => void;
  onAbandon: () => void;
  onCreateDraft?: () => void;
  draftQuality?: ProductIntakeDraftQuality | null;
  isSaving?: boolean;
  isAbandoning?: boolean;
  isCreatingDraft?: boolean;
}) {
  const answeredKeys = new Set(answers.filter((answer) => answer.answer != null).map((answer) => answer.questionKey));
  const draftProductId = session?.createdProductId ?? null;
  const draftTreeId = session?.createdPbv2TreeVersionId ?? null;
  const hasCreatedDraft = session?.status === "draft_created" || Boolean(draftProductId || draftTreeId);
  const unavailableReason = draftCreationUnavailableReason(session, readiness);
  const showDraftAction = Boolean(session) || readiness.status === "ready_for_draft" || hasCreatedDraft;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base">Missing Decisions Wizard</CardTitle>
            <CardDescription>{readiness.unansweredRequiredCount} required unanswered; {readiness.answeredCount} answered.</CardDescription>
          </div>
          <Badge variant={reviewStateVariant(readiness.reviewState ?? readiness.status)}>
            {reviewStateLabel(readiness.reviewState ?? readiness.status)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {identity && !hasCreatedDraft && session?.status !== "abandoned" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-sm">
              <span>Product name</span>
              <Input value={identity.name} maxLength={255} onChange={(event) => identity.onNameChange(event.target.value)} />
            </label>
            <label className="block space-y-1 text-sm">
              <span>Category</span>
              <Input value={identity.category} maxLength={100} onChange={(event) => identity.onCategoryChange(event.target.value)} />
            </label>
          </div>
        )}
        {questions.length === 0 ? (
          <div className="text-sm text-muted-foreground">No follow-up questions were generated.</div>
        ) : questions.map((question) => {
          const evidenceLabel = questionEvidenceLabel(session, question);
          return (
          <div key={question.id} className="rounded border p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="font-medium">{question.label}</div>
              <div className="flex flex-wrap items-center gap-2">
                {question.required && <Badge variant="outline">Required</Badge>}
                {answeredKeys.has(question.questionKey) && <Badge variant="secondary">Saved</Badge>}
                {question.confidence != null && <ConfidenceBadge value={question.confidence} />}
              </div>
            </div>
            {question.helpText && <div className="mt-1 text-xs text-muted-foreground">{question.helpText}</div>}
            {evidenceLabel && <div className="mt-2 text-xs text-muted-foreground">{evidenceLabel}</div>}
            <div className="mt-3">{renderQuestionInput({
              question,
              value: answerDrafts[question.questionKey],
              onChange: (value) => onAnswerChange(question.questionKey, value),
            })}</div>
          </div>
          );
        })}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <div className="text-sm text-muted-foreground">
            {hasCreatedDraft
              ? "Draft product was created. Publish remains a separate validation step."
              : readiness.canCreateDraft
                ? "Ready to create one inactive product and one PBV2 DRAFT tree."
                : `Draft creation unavailable: ${unavailableReason ?? "answer required questions and review flagged penalties before draft readiness."}`}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {showDraftAction && (
              <Button type="button" className="gap-2" variant="outline" onClick={onCreateDraft} disabled={!readiness.canCreateDraft || isCreatingDraft || hasCreatedDraft}>
                {isCreatingDraft ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackagePlus className="h-4 w-4" />}
                {hasCreatedDraft ? "Draft Product Created" : isCreatingDraft ? "Creating..." : "Create Draft Product"}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onAbandon} disabled={isAbandoning}>
              {isAbandoning ? "Marking..." : "Mark Abandoned"}
            </Button>
            <Button type="button" onClick={onSave} disabled={questions.length === 0 || isSaving}>
              {isSaving ? "Saving..." : "Save Answers"}
            </Button>
          </div>
        </div>
        {!hasCreatedDraft && unavailableReason && (
          <div className="rounded border bg-muted/30 p-3 text-sm text-muted-foreground">
            <span className="font-medium text-foreground">Draft creation unavailable:</span> {unavailableReason}
          </div>
        )}
        {hasCreatedDraft && (
          <div className="rounded border bg-muted/30 p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="font-medium">Draft Product Created</div>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">Product inactive</Badge>
                <Badge variant="outline">PBV2 draft</Badge>
                <Badge variant="outline">Publish required</Badge>
                <Badge variant="outline">Activation required</Badge>
              </div>
            </div>
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Product ID</div>
                <div className="mt-1 font-mono text-xs">{draftProductId ?? "-"}</div>
              </div>
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">PBV2 Draft Tree ID</div>
                <div className="mt-1 font-mono text-xs">{draftTreeId ?? "-"}</div>
              </div>
            </div>
            {draftProductId && (
              <div className="mt-3 flex flex-wrap gap-2">
                {session?.id && (
                  <Button asChild size="sm" className="gap-2">
                    <Link to={ROUTES.admin.productIntakeReview(session.id)}>
                      <ExternalLink className="h-4 w-4" />
                      Review Draft Product
                    </Link>
                  </Button>
                )}
                <Button asChild size="sm" variant="outline" className="gap-2">
                  <Link to={`/products/${draftProductId}/edit${draftTreeId ? `?draftTreeVersionId=${encodeURIComponent(draftTreeId)}` : ""}`}>
                    <ExternalLink className="h-4 w-4" />
                    Open Full Draft Editor
                  </Link>
                </Button>
                <Button asChild size="sm" variant="outline" className="gap-2">
                  <Link to={`/products/${draftProductId}/builder-v2${draftTreeId ? `?draftTreeVersionId=${encodeURIComponent(draftTreeId)}` : ""}`}>
                    <ExternalLink className="h-4 w-4" />
                    Open PBV2 Draft
                  </Link>
                </Button>
              </div>
            )}
            {draftQuality && (
              <div className="mt-3 rounded border bg-background/60 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">Draft Quality</span>
                  <Badge variant={draftQuality.label === "Needs Review" ? "outline" : "secondary"}>{draftQuality.label}</Badge>
                  <Badge variant="outline">{draftQuality.score}/100</Badge>
                </div>
                {draftQuality.reasons.length > 0 && (
                  <div className="mt-2 text-xs text-muted-foreground">
                    {draftQuality.reasons.slice(0, 3).join("; ")}
                  </div>
                )}
                {draftQuality.warnings.length > 0 && (
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-amber-700 dark:text-amber-300">
                    {draftQuality.warnings.slice(0, 5).map((warning) => <li key={warning}>{warning}</li>)}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function ProductIntakeRunStatusPanel({
  runState,
  now,
  playSound,
  onPlaySoundChange,
}: {
  runState: ProductIntakeRunState;
  now: number;
  playSound: boolean;
  onPlaySoundChange: (value: boolean) => void;
}) {
  const isRunning = runState.status === "running_live_ai" || runState.status === "running_analyzer_fallback";
  const elapsedMs = runState.startedAt ? (runState.completedAt ?? now) - runState.startedAt : 0;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base">AI Run Status</CardTitle>
            <CardDescription>{runState.message}</CardDescription>
          </div>
          <Badge variant={runState.status === "failed" ? "destructive" : isRunning ? "outline" : "secondary"}>
            {productIntakeRunLabel(runState.status)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {isRunning && (
          <div className="flex items-center gap-2 rounded border bg-muted/30 p-3">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Live AI is analyzing this product... {formatSeconds(elapsedMs)} elapsed.</span>
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-6">
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Started</div>
            <div className="mt-1 font-medium">{runState.startedAt ? formatDateTime(new Date(runState.startedAt).toISOString()) : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Completed</div>
            <div className="mt-1 font-medium">{runState.completedAt ? formatDateTime(new Date(runState.completedAt).toISOString()) : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Elapsed</div>
            <div className="mt-1 font-medium">{runState.startedAt ? formatSeconds(elapsedMs) : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Provider / Model</div>
            <div className="mt-1 font-medium">{runState.provider && runState.model ? `${runState.provider} / ${runState.model}` : "Not returned"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Timeout</div>
            <div className="mt-1 font-medium">{runState.timeoutMs ? formatSeconds(runState.timeoutMs) : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Source Result</div>
            <div className="mt-1 font-medium">{runState.sourceResult ? runState.sourceResult.replace(/_/g, " ") : "-"}</div>
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={playSound}
            onChange={(event) => onPlaySoundChange(event.target.checked)}
          />
          Play sound when analysis finishes
        </label>
      </CardContent>
    </Card>
  );
}

export function ProductIntakeAiStatusPanel({
  readiness,
  isLoading = false,
}: {
  readiness: ProductIntakeAiReadiness | null | undefined;
  isLoading?: boolean;
}) {
  const ready = readiness?.reason === "live_ai_ready";
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base">Product Intake AI Status</CardTitle>
            <CardDescription>{productIntakeAiStatusMessage(readiness)}</CardDescription>
          </div>
          <Badge variant={ready ? "default" : "outline"}>
            {isLoading ? "Checking..." : productIntakeAiStatusLabel(readiness)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-6">
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Org</div>
            <div className="mt-1 font-mono text-xs">{readiness?.organizationId ?? "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Mode</div>
            <div className="mt-1 font-medium">{readiness?.mode?.replace(/_/g, " ") ?? "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Reason</div>
            <div className="mt-1 font-medium">{readiness?.reason?.replace(/_/g, " ") ?? "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Feature Review</div>
            <div className="mt-1 font-medium">{readiness ? (readiness.featureReviewEnabled ? "Enabled" : "Disabled") : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Provider / Model</div>
            <div className="mt-1 font-medium">{readiness?.provider || readiness?.model ? `${readiness.provider ?? "Unknown"} / ${readiness.model ?? "Unknown"}` : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Can Attempt Live AI</div>
            <div className="mt-1 font-medium">{readiness ? (readiness.canAttemptLiveAi ? "Yes" : "No") : "-"}</div>
          </div>
          <div>
            <div className="text-xs font-medium uppercase text-muted-foreground">Database</div>
            <div className="mt-1 font-mono text-xs">{readiness?.databaseIdentifier ?? "-"}</div>
          </div>
        </div>
        {readiness && (
          <div className="flex flex-wrap gap-2">
            <Badge variant={readiness.managedEnv.endpointPresent ? "secondary" : "outline"}>Managed endpoint {readiness.managedEnv.endpointPresent ? "present" : "missing"}</Badge>
            <Badge variant={readiness.managedEnv.apiKeyPresent ? "secondary" : "outline"}>Managed key {readiness.managedEnv.apiKeyPresent ? "present" : "missing"}</Badge>
            <Badge variant={readiness.managedEnv.modelPresent ? "secondary" : "outline"}>Managed model {readiness.managedEnv.modelPresent ? "present" : "missing"}</Badge>
            <Badge variant={readiness.encryptionKeyPresent ? "secondary" : "outline"}>Encryption key {readiness.encryptionKeyPresent ? "present" : "missing"}</Badge>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function ProductIntakeQualityMetrics({ sessions }: { sessions: ProductIntakeSession[] }) {
  const total = sessions.length;
  const liveAi = sessions.filter((session) => briefSourceValue(session) === "live_ai").length;
  const liveAiRepaired = sessions.filter((session) => briefSourceValue(session) === "live_ai_repaired").length;
  const analyzerFallback = sessions.filter((session) => briefSourceValue(session) === "analyzer_fallback").length;
  const averageConfidence = total > 0
    ? Math.round(sessions.reduce((sum, session) => sum + currentSessionConfidence(session), 0) / total)
    : 0;
  const readyForDraft = sessions.filter((session) => estimateSessionReviewState(session) === "ready_for_draft").length;
  const needsReview = sessions.filter((session) => estimateSessionReviewState(session) === "needs_review").length;
  const notReady = sessions.filter((session) => estimateSessionReviewState(session) === "not_ready").length;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Product Intake Quality Metrics</CardTitle>
        <CardDescription>Recent session mix for deciding when Phase 3 draft generation is safe.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-3 md:grid-cols-4 lg:grid-cols-8">
          {[
            ["Total Sessions", total],
            ["Live AI", liveAi],
            ["Live AI Repaired", liveAiRepaired],
            ["Analyzer Fallback", analyzerFallback],
            ["Avg Confidence", `${averageConfidence}%`],
            ["Ready For Draft", readyForDraft],
            ["Needs Review", needsReview],
            ["Not Ready", notReady],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded border bg-muted/20 p-3">
              <div className="text-xs font-medium uppercase text-muted-foreground">{label}</div>
              <div className="mt-2 text-xl font-semibold">{value}</div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function ProductIntakeSessionsList({
  sessions,
  onOpen,
  onDelete,
  onBulkDelete,
  isLoading = false,
  isDeleting = false,
}: {
  sessions: ProductIntakeSession[];
  onOpen: (sessionId: string) => void;
  onDelete?: (session: ProductIntakeSession) => void;
  onBulkDelete?: (mode: "selected" | "abandoned" | "analyzer_fallback", sessionIds?: string[]) => void;
  isLoading?: boolean;
  isDeleting?: boolean;
}) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [sourceTypeFilter, setSourceTypeFilter] = useState("all");
  const [briefSourceFilter, setBriefSourceFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [minConfidence, setMinConfidence] = useState("");
  const [maxConfidence, setMaxConfidence] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: "single"; session: ProductIntakeSession }
    | { kind: "bulk"; mode: "selected" | "abandoned" | "analyzer_fallback"; sessionIds?: string[]; label: string; count: number }
    | null
  >(null);
  const selectedSet = new Set(selectedIds);
  const sourceTypeOptions = useMemo(
    () => Array.from(new Set(sessions.map((session) => session.sourceType))).sort(),
    [sessions],
  );
  const filteredSessions = sessions.filter((session) => {
    const confidence = currentSessionConfidence(session);
    const matchesStatus = statusFilter === "all" || session.status === statusFilter;
    const matchesSourceType = sourceTypeFilter === "all" || session.sourceType === sourceTypeFilter;
    const matchesBriefSource = briefSourceFilter === "all" || briefSourceValue(session) === briefSourceFilter;
    const normalizedSearch = search.trim().toLowerCase();
    const matchesSearch = normalizedSearch.length === 0
      || productNameForSession(session).toLowerCase().includes(normalizedSearch)
      || session.id.toLowerCase().includes(normalizedSearch);
    const matchesMin = minConfidence.trim() === "" || confidence >= Number(minConfidence);
    const matchesMax = maxConfidence.trim() === "" || confidence <= Number(maxConfidence);
    return matchesStatus && matchesSourceType && matchesBriefSource && matchesSearch && matchesMin && matchesMax;
  });
  const allFilteredSelected = filteredSessions.length > 0 && filteredSessions.every((session) => selectedSet.has(session.id));
  function toggleSelected(sessionId: string) {
    setSelectedIds((current) => current.includes(sessionId)
      ? current.filter((id) => id !== sessionId)
      : [...current, sessionId]);
  }

  function toggleAllFiltered() {
    setSelectedIds((current) => {
      const currentSet = new Set(current);
      if (allFilteredSelected) {
        for (const session of filteredSessions) currentSet.delete(session.id);
      } else {
        for (const session of filteredSessions) currentSet.add(session.id);
      }
      return Array.from(currentSet);
    });
  }

  function confirmDelete() {
    if (!pendingDelete) return;
    if (pendingDelete.kind === "single") {
      onDelete?.(pendingDelete.session);
      setSelectedIds((current) => current.filter((id) => id !== pendingDelete.session.id));
    } else {
      onBulkDelete?.(pendingDelete.mode, pendingDelete.sessionIds);
      if (pendingDelete.sessionIds) {
        setSelectedIds((current) => current.filter((id) => !pendingDelete.sessionIds?.includes(id)));
      }
    }
    setPendingDelete(null);
  }

  const confirmName = pendingDelete?.kind === "single" ? productNameForSession(pendingDelete.session) : pendingDelete?.label;
  const confirmDate = pendingDelete?.kind === "single" ? formatDateTime(pendingDelete.session.createdAt) : null;

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base">Recent Intake Sessions</CardTitle>
              <CardDescription>Review saved Product Intake Brief sessions for this organization.</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={selectedIds.length === 0 || isDeleting}
                onClick={() => setPendingDelete({ kind: "bulk", mode: "selected", sessionIds: selectedIds, label: `${selectedIds.length} selected session(s)`, count: selectedIds.length })}
              >
                Delete Selected
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isDeleting || !sessions.some((session) => session.status === "abandoned")}
                onClick={() => setPendingDelete({ kind: "bulk", mode: "abandoned", label: "all abandoned intake sessions", count: sessions.filter((session) => session.status === "abandoned").length })}
              >
                Delete Abandoned
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isDeleting || !sessions.some((session) => briefSourceValue(session) === "analyzer_fallback")}
                onClick={() => setPendingDelete({ kind: "bulk", mode: "analyzer_fallback", label: "all analyzer fallback sessions", count: sessions.filter((session) => briefSourceValue(session) === "analyzer_fallback").length })}
              >
                Delete Analyzer Fallback
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 overflow-auto">
          <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
            <input
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search product"
              aria-label="Search intake sessions"
            />
            <select className="h-9 rounded-md border bg-background px-3 text-sm" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter intake sessions by status">
              <option value="all">All statuses</option>
              <option value="analyzed">Analyzed</option>
              <option value="needs_answers">Needs answers</option>
              <option value="ready_for_draft">Ready for draft</option>
              <option value="draft_created">Draft created</option>
              <option value="abandoned">Abandoned</option>
            </select>
            <select className="h-9 rounded-md border bg-background px-3 text-sm" value={sourceTypeFilter} onChange={(event) => setSourceTypeFilter(event.target.value)} aria-label="Filter intake sessions by source type">
              <option value="all">All source types</option>
              {sourceTypeOptions.map((sourceType) => <option key={sourceType} value={sourceType}>{sourceType.replace(/_/g, " ")}</option>)}
            </select>
            <select className="h-9 rounded-md border bg-background px-3 text-sm" value={briefSourceFilter} onChange={(event) => setBriefSourceFilter(event.target.value)} aria-label="Filter intake sessions by brief source">
              <option value="all">All brief sources</option>
              <option value="live_ai">Live AI</option>
              <option value="live_ai_repaired">Live AI repaired</option>
              <option value="analyzer_fallback">Analyzer fallback</option>
            </select>
            <input
              className="h-9 rounded-md border bg-background px-3 text-sm"
              type="number"
              min="0"
              max="100"
              value={minConfidence}
              onChange={(event) => setMinConfidence(event.target.value)}
              placeholder="Min confidence"
              aria-label="Minimum confidence"
            />
            <input
              className="h-9 rounded-md border bg-background px-3 text-sm"
              type="number"
              min="0"
              max="100"
              value={maxConfidence}
              onChange={(event) => setMaxConfidence(event.target.value)}
              placeholder="Max confidence"
              aria-label="Maximum confidence"
            />
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <input type="checkbox" checked={allFilteredSelected} onChange={toggleAllFiltered} aria-label="Select filtered intake sessions" />
                </TableHead>
                <TableHead>Product</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Brief Source</TableHead>
                <TableHead>Confidence</TableHead>
                <TableHead>Missing</TableHead>
                <TableHead>Required Open</TableHead>
                <TableHead>Answered</TableHead>
                <TableHead>Created</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? <EmptyRow colSpan={11} text="Loading intake sessions..." /> : filteredSessions.length === 0 ? <EmptyRow colSpan={11} text="No intake sessions match the current filters." /> : filteredSessions.map((session) => (
                <TableRow data-bulk-selected={selectedSet.has(session.id)} key={session.id}>
                  <TableCell>
                    <input type="checkbox" checked={selectedSet.has(session.id)} onChange={() => toggleSelected(session.id)} aria-label={`Select ${productNameForSession(session)}`} />
                  </TableCell>
                  <TableCell className="font-medium">
                    <button type="button" className="text-left underline-offset-4 hover:underline" onClick={() => onOpen(session.id)}>
                      {productNameForSession(session)}
                    </button>
                  </TableCell>
                  <TableCell><Badge variant={statusVariant(session.status)}>{session.status.replace(/_/g, " ")}</Badge></TableCell>
                  <TableCell>{session.sourceType.replace(/_/g, " ")}</TableCell>
                  <TableCell>{briefSourceLabel(session)}</TableCell>
                  <TableCell><ConfidenceBadge value={currentSessionConfidence(session)} /></TableCell>
                  <TableCell>{missingDecisionCount(session)}</TableCell>
                  <TableCell>{requiredOpenCount(session)}</TableCell>
                  <TableCell>{answeredQuestionCount(session)}</TableCell>
                  <TableCell>{formatDateTime(session.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => onOpen(session.id)}>Open</Button>
                      <Button type="button" variant="outline" size="sm" className="gap-1 text-destructive" disabled={isDeleting} onClick={() => setPendingDelete({ kind: "single", session })}>
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <AlertDialog open={pendingDelete != null} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this intake session?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete?.kind === "bulk"
                ? `This will permanently delete ${pendingDelete.count} intake session(s): ${confirmName}.`
                : `This will permanently delete ${confirmName}${confirmDate ? ` created ${confirmDate}` : ""}.`}
              {" "}Products, PBV2 trees, templates, materials, and catalog migration data will not be deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} disabled={isDeleting}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function ProductIntakeAiDiagnosticsPanel({
  diagnostics,
  isLoading = false,
}: {
  diagnostics: ProductIntakeAiDiagnostic[];
  isLoading?: boolean;
}) {
  return (
    <Card className="border-amber-500/20">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle className="text-base">AI Intake Diagnostics</CardTitle>
            <CardDescription>Admin-only schema validation failures from Product Intake AI.</CardDescription>
          </div>
          <Badge variant="outline">Admin only</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading ? (
          <div className="text-sm text-muted-foreground">Loading AI diagnostics...</div>
        ) : diagnostics.length === 0 ? (
          <div className="text-sm text-muted-foreground">No Product Intake AI schema validation failures recorded.</div>
        ) : diagnostics.map((diagnostic) => (
          <div key={diagnostic.id} className="rounded border p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="font-medium">{diagnostic.provider ?? "Unknown provider"} / {diagnostic.model ?? "Unknown model"}</div>
              <div className="text-xs text-muted-foreground">{formatDateTime(diagnostic.createdAt)}</div>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <Badge variant="outline">{diagnostic.sourceType.replace(/_/g, " ")}</Badge>
              {diagnostic.sessionId && <Badge variant="outline">Session {diagnostic.sessionId.slice(0, 8)}</Badge>}
              {diagnostic.promptVersion && <Badge variant="secondary">{diagnostic.promptVersion}</Badge>}
            </div>
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Failed Schema Paths</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {diagnostic.failedSchemaPaths.length === 0 ? (
                    <span className="text-xs text-muted-foreground">No paths captured.</span>
                  ) : diagnostic.failedSchemaPaths.map((path) => (
                    <Badge key={path} variant="outline" className="font-mono">{path}</Badge>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Validation Errors</div>
                <div className="mt-2 max-h-32 overflow-auto rounded bg-muted/30 p-2 text-xs">
                  {diagnostic.validationErrors.map((error, index) => (
                    <div key={`${error.path}-${index}`}>
                      <span className="font-mono">{error.path || "$"}</span>: {error.message}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            {diagnostic.repairActions.length > 0 && (
              <div className="mt-3">
                <div className="text-xs font-medium uppercase text-muted-foreground">Repair Actions</div>
                <div className="mt-2 rounded bg-muted/30 p-2 text-xs">
                  {diagnostic.repairActions.map((action, index) => (
                    <div key={`${action.path}-${index}`}>{repairActionText(action)}</div>
                  ))}
                </div>
              </div>
            )}
            <div className="mt-3">
              <div className="text-xs font-medium uppercase text-muted-foreground">Raw AI Response</div>
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-3 text-xs">{diagnostic.rawAiResponse}</pre>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function EvidenceList({ evidence }: { evidence: ProductIntakeBrief["sourceEvidence"] }) {
  if (evidence.length === 0) return <div className="text-sm text-muted-foreground">No source-path evidence.</div>;
  return (
    <div className="space-y-2">
      {evidence.slice(0, 6).map((item, index) => (
        <div key={`${item.sourcePath}-${index}`} className="rounded border bg-muted/30 p-2 text-xs">
          <div className="font-medium">{item.label}</div>
          <div className="font-mono text-muted-foreground">{item.sourcePath}</div>
          {item.value && <div className="mt-1">{item.value}</div>}
          <div className="mt-1 text-muted-foreground">{item.reason}</div>
        </div>
      ))}
    </div>
  );
}

function repairActionText(action: ProductIntakeAiDiagnostic["repairActions"][number]) {
  return `${action.path}: ${action.reason}${action.confidenceImpact ? ` (${action.confidenceImpact})` : ""}`;
}

function hasProductIntakeDraftAnswer(question: ProductIntakeQuestion, value: unknown): boolean {
  if (value == null) return false;
  if (question.questionType === "boolean") return typeof value === "boolean";
  if (question.questionType === "number") return typeof value === "number" && Number.isFinite(value);
  if (question.questionType === "multiselect") return Array.isArray(value) && value.length > 0;
  return typeof value === "string" && value.trim().length > 0;
}

export function buildProductIntakeAnswerPatchPayload(
  questions: ProductIntakeQuestion[],
  answerDrafts: Record<string, unknown>,
  initial?: Record<string, unknown>,
) {
  return questions.flatMap((question) => {
    const answer = answerDrafts[question.questionKey];
    return hasProductIntakeDraftAnswer(question, answer) &&
      (!initial || JSON.stringify(answer) !== JSON.stringify(initial[question.questionKey]))
      ? [{ questionId: question.id, questionKey: question.questionKey, answer }]
      : [];
  });
}

export type ProductIntakeSamplePricingRow = {
  optionLabel: string;
  choiceLabel: string;
  calculation: string;
  complete: boolean;
};

export function buildProductIntakeSamplePricingRows(brief: ProductIntakeBrief): ProductIntakeSamplePricingRow[] {
  const sampleAreaSqft = 6; // 24 x 36 inches
  const sampleQuantity = 1;
  const sampleGrommets = 4;

  return [...brief.requiredOptions, ...brief.optionalOptions].flatMap((option) => {
    const choices = option.choices ?? [];
    return choices
      .filter((choice) => choice.pricing?.mode && choice.pricing.mode !== "none")
      .map((choice) => {
        const mode = choice.pricing?.mode;
        const amount = choice.pricing?.amount;
        if (amount == null || !Number.isFinite(amount)) {
          return {
            optionLabel: option.label,
            choiceLabel: choice.label,
            calculation: "Pricing answer required",
            complete: false,
          };
        }

        const dollars = Number(amount);
        const calculation = mode === "set_per_sqft" || mode === "add_per_sqft"
          ? `$${dollars.toFixed(2)}/sq ft × ${sampleAreaSqft} sq ft = $${(dollars * sampleAreaSqft).toFixed(2)}`
          : mode === "set_per_piece" || mode === "add_per_piece"
            ? `$${dollars.toFixed(2)}/piece × ${sampleQuantity} = $${(dollars * sampleQuantity).toFixed(2)}`
            : mode === "add_per_grommet"
              ? `$${dollars.toFixed(2)}/grommet × ${sampleGrommets} = $${(dollars * sampleGrommets).toFixed(2)}`
              : mode === "add_percent"
                ? `Adds ${dollars.toFixed(2)}% to the current base price`
                : `Adds $${dollars.toFixed(2)} to the line`;
        return { optionLabel: option.label, choiceLabel: choice.label, calculation, complete: true };
      });
  });
}

export function IntakeBriefView({ brief }: { brief: ProductIntakeBrief }) {
  const sourceHint = brief.aiRepair?.accepted
    ? "Live AI repaired"
    : brief.source === "live_ai"
      ? "Live AI"
      : "Analyzer fallback";
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <SummaryCard label="Confidence" value={`${brief.overallConfidence}%`} hint={sourceHint} />
        <SummaryCard label="Required Options" value={brief.requiredOptions.length} />
        <SummaryCard label="Missing Decisions" value={brief.missingDecisions.length} />
        <SummaryCard label="Redundant Fields" value={brief.redundantFields.length} />
      </div>

      {brief.aiRepair?.accepted && (
        <Card className="border-blue-500/20 bg-blue-500/5">
          <CardHeader>
            <CardTitle className="text-base">AI Repair Notes</CardTitle>
            <CardDescription>Live AI response repaired and accepted. {brief.aiRepair.actions.length} field(s) normalized.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {brief.aiRepair.actions.slice(0, 8).map((action, index) => (
              <div key={`${action.path}-${index}`} className="rounded border bg-background/60 p-2">
                <div className="font-mono">{action.path}</div>
                <div className="mt-1 text-muted-foreground">{action.reason}</div>
                {action.confidenceImpact && <div className="mt-1">{action.confidenceImpact}</div>}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {brief.fallbackReason && (
        <Card className="border-amber-500/20 bg-amber-500/5">
          <CardContent className="flex items-start gap-3 p-4 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-600" />
            <div>{brief.fallbackReason}</div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">Product Summary</CardTitle></CardHeader>
          <CardContent className="space-y-4 text-sm">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Name</div>
                <div className="font-medium">{brief.productIdentity.likelyProductName.value ?? "-"}</div>
              </div>
              <ConfidenceBadge value={brief.productIdentity.likelyProductName.confidence} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Category</div>
                <div className="font-medium">{brief.productIdentity.category.value ?? "-"}</div>
              </div>
              <ConfidenceBadge value={brief.productIdentity.category.confidence} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Product Type</div>
                <div className="font-medium">{brief.productIdentity.productType.value ?? "-"}</div>
              </div>
              <ConfidenceBadge value={brief.productIdentity.productType.confidence} />
            </div>
            <EvidenceList evidence={brief.sourceEvidence} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Behavior</CardTitle></CardHeader>
          <CardContent className="space-y-4 text-sm">
            {[
              ["Size", brief.sizeBehavior],
              ["Quantity", brief.quantityBehavior],
              ["Pricing", brief.pricingAnalysis],
            ].map(([label, behavior]) => (
              <div key={String(label)} className="rounded border p-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-medium uppercase text-muted-foreground">{String(label)}</div>
                    <div className="font-medium">{(behavior as any).behavior.replace(/_/g, " ")}</div>
                  </div>
                  <ConfidenceBadge value={(behavior as any).confidence} />
                </div>
                {(behavior as any).notes && <div className="mt-2 text-xs text-muted-foreground">{(behavior as any).notes}</div>}
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">Detected Material</CardTitle></CardHeader>
        <CardContent className="overflow-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Reference</TableHead>
                <TableHead>Match</TableHead>
                <TableHead>SKU</TableHead>
                <TableHead>Confidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {brief.materialAnalysis.likelyMaterialMatches.length === 0 ? <EmptyRow colSpan={4} text="No material match found." /> : brief.materialAnalysis.likelyMaterialMatches.map((material) => (
                <TableRow key={`${material.materialId ?? material.name}-${material.name}`}>
                  <TableCell>{material.name}</TableCell>
                  <TableCell>{material.materialId ?? "Review required"}</TableCell>
                  <TableCell>{material.sku ?? "-"}</TableCell>
                  <TableCell><ConfidenceBadge value={material.confidence} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        {[
          ["Required Options", brief.requiredOptions],
          ["Optional Options", brief.optionalOptions],
        ].map(([title, options]) => (
          <Card key={String(title)}>
            <CardHeader><CardTitle className="text-base">{String(title)}</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {(options as ProductIntakeBrief["requiredOptions"]).length === 0 ? (
                <div className="text-sm text-muted-foreground">No options detected.</div>
              ) : (options as ProductIntakeBrief["requiredOptions"]).map((option) => (
                <div key={`${title}-${option.normalizedGroup}`} className="rounded border p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium">{option.label}</div>
                      <div className="text-xs text-muted-foreground">
                        {option.source === "reusable_template" ? "Reusable template selected" : "Product-specific option"}
                        {` · ${option.selectionMode === "multi" ? "Multi-select" : "Single select"}`}
                        {` · ${option.required ? "Required" : "Optional"}`}
                      </div>
                    </div>
                    <ConfidenceBadge value={option.confidence} />
                  </div>
                  <div className="mt-2 space-y-1 text-xs">
                    {(option.choices?.length ? option.choices : option.sampleValues.map((label) => ({ value: label, label }))).map((choice) => {
                      const pricing = (choice as ProductIntakeOptionChoice).pricing;
                      return (
                        <div key={`${option.normalizedGroup}-${choice.value}`} className="flex items-center justify-between gap-3 rounded bg-muted/40 px-2 py-1">
                          <span>{choice.label}</span>
                          {pricing?.mode && pricing.mode !== "none" ? (
                            <span className="text-muted-foreground">
                              {pricing.mode.replace(/_/g, " ")}{pricing.amount != null ? `: ${pricing.mode === "add_percent" ? `${pricing.amount}%` : `$${Number(pricing.amount).toFixed(2)}`}` : " · price needed"}
                            </span>
                          ) : <span className="text-muted-foreground">No price change</span>}
                        </div>
                      );
                    })}
                    {!(option.choices?.length || option.sampleValues.length) && <div className="text-muted-foreground">Choices required before draft creation.</div>}
                  </div>
                  {option.templateMatches.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <div className="text-xs text-muted-foreground">Optional template suggestions</div>
                      <div className="flex flex-wrap gap-2">
                      {option.templateMatches.map((match) => (
                        <Badge key={match.templateId} variant="outline">
                          {match.name} {Math.round(match.score * 100)}%
                        </Badge>
                      ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </CardContent>
          </Card>
        ))}
      </div>

      <Card data-testid="ai-product-sample-pricing-preview">
        <CardHeader>
          <CardTitle className="text-base">Sample Pricing Preview</CardTitle>
          <CardDescription>
            Illustrative 24 × 36 in, quantity 1 pricing impacts from generated product-specific choices. Final PBV2 pricing is validated again in the draft builder.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {buildProductIntakeSamplePricingRows(brief).length === 0 ? (
            <div className="rounded border border-amber-500/30 bg-amber-500/5 p-3 text-muted-foreground">
              No complete custom-option pricing is available yet. Answer the pricing questions before creating the draft.
            </div>
          ) : buildProductIntakeSamplePricingRows(brief).map((row) => (
            <div key={`${row.optionLabel}-${row.choiceLabel}`} className="flex flex-wrap items-center justify-between gap-3 rounded border p-3">
              <div>
                <div className="font-medium">{row.optionLabel}: {row.choiceLabel}</div>
                <div className="text-xs text-muted-foreground">{row.calculation}</div>
              </div>
              <Badge variant={row.complete ? "outline" : "destructive"}>{row.complete ? "Preview" : "Blocked"}</Badge>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Suggested Template Matches</CardTitle></CardHeader>
        <CardContent className="overflow-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Template</TableHead>
                <TableHead>Category</TableHead>
                <TableHead>Score</TableHead>
                <TableHead>Recommendation</TableHead>
                <TableHead>Signals</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {brief.templateMatches.length === 0 ? <EmptyRow colSpan={5} text="No template matches above review threshold." /> : brief.templateMatches.map((match) => (
                <TableRow key={match.templateId}>
                  <TableCell className="font-medium">{match.name}</TableCell>
                  <TableCell>{match.category}</TableCell>
                  <TableCell>{Math.round(match.score * 100)}%</TableCell>
                  <TableCell><Badge variant={match.recommendation === "suggest_reuse" ? "default" : "outline"}>{match.recommendation.replace(/_/g, " ")}</Badge></TableCell>
                  <TableCell className="max-w-md truncate">{match.matchedSignals.join(", ")}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader><CardTitle className="text-base">Missing Decisions</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {brief.missingDecisions.length === 0 ? <div className="text-sm text-muted-foreground">No missing decisions detected.</div> : brief.missingDecisions.map((decision) => (
              <div key={decision.id} className="rounded border p-3 text-sm">
                <Badge variant={decision.severity === "blocker" ? "destructive" : "outline"}>{decision.severity}</Badge>
                <div className="mt-2 font-medium">{decision.question}</div>
                <div className="mt-1 text-xs text-muted-foreground">{decision.reason}</div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Redundant Fields</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {brief.redundantFields.length === 0 ? <div className="text-sm text-muted-foreground">No likely redundant fields detected.</div> : brief.redundantFields.slice(0, 12).map((field) => (
              <div key={`${field.sourcePath}-${field.fieldLabel}`} className="rounded border p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <div className="font-medium">{field.fieldLabel}</div>
                  <ConfidenceBadge value={field.confidence} />
                </div>
                <Badge className="mt-2" variant="outline">{field.category.replace(/_/g, " ")}</Badge>
                <div className="mt-2 font-mono text-xs text-muted-foreground">{field.sourcePath}</div>
                <div className="mt-1 text-xs text-muted-foreground">{field.reason}</div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Warnings</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {brief.draftWarnings.length === 0 ? <div className="text-sm text-muted-foreground">No warnings detected.</div> : brief.draftWarnings.slice(0, 12).map((warning) => (
              <div key={`${warning.code}-${warning.message}`} className="rounded border p-3 text-sm">
                <Badge variant={warning.severity === "warning" ? "destructive" : "outline"}>{warning.code}</Badge>
                <div className="mt-2 text-xs text-muted-foreground">{warning.message}</div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default function CatalogMigrationLab() {
  const { toast } = useToast();
  const { user, isLoading } = useAuth();
  const [searchParams] = useSearchParams();
  const aiProductBuilderMode = searchParams.get("mode") === "ai-product-builder";
  const [uploadedJsonText, setUploadedJsonText] = useState("");
  const [pastedJsonText, setPastedJsonText] = useState("");
  const [sampleJsonText, setSampleJsonText] = useState("");
  const [activeSource, setActiveSource] = useState<AnalyzerSourceKind | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<CatalogMigrationLabAnalyzerResult | null>(null);
  const [productDescription, setProductDescription] = useState("");
  const [intakeBrief, setIntakeBrief] = useState<ProductIntakeBrief | null>(null);
  const [intakeSessionDetail, setIntakeSessionDetail] = useState<ProductIntakeSessionDetail | null>(null);
  const [createdDraftQuality, setCreatedDraftQuality] = useState<ProductIntakeDraftQuality | null>(null);
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, unknown>>({});
  const [intakeName, setIntakeName] = useState("");
  const [intakeCategory, setIntakeCategory] = useState("");
  const [intakeFormula, setIntakeFormula] = useState({
    id: "", variables: "{}", perSqftCents: "", perPieceCents: "", minimumChargeCents: "",
  });
  const [intakeRunState, setIntakeRunState] = useState<ProductIntakeRunState>(() => initialProductIntakeRunState());
  const [intakeRunNow, setIntakeRunNow] = useState(() => Date.now());
  const intakeAbortControllerRef = useRef<AbortController | null>(null);
  const intakeRunStartedAtRef = useRef<number | null>(null);
  const [playIntakeSound, setPlayIntakeSound] = useState(() => {
    try {
      return window.localStorage.getItem("productIntake.playCompletionSound") === "true";
    } catch {
      return false;
    }
  });
  const [warningSeverityFilter, setWarningSeverityFilter] = useState<"all" | "blocker" | "warning" | "info">("all");
  const [warningProductFilter, setWarningProductFilter] = useState("all");
  const [warningCodeFilter, setWarningCodeFilter] = useState("all");
  const [migrationSort, setMigrationSort] = useState<"confidence" | "category" | "template" | "routing" | "complexity">("confidence");
  const [analysisTab, setAnalysisTab] = useState("overview");
  const canAccessPlatformTools = canUsePlatformTools(user);
  const canAccessProductBuilder = canUseProductPlanning(user);

  const analyzerSource = useMemo(
    () => resolveCatalogMigrationAnalyzerSource({ activeSource, uploadedJsonText, pastedJsonText, sampleJsonText }),
    [activeSource, pastedJsonText, sampleJsonText, uploadedJsonText],
  );
  const availableSourceCount = [uploadedJsonText, pastedJsonText, sampleJsonText].filter((text) => text.trim().length > 0).length;
  const sourceBytes = useMemo(() => new Blob([analyzerSource.text]).size, [analyzerSource.text]);
  const oversized = sourceBytes > CATALOG_MIGRATION_LAB_MAX_UPLOAD_BYTES;
  const parsedFieldCount = useMemo(
    () => analysis?.products.reduce((count, product) => count + product.sourceFields.length, 0) ?? 0,
    [analysis],
  );
  const filteredWarnings = useMemo(() => {
    if (!analysis) return [];
    return analysis.warnings.filter((warning) => {
      if (warningSeverityFilter !== "all" && warning.severity !== warningSeverityFilter) return false;
      if (warningProductFilter !== "all" && (warning.productName ?? "-") !== warningProductFilter) return false;
      if (warningCodeFilter !== "all" && warning.code !== warningCodeFilter) return false;
      return true;
    });
  }, [analysis, warningCodeFilter, warningProductFilter, warningSeverityFilter]);
  const warningProducts = useMemo(
    () => Array.from(new Set((analysis?.warnings ?? []).map((warning) => warning.productName ?? "-"))).sort((a, b) => a.localeCompare(b)),
    [analysis],
  );
  const warningCodes = useMemo(
    () => Array.from(new Set((analysis?.warnings ?? []).map((warning) => warning.code))).sort((a, b) => a.localeCompare(b)),
    [analysis],
  );
  const sortedMigrationReadiness = useMemo(() => {
    const rows = [...(analysis?.migrationReadiness ?? [])];
    return rows.sort((a, b) => {
      if (migrationSort === "confidence") return b.migrationConfidence - a.migrationConfidence || a.sourceProductName.localeCompare(b.sourceProductName);
      if (migrationSort === "complexity") return b.complexityScore - a.complexityScore || a.sourceProductName.localeCompare(b.sourceProductName);
      if (migrationSort === "category") return String(a.suggestedCategory ?? "").localeCompare(String(b.suggestedCategory ?? "")) || a.sourceProductName.localeCompare(b.sourceProductName);
      if (migrationSort === "template") return String(a.suggestedProductTemplate ?? "").localeCompare(String(b.suggestedProductTemplate ?? "")) || a.sourceProductName.localeCompare(b.sourceProductName);
      return String(a.suggestedRoutingTemplate ?? "").localeCompare(String(b.suggestedRoutingTemplate ?? "")) || a.sourceProductName.localeCompare(b.sourceProductName);
    });
  }, [analysis, migrationSort]);
  const readinessCounts = useMemo(() => {
    const counts = { Ready: 0, "Needs Review": 0, Complex: 0, "Manual Build Recommended": 0 };
    for (const row of analysis?.migrationReadiness ?? []) counts[row.readyForImport] += 1;
    return counts;
  }, [analysis]);
  const sessionsQuery = useQuery({
    queryKey: ["/api/admin/product-intake-wizard/sessions"],
    enabled: canAccessProductBuilder && !isLoading,
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/product-intake-wizard/sessions");
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to load intake sessions");
      return json.data.sessions as ProductIntakeSession[];
    },
  });
  const aiReadinessQuery = useQuery({
    queryKey: ["/api/admin/product-intake-wizard/ai-readiness"],
    enabled: canAccessProductBuilder && !isLoading,
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/product-intake-wizard/ai-readiness");
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to load Product Intake AI readiness");
      return json.data as ProductIntakeAiReadiness;
    },
  });
  const diagnosticsQuery = useQuery({
    queryKey: ["/api/admin/product-intake-wizard/ai-diagnostics", intakeSessionDetail?.session.id ?? null],
    enabled: canAccessPlatformTools && !isLoading,
    queryFn: async () => {
      const query = intakeSessionDetail?.session.id ? `?sessionId=${encodeURIComponent(intakeSessionDetail.session.id)}` : "";
      const response = await apiRequest("GET", `/api/admin/product-intake-wizard/ai-diagnostics${query}`);
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to load intake diagnostics");
      return json.data.diagnostics as ProductIntakeAiDiagnostic[];
    },
  });
  const formulaTemplatesQuery = useQuery({
    queryKey: ["/api/formula-templates"],
    enabled: Boolean(intakeSessionDetail && !["abandoned", "draft_created"].includes(intakeSessionDetail.session.status)),
    retry: false,
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/formula-templates");
      return await response.json() as Array<{ id: string; name: string; description: string | null; formula: string }>;
    },
  });

  const savedPricing = intakeSessionDetail?.brief.corrections;
  const savedTemplate = savedPricing?.formulaTemplate;
  const formulaChanged = intakeFormula.id !== (savedTemplate?.id ?? "") || Boolean(intakeFormula.id && (
    intakeFormula.variables !== JSON.stringify(savedTemplate?.variables ?? {}, null, 2) ||
    intakeFormula.perSqftCents !== String(savedPricing?.perSqftCents ?? "") ||
    intakeFormula.perPieceCents !== String(savedPricing?.perPieceCents ?? "") ||
    intakeFormula.minimumChargeCents !== String(savedPricing?.minimumChargeCents ?? "")
  ));
  const availableTemplates = formulaTemplatesQuery.data ?? [];
  const activeIntakeTemplate = availableTemplates.find(template => template.id === intakeFormula.id);
  const intakeTemplateFields = intakeSessionDetail && !["abandoned", "draft_created"].includes(intakeSessionDetail.session.status)
    && (availableTemplates.length > 0 || savedTemplate) ? (
      <Card>
        <CardHeader><CardTitle className="text-base">Pricing formula template</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <label className="block space-y-1">
            <span>Formula template</span>
            <select className="w-full rounded border bg-background p-2" value={intakeFormula.id}
              onChange={event => setIntakeFormula(current => ({ ...current, id: event.target.value }))}>
              <option value="">Use intake pricing</option>
              {savedTemplate && !availableTemplates.some(template => template.id === savedTemplate.id) && (
                <option value={savedTemplate.id}>Saved template unavailable</option>
              )}
              {availableTemplates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}
            </select>
          </label>
          {intakeFormula.id && <>
            {activeIntakeTemplate && <>
              <p className="text-sm text-muted-foreground">{activeIntakeTemplate.description}</p>
              <code className="block break-all text-sm">{activeIntakeTemplate.formula}</code>
            </>}
            <label className="block space-y-1">
              <span>Product formula variables (JSON)</span>
              <Textarea value={intakeFormula.variables}
                onChange={event => setIntakeFormula(current => ({ ...current, variables: event.target.value }))} />
            </label>
            <div className="grid gap-3 sm:grid-cols-3">
              {(["perSqftCents", "perPieceCents", "minimumChargeCents"] as const).map((key, index) => (
                <label key={key} className="block space-y-1">
                  <span>{["Rate per square foot (¢)", "Rate per piece (¢)", "Minimum charge (¢)"][index]}</span>
                  <Input type="number" min={0} step={1} value={intakeFormula[key]}
                    onChange={event => setIntakeFormula(current => ({ ...current, [key]: event.target.value }))} />
                </label>
              ))}
            </div>
          </>}
          {formulaChanged && <p role="status" className="text-sm">Save answers to apply these pricing changes before creating the draft.</p>}
        </CardContent>
      </Card>
    ) : null;

  useEffect(() => {
    setAnswerDrafts(answerDraftsFromDetail(intakeSessionDetail));
    setIntakeName(intakeSessionDetail?.brief.productIdentity.likelyProductName.value ?? "");
    setIntakeCategory(intakeSessionDetail?.brief.productIdentity.category.value ?? "");
    const corrections = intakeSessionDetail?.brief.corrections;
    setIntakeFormula({
      id: corrections?.formulaTemplate?.id ?? "",
      variables: JSON.stringify(corrections?.formulaTemplate?.variables ?? {}, null, 2),
      perSqftCents: String(corrections?.perSqftCents ?? ""),
      perPieceCents: String(corrections?.perPieceCents ?? ""),
      minimumChargeCents: String(corrections?.minimumChargeCents ?? ""),
    });
  }, [intakeSessionDetail]);

  useEffect(() => {
    try {
      window.localStorage.setItem("productIntake.playCompletionSound", String(playIntakeSound));
    } catch {
      // localStorage can be unavailable in private or locked-down browser contexts.
    }
  }, [playIntakeSound]);

  useEffect(() => {
    if (intakeRunState.status !== "running_live_ai" && intakeRunState.status !== "running_analyzer_fallback") return undefined;
    setIntakeRunNow(Date.now());
    const interval = window.setInterval(() => setIntakeRunNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [intakeRunState.status]);

  const analyzeMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/admin/catalog-migration-lab/analyze", {
        adapter: "infoflo-json",
        fileName: analyzerSource.kind === "upload" ? fileName ?? undefined : analyzerSource.kind === "sample" ? "sample-infoflo.json" : undefined,
        jsonText: analyzerSource.text,
      });
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Analysis failed");
      return json.data as CatalogMigrationLabAnalyzerResult;
    },
    onSuccess: (result) => {
      setAnalysis(result);
      setWarningSeverityFilter("all");
      setWarningProductFilter("all");
      setWarningCodeFilter("all");
      setMigrationSort("confidence");
      setAnalysisTab("overview");
      toast({
        title: "Analysis complete",
        description: `${result.counts.totalProducts} product(s) discovered. No catalog changes were made.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Analysis failed",
        description: error?.message ?? "Catalog source could not be analyzed.",
        variant: "destructive",
      });
    },
  });

  const intakeMutation = useMutation({
    mutationFn: async () => {
      const controller = intakeAbortControllerRef.current ?? new AbortController();
      intakeAbortControllerRef.current = controller;
      const hasJsonSource = analyzerSource.text.trim().length > 0;
      const response = await apiRequest("POST", "/api/admin/product-intake-wizard/analyze", hasJsonSource ? {
        sourceType: analyzerSource.kind === "upload" ? "uploaded_json" : "pasted_json",
        fileName: analyzerSource.kind === "upload" ? fileName ?? undefined : analyzerSource.kind === "sample" ? "sample-infoflo.json" : undefined,
        jsonText: analyzerSource.text,
        description: productDescription.trim() || undefined,
      } : {
        sourceType: "text_description",
        description: productDescription,
      }, { signal: controller.signal });
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Product Intake Brief failed");
      return json.data as {
        analyzer: CatalogMigrationLabAnalyzerResult | null;
        brief: ProductIntakeBrief;
        session?: ProductIntakeSession;
        questions?: ProductIntakeQuestion[];
        answers?: ProductIntakeAnswer[];
        readiness?: ProductIntakeReadiness;
        aiRun?: ProductIntakeAiRun;
      };
    },
    onSuccess: (result) => {
      const completedAt = Date.now();
      const startedAt = intakeRunStartedAtRef.current ?? completedAt;
      const status = productIntakeResultStatus(result.brief, result.aiRun);
      const elapsedMs = result.aiRun?.elapsedMs ?? completedAt - startedAt;
      const displayStartedAt = result.aiRun?.elapsedMs != null ? completedAt - result.aiRun.elapsedMs : startedAt;
      setIntakeRunState({
        status,
        startedAt: displayStartedAt,
        completedAt,
        timeoutMs: result.aiRun?.timeoutMs ?? PRODUCT_INTAKE_UI_TIMEOUT_MS,
        sourceResult: result.aiRun?.sourceResult ?? sourceResultForBrief(result.brief),
        provider: result.aiRun?.provider ?? null,
        model: result.aiRun?.model ?? null,
        message: result.aiRun?.reason && result.aiRun.sourceResult.endsWith("_fallback")
          ? (result.brief.fallbackReason ?? `Live AI unavailable: ${result.aiRun.reason}. Analyzer fallback returned.`)
          : runCompletionMessage(status, elapsedMs, result.brief.fallbackReason),
      });
      if (playIntakeSound) playProductIntakeCompletionSound();
      intakeAbortControllerRef.current = null;
      intakeRunStartedAtRef.current = null;
      setIntakeBrief(result.brief);
      if (result.session && result.questions && result.answers && result.readiness) {
        setIntakeSessionDetail({
          session: result.session,
          brief: result.brief,
          questions: result.questions,
          answers: result.answers,
          readiness: result.readiness,
        });
        setCreatedDraftQuality(null);
        setAnalysisTab("intake-brief");
        void sessionsQuery.refetch();
      }
      if (result.analyzer) {
        setAnalysis(result.analyzer);
        setWarningSeverityFilter("all");
        setWarningProductFilter("all");
        setWarningCodeFilter("all");
        setMigrationSort("confidence");
      }
      toast({
        title: "Product Intake Brief ready",
        description: "No products, PBV2 trees, or catalog records were created.",
      });
    },
    onError: (error: any) => {
      const completedAt = Date.now();
      const startedAt = intakeRunStartedAtRef.current ?? completedAt;
      const aborted = error?.name === "AbortError" || /abort/i.test(String(error?.message ?? ""));
      setIntakeRunState({
        status: aborted ? "canceled" : "failed",
        startedAt,
        completedAt,
        timeoutMs: PRODUCT_INTAKE_UI_TIMEOUT_MS,
        sourceResult: null,
        provider: null,
        model: null,
        message: aborted ? "Canceled by user" : `Failed after ${formatSeconds(completedAt - startedAt)}.`,
      });
      intakeAbortControllerRef.current = null;
      intakeRunStartedAtRef.current = null;
      if (!aborted && playIntakeSound) playProductIntakeCompletionSound();
      if (aborted) {
        toast({
          title: "Product Intake canceled",
          description: "No partial session data was displayed. A completed backend session may appear after refresh.",
        });
        return;
      }
      toast({
        title: "Product Intake Brief failed",
        description: error?.message ?? "The intake brief could not be generated.",
        variant: "destructive",
      });
    },
  });

  const openSessionMutation = useMutation({
    mutationFn: async (sessionId: string) => {
      const response = await apiRequest("GET", `/api/admin/product-intake-wizard/sessions/${sessionId}`);
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to open intake session");
      return json.data as ProductIntakeSessionDetail;
    },
    onSuccess: (detail) => {
      setIntakeSessionDetail(detail);
      setIntakeBrief(detail.brief);
      setCreatedDraftQuality(null);
      setAnalysisTab("intake-brief");
      toast({
        title: "Product Intake session opened",
        description: `${detail.questions.length} follow-up question(s) loaded.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Session open failed",
        description: error?.message ?? "The intake session could not be opened.",
        variant: "destructive",
      });
    },
  });

  const saveAnswersMutation = useMutation({
    mutationFn: async () => {
      if (!intakeSessionDetail) throw new Error("No intake session is selected.");
      const identity = intakeSessionDetail.brief.productIdentity;
      let variables: unknown;
      if (formulaChanged && intakeFormula.id) {
        try { variables = JSON.parse(intakeFormula.variables); }
        catch { throw new Error("Formula variables must be a JSON object of numbers or booleans."); }
      }
      const rate = (key: "perSqftCents" | "perPieceCents" | "minimumChargeCents") => {
        const value = intakeFormula[key].trim();
        if (value === String(savedPricing?.[key] ?? "")) return {};
        return { [key]: value === "" ? null : Number(value) };
      };
      const corrections = {
        ...(intakeName.trim() && intakeName.trim() !== identity.likelyProductName.value ? { name: intakeName.trim() } : {}),
        ...(intakeCategory.trim() && intakeCategory.trim() !== identity.category.value ? { category: intakeCategory.trim() } : {}),
        ...(formulaChanged && (intakeFormula.id ? {
          formulaTemplate: { id: intakeFormula.id, variables },
          ...rate("perSqftCents"), ...rate("perPieceCents"), ...rate("minimumChargeCents"),
        } : { formulaTemplate: null })),
      };
      const response = await apiRequest("PATCH", `/api/admin/product-intake-wizard/sessions/${intakeSessionDetail.session.id}/answers`, {
        answers: buildProductIntakeAnswerPatchPayload(
          editableIntakeQuestions(intakeSessionDetail), answerDrafts, answerDraftsFromDetail(intakeSessionDetail),
        ),
        ...(Object.keys(corrections).length ? { corrections } : {}),
      });
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to save answers");
      return json.data as ProductIntakeSessionDetail;
    },
    onSuccess: (detail) => {
      setIntakeSessionDetail(detail);
      setIntakeBrief(detail.brief);
      setCreatedDraftQuality(null);
      void sessionsQuery.refetch();
      toast({
        title: "Answers saved",
        description: detail.readiness.canCreateDraft ? "Session is ready for inactive draft creation." : detail.readiness.penalties?.find((penalty) => penalty.severity === "blocker")?.label ?? "Review the intake before creating a draft.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Answer save failed",
        description: error?.message ?? "Product Intake answers could not be saved.",
        variant: "destructive",
      });
    },
  });

  const abandonSessionMutation = useMutation({
    mutationFn: async () => {
      if (!intakeSessionDetail) throw new Error("No intake session is selected.");
      const response = await apiRequest("POST", `/api/admin/product-intake-wizard/sessions/${intakeSessionDetail.session.id}/abandon`);
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to abandon session");
      return json.data as ProductIntakeSessionDetail;
    },
    onSuccess: (detail) => {
      setIntakeSessionDetail(detail);
      setIntakeBrief(detail.brief);
      setCreatedDraftQuality(null);
      void sessionsQuery.refetch();
      toast({
        title: "Session abandoned",
        description: "No products, PBV2 trees, or catalog records were changed.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Abandon failed",
        description: error?.message ?? "The intake session could not be abandoned.",
        variant: "destructive",
      });
    },
  });

  const createDraftMutation = useMutation({
    mutationFn: async () => {
      if (!intakeSessionDetail) throw new Error("No intake session is selected.");
      const response = await apiRequest("POST", `/api/admin/product-intake-wizard/sessions/${intakeSessionDetail.session.id}/create-draft`);
      const json = await response.json() as ProductIntakeCreateDraftResponse | { success: false; message?: string };
      if (!json?.success) throw new Error(json?.message ?? "Failed to create draft product");
      return json.data;
    },
    onSuccess: (data) => {
      setIntakeSessionDetail(data.detail);
      setIntakeBrief(data.detail.brief);
      setCreatedDraftQuality(data.draftQuality);
      void sessionsQuery.refetch();
      toast({
        title: "Draft product created",
        description: "Inactive product and PBV2 DRAFT tree were created. Publish remains separate.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Draft creation failed",
        description: error?.message ?? "The intake session could not create a draft product.",
        variant: "destructive",
      });
    },
  });

  const deleteSessionMutation = useMutation({
    mutationFn: async (session: ProductIntakeSession) => {
      const response = await apiRequest("DELETE", `/api/admin/product-intake-wizard/sessions/${session.id}`);
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to delete intake session");
      return { session, deleted: json.data.deleted as { sessions: number; questions: number; answers: number; diagnostics: number } };
    },
    onSuccess: ({ session, deleted }) => {
      if (intakeSessionDetail?.session.id === session.id) {
        setIntakeSessionDetail(null);
        setIntakeBrief(null);
      }
      void sessionsQuery.refetch();
      void diagnosticsQuery.refetch();
      toast({
        title: "Intake session deleted",
        description: `${deleted.sessions} session(s), ${deleted.questions} question(s), and ${deleted.answers} answer(s) removed. No catalog records were changed.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Delete failed",
        description: error?.message ?? "The intake session could not be deleted.",
        variant: "destructive",
      });
    },
  });

  const bulkDeleteSessionsMutation = useMutation({
    mutationFn: async (args: { mode: "selected" | "abandoned" | "analyzer_fallback"; sessionIds?: string[] }) => {
      const response = await apiRequest("POST", "/api/admin/product-intake-wizard/sessions/bulk-delete", args.mode === "selected"
        ? { mode: args.mode, sessionIds: args.sessionIds ?? [] }
        : { mode: args.mode });
      const json = await response.json();
      if (!json?.success) throw new Error(json?.message ?? "Failed to delete intake sessions");
      return { ...args, deleted: json.data.deleted as { sessions: number; questions: number; answers: number; diagnostics: number } };
    },
    onSuccess: (result) => {
      if (intakeSessionDetail) {
        const activeSession = intakeSessionDetail.session;
        const activeDeleted = result.mode === "selected"
          ? (result.sessionIds ?? []).includes(activeSession.id)
          : result.mode === "abandoned"
            ? activeSession.status === "abandoned"
            : briefSourceValue(activeSession) === "analyzer_fallback";
        if (activeDeleted) {
          setIntakeSessionDetail(null);
          setIntakeBrief(null);
        }
      }
      void sessionsQuery.refetch();
      void diagnosticsQuery.refetch();
      toast({
        title: "Intake sessions deleted",
        description: `${result.deleted.sessions} session(s), ${result.deleted.questions} question(s), and ${result.deleted.answers} answer(s) removed. No catalog records were changed.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Bulk delete failed",
        description: error?.message ?? "The intake sessions could not be deleted.",
        variant: "destructive",
      });
    },
  });

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > CATALOG_MIGRATION_LAB_MAX_UPLOAD_BYTES) {
      toast({
        title: "File too large",
        description: `Phase 1 analyzer accepts JSON files up to ${formatBytes(CATALOG_MIGRATION_LAB_MAX_UPLOAD_BYTES)}.`,
        variant: "destructive",
      });
      return;
    }
    setFileName(file.name);
    setUploadedJsonText(await file.text());
    setActiveSource("upload");
    setAnalysis(null);
    setIntakeSessionDetail(null);
    setIntakeBrief(null);
  };

  const canAnalyze = analyzerSource.text.trim().length > 0 && !oversized && !analyzeMutation.isPending;
  const canGenerateIntake = (analyzerSource.text.trim().length > 0 || productDescription.trim().length > 0) && !oversized && !intakeMutation.isPending;

  function startIntakeAnalysis() {
    if (!canGenerateIntake) return;
    const startedAt = Date.now();
    intakeAbortControllerRef.current = new AbortController();
    intakeRunStartedAtRef.current = startedAt;
    setIntakeRunNow(startedAt);
    setIntakeRunState({
      status: "running_live_ai",
      startedAt,
      completedAt: null,
      timeoutMs: PRODUCT_INTAKE_UI_TIMEOUT_MS,
      sourceResult: null,
      provider: null,
      model: null,
      message: "Live AI is analyzing this product...",
    });
    intakeMutation.mutate();
  }

  function cancelIntakeAnalysis() {
    if (!intakeMutation.isPending) return;
    intakeAbortControllerRef.current?.abort();
    const completedAt = Date.now();
    intakeRunStartedAtRef.current = null;
    setIntakeRunState((current) => ({
      ...current,
      status: "canceled",
      completedAt,
      message: "Canceled by user",
    }));
  }

  if (isLoading) {
    return <div className="p-6 text-sm text-muted-foreground">Loading...</div>;
  }

  if (!canAccessProductBuilder) {
    return <NotFound />;
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold" data-testid="ai-product-builder-heading">
              {aiProductBuilderMode ? "AI Product Builder" : "Catalog Migration Lab"}
            </h1>
            <Badge variant="outline">{aiProductBuilderMode ? "PBV2" : "Experimental"}</Badge>
            <Badge variant="secondary">Review-first</Badge>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            {aiProductBuilderMode
              ? "Describe a configurable product in plain English, review generated product-specific options and pricing, then create an inactive PBV2 draft."
              : "Analyze an InfoFlo JSON product catalog export, collect missing decisions, and create inactive product drafts for human review."}
          </p>
        </div>
        {aiProductBuilderMode ? (
          <Button variant="outline" asChild>
            <Link to={ROUTES.products.list}>Back to Products</Link>
          </Button>
        ) : analysis && (
          <Button
            variant="outline"
            className="gap-2"
            onClick={() => downloadJson(analysis, `catalog-migration-analysis-${new Date().toISOString().slice(0, 10)}.json`)}
          >
            <Download className="h-4 w-4" />
            Download Analysis
          </Button>
        )}
      </div>

      <Card className="border-blue-500/20 bg-blue-500/5">
        <CardContent className="flex items-start gap-3 p-4">
          <ShieldCheck className="mt-0.5 h-4 w-4 text-blue-500" />
          <div className="space-y-1 text-sm">
            <div className="font-medium text-blue-700 dark:text-blue-300">Product Intake safety boundary</div>
            <div className="text-muted-foreground">
              Draft creation is available only for Ready for Draft sessions. Drafts are inactive and not published.
              The draft action does not publish PBV2 trees, assign active trees, activate catalog products, create templates, or change existing products.
            </div>
          </div>
        </CardContent>
      </Card>

      {!aiProductBuilderMode && <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <FlaskConical className="h-4 w-4" />
            InfoFlo JSON Analyzer
          </CardTitle>
          <CardDescription>
            Upload a JSON export or paste JSON text. Maximum size: {formatBytes(CATALOG_MIGRATION_LAB_MAX_UPLOAD_BYTES)}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <input type="file" accept=".json,application/json" onChange={handleFileChange} />
            {fileName && <Badge variant="secondary">{fileName}</Badge>}
            <Badge variant={oversized ? "destructive" : "outline"}>{formatBytes(sourceBytes)}</Badge>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setSampleJsonText(SAMPLE_INFOFLO_JSON);
                setActiveSource("sample");
                setAnalysis(null);
              }}
            >
              Load sample JSON
            </Button>
          </div>

          <div className="rounded border bg-muted/30 p-3">
            <div className="mb-2 text-xs font-medium uppercase text-muted-foreground">Analyzer Source</div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={analyzerSource.kind === "upload" ? "default" : "outline"}
                disabled={uploadedJsonText.trim().length === 0}
                onClick={() => setActiveSource("upload")}
              >
                Uploaded file
              </Button>
              <Button
                type="button"
                size="sm"
                variant={analyzerSource.kind === "paste" ? "default" : "outline"}
                disabled={pastedJsonText.trim().length === 0}
                onClick={() => setActiveSource("paste")}
              >
                Pasted JSON
              </Button>
              <Button
                type="button"
                size="sm"
                variant={analyzerSource.kind === "sample" ? "default" : "outline"}
                disabled={sampleJsonText.trim().length === 0}
                onClick={() => setActiveSource("sample")}
              >
                Sample JSON
              </Button>
            </div>
            <div className="mt-2 text-sm text-muted-foreground">
              {analyzerSource.kind
                ? `Run Analyzer will use ${analyzerSource.label}${analyzerSource.kind === "upload" && fileName ? ` from ${fileName}` : ""}.`
                : "Upload a file, paste JSON, or load the sample JSON to choose an analyzer source."}
              {availableSourceCount > 1 && " Multiple sources are available; select the one to analyze above."}
            </div>
          </div>

          <Textarea
            value={pastedJsonText}
            onChange={(event) => {
              setPastedJsonText(event.target.value);
              if (event.target.value.trim().length > 0) setActiveSource("paste");
              setAnalysis(null);
            }}
            rows={10}
            placeholder="Paste InfoFlo JSON here, or upload a file above."
            className="font-mono text-xs"
          />
          {oversized && (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              Source is too large for the analyzer.
            </div>
          )}
          <Button className="gap-2" disabled={!canAnalyze} onClick={() => analyzeMutation.mutate()}>
            {analyzeMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            {analyzeMutation.isPending ? "Analyzing..." : "Run Analyzer"}
          </Button>
        </CardContent>
      </Card>}

      <Card data-testid="ai-product-builder-workflow">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Brain className="h-4 w-4" />
            {aiProductBuilderMode ? "Generate Product with AI" : "Product Intake Brief"}
          </CardTitle>
          <CardDescription>
            {aiProductBuilderMode
              ? "Describe the product, dimensions, choices, and pricing in your own words. New options stay local to this product unless you explicitly choose a reusable template."
              : "Converts the active JSON source or a short product description into a saved review session with follow-up questions."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Textarea
            value={productDescription}
            onChange={(event) => setProductDescription(event.target.value)}
            rows={4}
            placeholder={aiProductBuilderMode
              ? "Create Polystyrene Signs with five thicknesses priced per square foot, single/double-sided printing, contour cutting, and grommets. Width, height, and quantity are required."
              : "Foam board signs with optional grommets"}
            disabled={intakeMutation.isPending}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button className="gap-2" disabled={!canGenerateIntake} onClick={startIntakeAnalysis}>
              {intakeMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Brain className="h-4 w-4" />}
              {intakeMutation.isPending ? "Generating..." : aiProductBuilderMode ? "Start AI Product Builder" : "Generate Intake Brief"}
            </Button>
            {intakeMutation.isPending && (
              <Button type="button" variant="outline" onClick={cancelIntakeAnalysis}>
                Stop / Cancel
              </Button>
            )}
            <Badge variant="outline">Review-first</Badge>
            <Badge variant="secondary">Inactive drafts only</Badge>
          </div>
        </CardContent>
      </Card>

      <ProductIntakeAiStatusPanel
        readiness={aiReadinessQuery.data}
        isLoading={aiReadinessQuery.isLoading}
      />

      <ProductIntakeRunStatusPanel
        runState={intakeRunState}
        now={intakeRunNow}
        playSound={playIntakeSound}
        onPlaySoundChange={setPlayIntakeSound}
      />

      <ProductIntakeQualityMetrics sessions={sessionsQuery.data ?? []} />

      <ProductIntakeSessionsList
        sessions={sessionsQuery.data ?? []}
        isLoading={sessionsQuery.isLoading || openSessionMutation.isPending}
        isDeleting={deleteSessionMutation.isPending || bulkDeleteSessionsMutation.isPending}
        onOpen={(sessionId) => openSessionMutation.mutate(sessionId)}
        onDelete={(session) => deleteSessionMutation.mutate(session)}
        onBulkDelete={(mode, sessionIds) => bulkDeleteSessionsMutation.mutate({ mode, sessionIds })}
      />

      {canAccessPlatformTools && !aiProductBuilderMode && (
        <ProductIntakeAiDiagnosticsPanel
          diagnostics={diagnosticsQuery.data ?? []}
          isLoading={diagnosticsQuery.isLoading}
        />
      )}

      {intakeBrief && !analysis && (
        <div className="space-y-6">
          {intakeSessionDetail && (
            <>
              <ProductIntakeSessionSummary session={intakeSessionDetail.session} readiness={intakeSessionDetail.readiness} diagnosticsCount={diagnosticsQuery.data?.length ?? 0} />
              {intakeTemplateFields}
              <ProductIntakeQuestionsWizard
                session={intakeSessionDetail.session}
                questions={editableIntakeQuestions(intakeSessionDetail)}
                answers={intakeSessionDetail.answers}
                readiness={formulaChanged ? { ...intakeSessionDetail.readiness, canCreateDraft: false } : intakeSessionDetail.readiness}
                answerDrafts={answerDrafts}
                identity={{ name: intakeName, category: intakeCategory, onNameChange: setIntakeName, onCategoryChange: setIntakeCategory }}
                onAnswerChange={(questionKey, value) => setAnswerDrafts((current) => ({ ...current, [questionKey]: value }))}
                onSave={() => saveAnswersMutation.mutate()}
                onAbandon={() => abandonSessionMutation.mutate()}
                onCreateDraft={() => createDraftMutation.mutate()}
                draftQuality={createdDraftQuality}
                isSaving={saveAnswersMutation.isPending}
                isAbandoning={abandonSessionMutation.isPending}
                isCreatingDraft={createDraftMutation.isPending}
              />
            </>
          )}
          <IntakeBriefView brief={intakeBrief} />
        </div>
      )}

      {analysis && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <SummaryCard label="Products" value={analysis.counts.totalProducts} hint="Detected source records" />
            <SummaryCard label="Parsed Fields" value={parsedFieldCount} hint="InfoFlo structure rows" />
            <SummaryCard label="Warning Count" value={analysis.warningCounts.actionable} hint="Blockers + warnings only" />
            <SummaryCard label="Blockers" value={analysis.warningCounts.blockers} />
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <SummaryCard label="Info Notices" value={analysis.warningCounts.info} hint="Visible below, not counted as problems" />
            <SummaryCard label="Active" value={analysis.counts.activeProducts} />
            <SummaryCard label="Inactive" value={analysis.counts.inactiveProducts} />
            <SummaryCard label="Fingerprint" value={analysis.source.fingerprint.slice(0, 12)} />
          </div>

          <Tabs value={analysisTab} onValueChange={setAnalysisTab} className="space-y-4">
            <TabsList className="flex h-auto flex-wrap justify-start">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="migration-planning">Migration Planning</TabsTrigger>
              <TabsTrigger value="structures">Product Structures</TabsTrigger>
              {intakeBrief && <TabsTrigger value="intake-brief">Product Intake Brief</TabsTrigger>}
              <TabsTrigger value="conditional">Conditional Logic</TabsTrigger>
              <TabsTrigger value="worksheets">Migration Worksheets</TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Source Structure</CardTitle>
              <CardDescription>
                Adapter: {analysis.source.adapter}; product path: {analysis.source.detectedProductPath ?? "not found"};
                shape: {analysis.source.sourceShape}; analyzed size: {formatBytes(analysis.source.byteSize)}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Root Keys</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {analysis.source.detectedRootKeys.length === 0 ? (
                    <span className="text-muted-foreground">No object root keys.</span>
                  ) : analysis.source.detectedRootKeys.map((key) => (
                    <Badge key={key} variant="outline">{key}</Badge>
                  ))}
                </div>
              </div>
              <div>
                <div className="text-xs font-medium uppercase text-muted-foreground">Product Definition Metadata</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Badge variant="outline">product_index: {analysis.source.productDefinitionMetadata.productIndexFieldCount}</Badge>
                  <Badge variant="outline">dropdowns: {analysis.source.productDefinitionMetadata.dropdownCount}</Badge>
                  <Badge variant="outline">conditional dropdowns: {analysis.source.productDefinitionMetadata.conditionalDropdownCount}</Badge>
                  <Badge variant="outline">total fields: {analysis.source.productDefinitionMetadata.totalFields}</Badge>
                  <Badge variant="outline">conditional fields: {analysis.source.productDefinitionMetadata.totalConditionalFields}</Badge>
                  <Badge variant="outline">has conditionals: {analysis.source.productDefinitionMetadata.hasConditionalFields ? "yes" : "no"}</Badge>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Category Breakdown</CardTitle></CardHeader>
            <CardContent className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Category</TableHead>
                    <TableHead>Count</TableHead>
                    <TableHead>Active</TableHead>
                    <TableHead>Inactive</TableHead>
                    <TableHead>Unknown</TableHead>
                    <TableHead>Samples</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {analysis.categories.length === 0 ? <EmptyRow colSpan={6} text="No categories found." /> : analysis.categories.map((category) => (
                    <TableRow key={category.category}>
                      <TableCell className="font-medium">{category.category}</TableCell>
                      <TableCell>{category.count}</TableCell>
                      <TableCell>{category.activeCount}</TableCell>
                      <TableCell>{category.inactiveCount}</TableCell>
                      <TableCell>{category.unknownCount}</TableCell>
                      <TableCell className="max-w-md truncate">{category.sampleProducts.join(", ")}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Option Patterns</CardTitle></CardHeader>
            <CardContent className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Option</TableHead>
                    <TableHead>Products</TableHead>
                    <TableHead>Reusable</TableHead>
                    <TableHead>Samples</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {analysis.optionPatterns.length === 0 ? <EmptyRow colSpan={4} text="No option patterns found." /> : analysis.optionPatterns.map((option) => (
                    <TableRow key={option.optionName}>
                      <TableCell className="font-medium">{option.optionName}</TableCell>
                      <TableCell>{option.productCount}</TableCell>
                      <TableCell>{option.likelyReusableGroup ? <Badge>Likely</Badge> : <Badge variant="outline">Maybe</Badge>}</TableCell>
                      <TableCell className="max-w-md truncate">{option.sampleProducts.join(", ")}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle className="text-base">Material Candidates</CardTitle></CardHeader>
              <CardContent className="overflow-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Reference</TableHead>
                      <TableHead>Count</TableHead>
                      <TableHead>Match</TableHead>
                      <TableHead>Samples</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {analysis.materialCandidates.length === 0 ? <EmptyRow colSpan={4} text="No material references found." /> : analysis.materialCandidates.map((material) => (
                      <TableRow key={material.reference}>
                        <TableCell className="font-medium">{material.reference}</TableCell>
                        <TableCell>{material.frequency}</TableCell>
                        <TableCell>{material.matchedMaterial ? material.matchedMaterial.name : <span className="text-muted-foreground">No match</span>}</TableCell>
                        <TableCell className="max-w-xs truncate">{material.sampleProducts.join(", ")}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-base">Pricing Patterns</CardTitle></CardHeader>
              <CardContent className="overflow-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Bucket</TableHead>
                      <TableHead>Count</TableHead>
                      <TableHead>Fields</TableHead>
                      <TableHead>Samples</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {analysis.pricingPatterns.length === 0 ? <EmptyRow colSpan={4} text="No pricing patterns found." /> : analysis.pricingPatterns.map((pattern) => (
                      <TableRow key={pattern.bucket}>
                        <TableCell className="font-medium">{pattern.bucket.replace(/_/g, " ")}</TableCell>
                        <TableCell>{pattern.count}</TableCell>
                        <TableCell className="max-w-xs truncate">{pattern.fields.join(", ") || "-"}</TableCell>
                        <TableCell className="max-w-xs truncate">{pattern.sampleProducts.join(", ")}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Warnings And Info Notices</CardTitle>
              <CardDescription>
                Blockers and warnings count as actionable problems. Info notices are retained separately for migration review.
              </CardDescription>
            </CardHeader>
            <CardContent className="overflow-auto">
              <div className="mb-4 grid gap-3 md:grid-cols-3">
                <select
                  value={warningSeverityFilter}
                  onChange={(event) => setWarningSeverityFilter(event.target.value as any)}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                  aria-label="Filter warnings by severity"
                >
                  <option value="all">All severities</option>
                  <option value="blocker">Blockers</option>
                  <option value="warning">Warnings</option>
                  <option value="info">Info</option>
                </select>
                <select
                  value={warningProductFilter}
                  onChange={(event) => setWarningProductFilter(event.target.value)}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                  aria-label="Filter warnings by product"
                >
                  <option value="all">All products</option>
                  {warningProducts.map((product) => <option key={product} value={product}>{product}</option>)}
                </select>
                <select
                  value={warningCodeFilter}
                  onChange={(event) => setWarningCodeFilter(event.target.value)}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                  aria-label="Filter warnings by code"
                >
                  <option value="all">All codes</option>
                  {warningCodes.map((code) => <option key={code} value={code}>{code}</option>)}
                </select>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Severity</TableHead>
                    <TableHead>Code</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead>Occurrences</TableHead>
                    <TableHead>Message</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredWarnings.length === 0 ? <EmptyRow colSpan={5} text="No warnings match the current filters." /> : filteredWarnings.map((warning, index) => (
                    <TableRow key={`${warning.code}-${index}`}>
                      <TableCell><Badge variant={warning.severity === "blocker" ? "destructive" : "outline"}>{warning.severity}</Badge></TableCell>
                      <TableCell className="font-mono text-xs">{warning.code}</TableCell>
                      <TableCell>{warning.productName ?? "-"}</TableCell>
                      <TableCell>{warning.occurrences ?? warning.count ?? 1}</TableCell>
                      <TableCell>{warning.message}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Unsupported Fields</CardTitle></CardHeader>
            <CardContent className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Field</TableHead>
                    <TableHead>Frequency</TableHead>
                    <TableHead>Path</TableHead>
                    <TableHead>Samples</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {analysis.unsupportedFields.length === 0 ? <EmptyRow colSpan={4} text="No unsupported fields found." /> : analysis.unsupportedFields.map((field) => (
                    <TableRow key={field.fieldName}>
                      <TableCell className="font-medium">{field.fieldName}</TableCell>
                      <TableCell>{field.frequency}</TableCell>
                      <TableCell className="font-mono text-xs">{field.path}</TableCell>
                      <TableCell className="max-w-md truncate">{field.sampleValues.join(", ")}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
            </TabsContent>

            {intakeBrief && (
              <TabsContent value="intake-brief" className="space-y-6">
                {intakeSessionDetail && (
                  <>
                    <ProductIntakeSessionSummary session={intakeSessionDetail.session} readiness={intakeSessionDetail.readiness} diagnosticsCount={diagnosticsQuery.data?.length ?? 0} />
                    {intakeTemplateFields}
                    <ProductIntakeQuestionsWizard
                      session={intakeSessionDetail.session}
                      questions={editableIntakeQuestions(intakeSessionDetail)}
                      answers={intakeSessionDetail.answers}
                      readiness={formulaChanged ? { ...intakeSessionDetail.readiness, canCreateDraft: false } : intakeSessionDetail.readiness}
                      answerDrafts={answerDrafts}
                      identity={{ name: intakeName, category: intakeCategory, onNameChange: setIntakeName, onCategoryChange: setIntakeCategory }}
                      onAnswerChange={(questionKey, value) => setAnswerDrafts((current) => ({ ...current, [questionKey]: value }))}
                      onSave={() => saveAnswersMutation.mutate()}
                      onAbandon={() => abandonSessionMutation.mutate()}
                      onCreateDraft={() => createDraftMutation.mutate()}
                      draftQuality={createdDraftQuality}
                      isSaving={saveAnswersMutation.isPending}
                      isAbandoning={abandonSessionMutation.isPending}
                      isCreatingDraft={createDraftMutation.isPending}
                    />
                  </>
                )}
                <IntakeBriefView brief={intakeBrief} />
              </TabsContent>
            )}

            <TabsContent value="migration-planning" className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <SummaryCard label="Products" value={analysis.migrationReadiness.length} />
                <SummaryCard label="Ready" value={readinessCounts.Ready} />
                <SummaryCard label="Needs Review" value={readinessCounts["Needs Review"]} />
                <SummaryCard label="Complex" value={readinessCounts.Complex} />
                <SummaryCard label="Manual Build" value={readinessCounts["Manual Build Recommended"]} />
              </div>

              <Card>
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <CardTitle className="text-base">Migration Planning</CardTitle>
                      <CardDescription>
                        Product-level worksheet suggestions for human review. Read-only; no mappings or products are created.
                      </CardDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={migrationSort}
                        onChange={(event) => setMigrationSort(event.target.value as any)}
                        className="h-9 rounded-md border bg-background px-3 text-sm"
                        aria-label="Sort migration planning rows"
                      >
                        <option value="confidence">Migration Confidence</option>
                        <option value="category">Category</option>
                        <option value="template">Template</option>
                        <option value="routing">Routing</option>
                        <option value="complexity">Complexity</option>
                      </select>
                      <Button
                        variant="outline"
                        className="gap-2"
                        onClick={() => downloadText(analysis.migrationWorksheets.catalogMigrationWorksheet, "Catalog Migration Worksheet.csv")}
                      >
                        <Download className="h-4 w-4" />
                        Export Worksheet
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Product</TableHead>
                        <TableHead>Category</TableHead>
                        <TableHead>Template</TableHead>
                        <TableHead>Routing</TableHead>
                        <TableHead>Material</TableHead>
                        <TableHead>Options</TableHead>
                        <TableHead>Complexity</TableHead>
                        <TableHead>Confidence</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Notes</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {sortedMigrationReadiness.length === 0 ? <EmptyRow colSpan={10} text="No migration planning rows found." /> : sortedMigrationReadiness.map((row) => (
                        <TableRow key={`${row.sourceProductName}-${row.suggestedProductTemplate ?? "template"}`}>
                          <TableCell className="font-medium">{row.sourceProductName}</TableCell>
                          <TableCell>
                            <div>{row.suggestedCategory ?? "-"}</div>
                            <div className="text-xs text-muted-foreground">{row.categoryConfidence}</div>
                          </TableCell>
                          <TableCell>
                            <div>{row.suggestedProductTemplate ?? "-"}</div>
                            <div className="text-xs text-muted-foreground">{row.templateConfidence}</div>
                          </TableCell>
                          <TableCell>
                            <div className="max-w-xs truncate">{row.suggestedRoutingTemplate ?? "-"}</div>
                            <div className="text-xs text-muted-foreground">{row.routingConfidence}</div>
                          </TableCell>
                          <TableCell>
                            <div>{row.suggestedMaterial ?? "-"}</div>
                            <div className="text-xs text-muted-foreground">{row.materialMatchConfidence}</div>
                          </TableCell>
                          <TableCell className="max-w-xs truncate">{row.detectedOptionGroups.join(", ") || "-"}</TableCell>
                          <TableCell>{row.complexityScore}</TableCell>
                          <TableCell>{row.migrationConfidence}</TableCell>
                          <TableCell><Badge variant={row.readyForImport === "Ready" ? "default" : "outline"}>{row.readyForImport}</Badge></TableCell>
                          <TableCell className="max-w-md truncate">{row.migrationNotes || "-"}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="structures" className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Product Structures</CardTitle>
                  <CardDescription>
                    Deterministic InfoFlo form-field analysis. Read-only worksheet intelligence only.
                  </CardDescription>
                </CardHeader>
                <CardContent className="overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Product</TableHead>
                        <TableHead>Type</TableHead>
                        <TableHead>Suggested Category</TableHead>
                        <TableHead>Confidence</TableHead>
                        <TableHead>Fields</TableHead>
                        <TableHead>Groups</TableHead>
                        <TableHead>Conditional</TableHead>
                        <TableHead>Size</TableHead>
                        <TableHead>Quantity</TableHead>
                        <TableHead>Materials</TableHead>
                        <TableHead>Complexity</TableHead>
                        <TableHead>Warnings</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {analysis.productStructures.length === 0 ? <EmptyRow colSpan={12} text="No product structures found." /> : analysis.productStructures.map((product) => (
                        <TableRow key={product.productName}>
                          <TableCell className="font-medium">{product.productName}</TableCell>
                          <TableCell>{product.productType ?? "-"}</TableCell>
                          <TableCell>{product.suggestedCategory ?? "-"}</TableCell>
                          <TableCell>{product.categoryConfidence}</TableCell>
                          <TableCell>{product.fieldCount}</TableCell>
                          <TableCell className="max-w-xs truncate">{product.detectedOptionGroups.join(", ") || "-"}</TableCell>
                          <TableCell>{product.conditionalFieldCount}</TableCell>
                          <TableCell className="max-w-xs truncate">{product.sizeFieldsDetected.join(", ") || "-"}</TableCell>
                          <TableCell>{product.quantityFieldDetected ? <Badge>Detected</Badge> : <Badge variant="outline">No</Badge>}</TableCell>
                          <TableCell className="max-w-xs truncate">{product.materialsDetected.join(", ") || "-"}</TableCell>
                          <TableCell>{product.complexityScore}</TableCell>
                          <TableCell className="max-w-xs truncate">{product.warnings.join(", ") || "-"}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle className="text-base">Parsed Product Fields</CardTitle></CardHeader>
                <CardContent className="overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Product</TableHead>
                        <TableHead>Field</TableHead>
                        <TableHead>Normalized</TableHead>
                        <TableHead>Type</TableHead>
                        <TableHead>Required</TableHead>
                        <TableHead>Option</TableHead>
                        <TableHead>Parent</TableHead>
                        <TableHead>Level</TableHead>
                        <TableHead>Group</TableHead>
                        <TableHead>Signals</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {analysis.products.flatMap((product) => product.sourceFields).length === 0 ? <EmptyRow colSpan={10} text="No InfoFlo form fields found." /> : analysis.products.flatMap((product) => product.sourceFields).map((field) => (
                        <TableRow key={field.analyzerId}>
                          <TableCell className="font-medium">{field.productName}</TableCell>
                          <TableCell>{field.fieldLabel}</TableCell>
                          <TableCell>{field.normalizedFieldLabel}</TableCell>
                          <TableCell>{field.fieldType}</TableCell>
                          <TableCell>{field.required ? "Yes" : "No"}</TableCell>
                          <TableCell>{field.optionText ?? "-"}</TableCell>
                          <TableCell>{field.parentField ? `${field.parentField}${field.parentOption ? `: ${field.parentOption}` : ""}` : "-"}</TableCell>
                          <TableCell>{field.level}</TableCell>
                          <TableCell>{field.normalizedGroup}</TableCell>
                          <TableCell className="space-x-1">
                            {field.isQuantityCandidate && <Badge variant="outline">Quantity</Badge>}
                            {field.isCustomerMetadata && <Badge variant="outline">Customer</Badge>}
                            {field.isPricingSignal && <Badge variant="outline">Pricing</Badge>}
                            {!field.isQuantityCandidate && !field.isCustomerMetadata && !field.isPricingSignal ? "-" : null}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="conditional" className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Conditional Logic</CardTitle>
                  <CardDescription>
                    Reveal chains and conditional field relationships found in InfoFlo form structures.
                  </CardDescription>
                </CardHeader>
                <CardContent className="overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Product</TableHead>
                        <TableHead>Parent Field</TableHead>
                        <TableHead>Parent Option</TableHead>
                        <TableHead>Child Field</TableHead>
                        <TableHead>Child Type</TableHead>
                        <TableHead>Level</TableHead>
                        <TableHead>Relationship</TableHead>
                        <TableHead>Source</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {analysis.conditionalLogic.length === 0 ? <EmptyRow colSpan={8} text="No conditional logic found." /> : analysis.conditionalLogic.map((logic, index) => (
                        <TableRow key={`${logic.productName}-${logic.childField}-${index}`}>
                          <TableCell className="font-medium">{logic.productName}</TableCell>
                          <TableCell>{logic.parentField ?? "-"}</TableCell>
                          <TableCell>{logic.parentOption ?? "-"}</TableCell>
                          <TableCell>{logic.childField}</TableCell>
                          <TableCell>{logic.childFieldType}</TableCell>
                          <TableCell>{logic.level}</TableCell>
                          <TableCell>{logic.relationshipType}</TableCell>
                          <TableCell className="font-mono text-xs">{logic.sourcePath}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="worksheets" className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <FileSpreadsheet className="h-4 w-4" />
                    Migration Worksheets
                  </CardTitle>
                  <CardDescription>
                    Editable CSV outputs for future migration planning. These downloads do not import or create catalog records.
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4 md:grid-cols-4">
                  <Button
                    variant="outline"
                    className="justify-start gap-2"
                    onClick={() => downloadText(analysis.migrationWorksheets.catalogMigrationWorksheet, "Catalog Migration Worksheet.csv")}
                  >
                    <Download className="h-4 w-4" />
                    Catalog Migration Worksheet
                  </Button>
                  <Button
                    variant="outline"
                    className="justify-start gap-2"
                    onClick={() => downloadText(analysis.migrationWorksheets.productSummary, "catalog-migration-product-summary.csv")}
                  >
                    <Download className="h-4 w-4" />
                    Product Summary CSV
                  </Button>
                  <Button
                    variant="outline"
                    className="justify-start gap-2"
                    onClick={() => downloadText(analysis.migrationWorksheets.productFields, "catalog-migration-product-fields.csv")}
                  >
                    <Download className="h-4 w-4" />
                    Product Fields CSV
                  </Button>
                  <Button
                    variant="outline"
                    className="justify-start gap-2"
                    onClick={() => downloadText(analysis.migrationWorksheets.optionGroupDiscovery, "catalog-migration-option-groups.csv")}
                  >
                    <Download className="h-4 w-4" />
                    Option Groups CSV
                  </Button>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle className="text-base">Worksheet Preview</CardTitle></CardHeader>
                <CardContent className="space-y-4">
                  <div>
                    <div className="mb-2 text-xs font-medium uppercase text-muted-foreground">Product Fields CSV</div>
                    <pre className="max-h-80 overflow-auto rounded border bg-muted p-3 text-xs">
                      {analysis.migrationWorksheets.productFields.split("\n").slice(0, 20).join("\n")}
                    </pre>
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </div>
      )}
    </div>
  );
}
