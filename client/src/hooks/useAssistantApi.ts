import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isPurchasingCommand } from "@shared/purchasingAssistantCommands";
import { isNativeBrowserRoute } from '@shared/nativeBrowserRoutes';
import { apiRequest, ApiRequestError } from "@/lib/queryClient";
import { invalidateFulfillment } from "./useFulfillment";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS, ASSISTANT_MESSAGE_TOO_LONG_MESSAGE } from "@shared/assistantContracts";
import type { AssistantExecutionPlan } from "@shared/assistantContracts";
import type { AssistantTurnRequest } from "@shared/assistantContracts";
import type {
  AssistantCapabilities,
  AssistantContextEnvelope,
  AssistantConversationDetail,
  AssistantConversationSummary,
} from "@/features/assistant/types";

const capabilitiesKey = ["/api/assistant/capabilities"] as const;
const conversationsKey = ["/api/assistant/conversations"] as const;

export function assistantTurnFailureMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    const reference = error.correlationId ? ` Reference: ${error.correlationId}.` : "";
    if (error.code === "message_too_long") return `${ASSISTANT_MESSAGE_TOO_LONG_MESSAGE} Your full draft and attachments are retained.${reference}`;
    if (error.code === "task_persistence_failed") return `Assistant task storage could not accept this request before AI processing. Your full draft and attachments are retained. Retry after the server is updated or contact support.${reference}`;
    if (error.code === "message_persistence_failed") return `The assistant could not confirm this turn was saved. Your message is preserved and the conversation is refreshing. Check for any completed actions before retrying.${reference}`;
    if (error.code === "conversation_not_found") return `This conversation is no longer available. Your message is preserved; retry to start a new conversation.${reference}`;
    if (error.code === "request_id_conflict") return `This request was already used for another message. Your draft is preserved; refresh the conversation before retrying.${reference}`;
    if (error.code === "context_invalid") return `The page context was rejected. Refresh the page and try again.${reference}`;
    if (error.code === "new_chat_required") return `This conversation is available for review only. Copy your draft, start a New chat, and reattach any files there.${reference}`;
    if (error.code === "turn_busy") return `Another turn is in progress. Wait for it to finish before retrying.${reference}`;
    if (error.code === "turn_stale") return `The conversation changed. Review the latest messages before sending your draft again.${reference}`;
    if (error.code === "history_forbidden") return `Your access to this history has changed. Start a New chat or contact your administrator.${reference}`;
    if (error.code === "reservation_unavailable" || error.code === "replay_unavailable") return `The assistant could not safely start this turn. Check the conversation before retrying; contact support if this continues.${reference}`;
    if (error.status === 401 || error.status === 403) return `Your session cannot send this turn. Sign in again or check access.${reference}`;
    if (error.status >= 500) return `The assistant request failed on the server. Retry after checking the conversation.${reference}`;
    return `The assistant rejected this request (HTTP ${error.status}).${reference}`;
  }
  return "The assistant request did not complete. Check the conversation before retrying.";
}

export type AssistantConversationUpdate = {
  title?: string;
  status?: "active" | "archived";
};

export type AssistantBulkArchiveResult = {
  archivedIds: string[];
  unavailableIds: string[];
};

function unwrap<T>(payload: T | { data?: T }): T {
  return (payload && typeof payload === "object" && "data" in payload
    ? (payload as { data?: T }).data
    : payload) as T;
}

export function useAssistantCapabilities(enabled: boolean) {
  return useQuery({
    queryKey: capabilitiesKey,
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: async (): Promise<AssistantCapabilities> => {
      const response = await apiRequest("GET", "/api/assistant/capabilities");
      return unwrap<AssistantCapabilities>(await response.json());
    },
  });
}

export function useAssistantConversations(enabled: boolean, status: "active" | "archived" = "active") {
  return useQuery({
    queryKey: [...conversationsKey, status],
    enabled,
    retry: false,
    queryFn: async (): Promise<AssistantConversationSummary[]> => {
      const response = await apiRequest("GET", `/api/assistant/conversations${status === "archived" ? "?status=archived" : ""}`);
      const payload = unwrap<AssistantConversationSummary[] | { conversations?: AssistantConversationSummary[] }>(await response.json());
      return Array.isArray(payload) ? payload : payload?.conversations ?? [];
    },
  });
}

export function useAssistantConversation(conversationId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [...conversationsKey, conversationId],
    enabled: enabled && Boolean(conversationId),
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
    queryFn: async ({ signal }): Promise<AssistantConversationDetail> => {
      const response = await apiRequest("GET", `/api/assistant/conversations/${conversationId}`, undefined, { signal });
      return unwrap<AssistantConversationDetail>(await response.json());
    },
  });
}

