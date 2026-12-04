import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isPurchasingCommand } from "@shared/purchasingAssistantCommands";
import { apiRequest, ApiRequestError } from "@/lib/queryClient";
import { invalidateFulfillment } from "./useFulfillment";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS, ASSISTANT_MESSAGE_TOO_LONG_MESSAGE } from "@shared/assistantContracts";
import type { AssistantCreateConversationRequest, AssistantExecutionPlan, VendorPurchasingInteraction } from "@shared/assistantContracts";
import type {
  AssistantCapabilities,
  AssistantContextEnvelope,
  AssistantConversationDetail,
  AssistantConversationSummary,
  AssistantMessage,
  AssistantReportResolutionSelectionResponse,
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
    if (error.code === "operator_mode_unavailable") return `The model-driven operator is unavailable for this chat. Your draft was kept; no other operator was used.${reference}`;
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
    staleTime: query => query.state.data?.operatorMode ? 0 : Infinity,
    refetchOnWindowFocus: query => Boolean(query.state.data?.operatorMode),
    retry: false,
    queryFn: async (): Promise<AssistantConversationDetail> => {
      const response = await apiRequest("GET", `/api/assistant/conversations/${conversationId}`);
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
    queryFn: async (): Promise<AssistantExecutionPlan[]> => {
      const response = await apiRequest("GET", `/api/assistant/conversations/${encodeURIComponent(conversationId!)}/plans`);
      return unwrap<AssistantExecutionPlan[]>(await response.json());
    },
  });
}

export function useCreateAssistantConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: AssistantCreateConversationRequest | void): Promise<AssistantConversationDetail> => {
      const response = await apiRequest("POST", "/api/assistant/conversations", input ?? {});
      const conversation = unwrap<AssistantConversationDetail>(await response.json());
      if (input?.operatorMode && conversation.operatorMode !== input.operatorMode) throw new Error("The server did not confirm the requested operator mode.");
      return conversation;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: conversationsKey }),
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
    mutationFn: async ({ conversationId, message, context, signal, clientRequestId, attachmentIds }: {
      conversationId: string;
      message: string;
      context: AssistantContextEnvelope;
      signal?: AbortSignal;
      clientRequestId?: string;
      attachmentIds?: string[];
    }) => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${conversationId}/turns`, assistantTurnRequestBody(message, context, clientRequestId, attachmentIds), { signal });
      return response.json();
    },
    onSettled: (_result, _error, variables) => {
      queryClient.invalidateQueries({ queryKey: conversationsKey });
      queryClient.invalidateQueries({ queryKey: [...conversationsKey, variables.conversationId] });
    },
  });
}

/** Submits canonical PBV2 IDs to the server-bound pending order session. */
export function useSubmitAssistantOrderOptionSelections() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversationId, orderIntakeSessionId, expectedIntakeVersion, lineIndex, productId, pbv2TreeVersionId, selections, useRemainingDefaults, context }: {
      conversationId: string;
      orderIntakeSessionId: string;
      expectedIntakeVersion: string;
      lineIndex?: number;
      productId: string;
      pbv2TreeVersionId: string;
      selections: Array<{ nodeId: string; valueId: string }>;
      useRemainingDefaults: boolean;
      context: AssistantContextEnvelope;
    }) => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${encodeURIComponent(conversationId)}/order-option-selections/${encodeURIComponent(orderIntakeSessionId)}`, { expectedIntakeVersion, lineIndex, productId, pbv2TreeVersionId, selections, useRemainingDefaults, context });
      return response.json();
    },
    onSuccess: (_result, variables) => {
      queryClient.invalidateQueries({ queryKey: conversationsKey });
      queryClient.invalidateQueries({ queryKey: [...conversationsKey, variables.conversationId] });
    },
  });
}

/** The assistant turn body deliberately keeps all internal whitespace intact;
 * Markdown tables and CSV-style messages depend on their original newlines. */
export function assistantTurnRequestBody(message: string, context: AssistantContextEnvelope, clientRequestId?: string, attachmentIds: string[] = []) {
  if (message.length > ASSISTANT_MESSAGE_MAX_CONTENT_CHARS) throw new ApiRequestError(ASSISTANT_MESSAGE_TOO_LONG_MESSAGE, 400, "message_too_long", null);
  return { message, context, attachmentIds, ...(clientRequestId ? { clientRequestId } : {}) };
}

/** Selects an opaque candidate from a server-persisted report-resolution set.
 * No company ID, report arguments, or plan data ever crosses this boundary. */