/** Server-owned review state; confirmation tokens are deliberately excluded. */
export function useAssistantConversationPlans(conversationId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: [...conversationsKey, conversationId, "plans"],
    enabled: enabled && Boolean(conversationId),
    retry: false,
    queryFn: async (): Promise<{ plans: AssistantExecutionPlan[]; continuationPlanId: string | null }> => {
      const response = await apiRequest("GET", `/api/assistant/conversations/${encodeURIComponent(conversationId!)}/plans`);
      const body = await response.json() as { data: AssistantExecutionPlan[]; continuationPlanId?: string | null };
      return { plans: body.data, continuationPlanId: body.continuationPlanId ?? null };
    },
  });
}

export function useContinueAssistantExecution() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ planId }: { planId: string; conversationId: string }) => {
      await apiRequest("POST", `/api/assistant/plans/${encodeURIComponent(planId)}/continuation`, {});
    },
    onSettled: async (_data, _error, { conversationId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...conversationsKey, conversationId], exact: true }),
        queryClient.invalidateQueries({ queryKey: [...conversationsKey, conversationId, "plans"], exact: true }),
      ]);
    },
  });
}

export function useCreateAssistantConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<AssistantConversationDetail> => {
      const response = await apiRequest("POST", "/api/assistant/conversations", {});
      const conversation = unwrap<AssistantConversationDetail>(await response.json());
      return conversation;
    },
    onSuccess: ({ messages: _messages, ...summary }) => {
      const activeList = [...conversationsKey, "active"];
      queryClient.setQueryData<AssistantConversationSummary[]>(activeList, (rows = []) => [
        summary, ...rows.filter(row => row.id !== summary.id),
      ]);
      // Selection and the composer need the confirmed ID, not a refreshed sidebar.
      void queryClient.invalidateQueries({ queryKey: activeList, exact: true });
    },
  });
}

/**
 * Updates assistant-owned metadata only. Conversation titles and archive state
 * are never represented as assistant commands or confirmation-plan actions.
 */
export function useUpdateAssistantConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversationId, patch }: { conversationId: string; patch: AssistantConversationUpdate }): Promise<AssistantConversationSummary> => {
      const response = await apiRequest("PATCH", `/api/assistant/conversations/${encodeURIComponent(conversationId)}`, patch);
      return unwrap<AssistantConversationSummary>(await response.json());
    },
    onMutate: async ({ conversationId, patch }) => {
      await queryClient.cancelQueries({ queryKey: conversationsKey });
      const previous = queryClient.getQueriesData<AssistantConversationSummary[]>({ queryKey: conversationsKey });
      for (const [queryKey, data] of previous) {
        if (!Array.isArray(data)) continue;
        queryClient.setQueryData<AssistantConversationSummary[]>(queryKey, patch.status === "archived"
          ? data.filter((conversation) => conversation.id !== conversationId)
          : data.map((conversation) => conversation.id === conversationId
            ? { ...conversation, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.status !== undefined ? { status: patch.status } : {}) }
            : conversation));
      }
      return { previous };
    },
    onError: (_error, _variables, context) => {
      for (const [queryKey, data] of context?.previous ?? []) queryClient.setQueryData(queryKey, data);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: conversationsKey }),
  });
}

export function useArchiveAssistantConversations() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversationIds }: { conversationIds: string[] }): Promise<AssistantBulkArchiveResult> => {
      const response = await apiRequest("POST", "/api/assistant/conversations/archive", { conversationIds });
      const result = unwrap<AssistantBulkArchiveResult>(await response.json());
      if (result.unavailableIds.length) {
        throw new Error("Some conversations could not be archived because they are no longer active. The list has been refreshed.");
      }
      return result;
    },
    onMutate: async ({ conversationIds }) => {
      await queryClient.cancelQueries({ queryKey: conversationsKey });
      const previous = queryClient.getQueriesData<AssistantConversationSummary[]>({ queryKey: conversationsKey });
      const ids = new Set(conversationIds);
      for (const [queryKey, data] of previous) {
        if (Array.isArray(data)) queryClient.setQueryData<AssistantConversationSummary[]>(queryKey, data.filter((conversation) => !ids.has(conversation.id)));
      }
      return { previous };
    },
    onError: (_error, _variables, context) => {
      for (const [queryKey, data] of context?.previous ?? []) queryClient.setQueryData(queryKey, data);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: conversationsKey }),
  });
}