export function useSelectAssistantReportResolution() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      resolutionId,
      candidateId,
      expectedVersion,
    }: {
      resolutionId: string;
      candidateId: string;
      expectedVersion: number;
    }): Promise<AssistantReportResolutionSelectionResponse> => {
      const response = await apiRequest("POST", `/api/assistant/report-resolutions/${encodeURIComponent(resolutionId)}/select`, {
        candidateId,
        expectedVersion,
      });
      return unwrap<AssistantReportResolutionSelectionResponse>(await response.json());
    },
    onSuccess: (_result, variables) => {
      queryClient.invalidateQueries({ queryKey: conversationsKey });
      // The route is conversation-scoped server-side, so broadly invalidating
      // assistant conversation details also covers refresh/reopen state.
      queryClient.invalidateQueries({ queryKey: ["/api/assistant/conversations"] });
    },
  });
}

export function useCancelAssistantReportResolution() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ resolutionId, expectedVersion }: { resolutionId: string; expectedVersion: number }) => {
      const response = await apiRequest("POST", `/api/assistant/report-resolutions/${encodeURIComponent(resolutionId)}/cancel`, { expectedVersion });
      return response.json();
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: conversationsKey }),
  });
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

/** Applies an opaque canonical Product Intent interaction. The browser sends
 * only the action ID (and an explicitly typed rename value when required). */
export function useCanonicalProductIntentInteraction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ conversationId, proposalId, action, actionId, newProductName }: { conversationId: string; proposalId: string; action: "accept_recommendation" | "dismiss_recommendation" | "apply_candidate"; actionId: string; newProductName?: string }) => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${encodeURIComponent(conversationId)}/product-intent-interactions`, { proposalId, action, actionId, ...(newProductName ? { newProductName } : {}) });
      return unwrap<{ card?: unknown; cards?: unknown[]; turnId?: string; navigation?: { href: string; abandon: boolean; cloneProductId?: string } }>(await response.json());
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: conversationsKey }); },
  });
}

/** Refresh the same persisted review after a choice, including version conflicts. */
export function useVendorPurchasingInteraction() {
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: async ({ conversationId, interaction }: { conversationId: string; interaction: VendorPurchasingInteraction; message: AssistantMessage; onContinuePreparation?: () => void }) => {
      const response = await apiRequest("POST", `/api/assistant/conversations/${encodeURIComponent(conversationId)}/vendor-purchasing-interactions`, interaction);
      return unwrap<{ cards: AssistantMessage["structuredCards"]; content: string }>(await response.json());
    },
    onSuccess: (result, { conversationId, message, interaction, onContinuePreparation }) => {
      // The endpoint revises the last message in place. Never replace a newer
      // message or revision delivered while this request was in flight.
      const key = [...conversationsKey, conversationId];
      const detail = queryClient.getQueryData<AssistantConversationDetail>(key);
      if (!detail || detail.messages.at(-1) !== message) return;
      queryClient.setQueryData<AssistantConversationDetail>(key, { ...detail, messages: [...detail.messages.slice(0, -1), { ...message, structuredCards: result.cards, content: result.content }] });
      const steps = result.cards.filter(card => card.kind === "missing_information" || card.kind === "action_proposal" || card.kind === "action_plan");
      const step = steps.length === 1 ? steps[0] : undefined;
      if (detail.status === "active" && step?.kind === "missing_information" && !step.plan
        && step.details?.reviewKind === "vendor_purchasing" && step.details.continuePreparation === true
        && step.details.reviewId === interaction.reviewId && step.details.sourceAttachmentId === interaction.sourceAttachmentId
        && step.details.expectedVersion === interaction.expectedVersion + 1) onContinuePreparation?.();
    },
    onSettled: (_data, _error, { conversationId }) => queryClient.invalidateQueries({ queryKey: [...conversationsKey, conversationId], exact: true }),
  });
}

/**
 * The only production confirmation UI path. It posts an opaque, server-issued
 * token to the plan-bound confirmation endpoint; chat text is never involved.
 */
export function useConfirmAssistantQuoteInternalNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      planId,
      expectedPlanVersion,
      confirmationToken,
      context,
    }: {
      planId: string;
      expectedPlanVersion: number;
      confirmationToken: string;
      context: AssistantContextEnvelope;
    }): Promise<{ plan?: unknown; result?: unknown }> => {
      const response = await apiRequest("POST", `/api/assistant/plans/${encodeURIComponent(planId)}/confirmations`, {
        expectedPlanVersion,
        confirmationToken,
        context,
      });
      return unwrap<{ plan?: unknown; result?: unknown }>(await response.json());
    },
    onSuccess: ({ plan, result }, { context }) => {
      if (result && plan && typeof plan === "object" && "action" in plan && isPurchasingCommand(plan.action)) {
        void queryClient.invalidateQueries({queryKey:["/api/purchase-orders"]});
      } else if (result && plan && typeof plan === "object" && "action" in plan && (plan.action === "fulfillment.adjust_physical_readiness" || plan.action === "production.complete_job" || plan.action === "production.intake_line_items")) {
        invalidateFulfillment(queryClient, context.entityType === "order" ? context.entityId ?? undefined : undefined);
      }
      queryClient.invalidateQueries({ queryKey: conversationsKey });
    },
  });
}