export function useSendAssistantTurn() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversationId, message, context, signal, clientRequestId, attachmentIds, attachmentAction }: {
      conversationId: string;
      message: string;
      context: AssistantContextEnvelope;
      signal?: AbortSignal;
      clientRequestId?: string;
      attachmentIds?: string[];
      attachmentAction?: AssistantTurnRequest['attachmentAction'];
      onSaved?: () => void;
    }) => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${conversationId}/turns`, assistantTurnRequestBody(message, context, clientRequestId, attachmentIds, attachmentAction), { signal });
      return response.json();
    },
    onSettled: async (result, _error, variables) => {
      if (result) variables.onSaved?.();
      // Do not invalidate the parent prefix: it includes detail and plans, and
      // a second invalidation can cancel and restart their authorization reads.
      void queryClient.invalidateQueries({ queryKey: [...conversationsKey, 'active'], exact: true });
      void queryClient.invalidateQueries({ queryKey: [...conversationsKey, variables.conversationId, 'plans'], exact: true });
      if (result) await queryClient.invalidateQueries({ queryKey: [...conversationsKey, variables.conversationId], exact: true });
      else void queryClient.invalidateQueries({ queryKey: [...conversationsKey, variables.conversationId], exact: true });
    },
  });
}

/** The assistant turn body deliberately keeps all internal whitespace intact;
 * Markdown tables and CSV-style messages depend on their original newlines. */
export function assistantTurnRequestBody(message: string, context: AssistantContextEnvelope, clientRequestId?: string, attachmentIds: string[] = [], attachmentAction?: AssistantTurnRequest['attachmentAction']) {
  if (message.length > ASSISTANT_MESSAGE_MAX_CONTENT_CHARS) throw new ApiRequestError(ASSISTANT_MESSAGE_TOO_LONG_MESSAGE, 400, "message_too_long", null);
  return { message, context, attachmentIds, ...(attachmentAction && {attachmentAction}), ...(clientRequestId ? { clientRequestId } : {}) };
}

/**
 * Cancelling a server-created plan is separate from confirming or executing it.
 * The client deliberately exposes no confirmation/execution mutation here.
 */
export function useCancelAssistantPlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ planId, expectedPlanVersion }: { planId: string; expectedPlanVersion: number }): Promise<unknown> => {
      const response = await apiRequest("POST", `/api/assistant/plans/${encodeURIComponent(planId)}/cancel`, { expectedPlanVersion });
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: conversationsKey });
    },
  });
}

export type AssistantCreatedExecutionPlan = {
  plan: unknown;
  confirmationToken: string;
};

/** Creates a server-resolved plan from a trusted assistant turn; no command name is accepted. */
export function useCreateAssistantExecutionPlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      conversationId,
      turnId,
      context,
    }: {
      conversationId: string;
      turnId: string;
      context: AssistantContextEnvelope;
    }): Promise<AssistantCreatedExecutionPlan> => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${encodeURIComponent(conversationId)}/plans`, { turnId, context });
      return unwrap<AssistantCreatedExecutionPlan>(await response.json());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: conversationsKey });
    },
  });
}

/**
 * The only production confirmation UI path. It posts an opaque, server-issued
 * token to the plan-bound confirmation endpoint; chat text is never involved.
 */
export function useConfirmAssistantQuoteInternalNote(onPrivateLink?: (url: string) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      planId,
      expectedPlanVersion,
      confirmationToken,
      context,
      humanChallenge,
    }: {
      planId: string;
      expectedPlanVersion: number;
      confirmationToken: string;
      context: AssistantContextEnvelope;
      humanChallenge?: string;
    }): Promise<{ plan?: unknown; result?: unknown }> => {
      const response = await apiRequest("POST", `/api/assistant/plans/${encodeURIComponent(planId)}/confirmations`, {
        expectedPlanVersion,
        confirmationToken,
        context,
        ...(humanChallenge && {humanChallenge}),
      });
      const data = unwrap<{ plan?: unknown; result?: unknown; staffDelivery?: { url?: unknown }; ownerInvite?:unknown; browserDelivery?: {route?:unknown} }>(await response.json());
      if (isNativeBrowserRoute(data.browserDelivery?.route)) window.location.assign(data.browserDelivery.route);
      const url = data.staffDelivery?.url;
      if (typeof url === 'string' && /^\/shared\/reports\/[A-Za-z0-9_-]{43}$/.test(url)) onPrivateLink?.(url);
      if (typeof data.ownerInvite === 'string' && /^\/accept-invite\?token=[a-f0-9]{64}$/.test(data.ownerInvite)) onPrivateLink?.(data.ownerInvite);
      // Mutation cache and persisted workspace plan contain only the receipt.
      return { plan: data.plan, result: data.result };
    },
    onSuccess: ({ plan, result }, { context }) => {
      if (result && typeof result === "object" && "details" in result && result.details &&
          typeof result.details === "object" && "productConfigurationChanged" in result.details &&
          result.details.productConfigurationChanged === true) {
        void queryClient.invalidateQueries({queryKey:["/api/products"]});
      }
      if (result && plan && typeof plan === "object" && "action" in plan && isPurchasingCommand(plan.action)) {
        void queryClient.invalidateQueries({queryKey:["/api/purchase-orders"]});
      } else if (result && plan && typeof plan === "object" && "action" in plan && (plan.action === "fulfillment.adjust_physical_readiness" || plan.action === "production.complete_job" || plan.action === "production.intake_line_items")) {
        invalidateFulfillment(queryClient, context.entityType === "order" ? context.entityId ?? undefined : undefined);
      }
      queryClient.invalidateQueries({ queryKey: conversationsKey });
    },
  });
}
