import { isDeepStrictEqual } from "node:util";
import {
  ASSISTANT_OPERATOR_MAX_STEPS, cleanOperatorDecisionSchema, resolveAiOperatorMaxSteps,
  type AssistantOperatorDecisionProvider, type AssistantOperatorObservation, type AssistantOperatorRunResult,
  type AssistantOperatorRunInput, type AssistantOperatorToolExecutor,
} from "./operatorRuntime";
import { measureOperatorTool, recordFinalDecisionDuration, recordResponseParseFailure, recordToolEvidence } from "./operatorTurnMetrics";

/** One isolated turn. The gateway, not a model decision or a conversation, owns execution authority. */
export class CleanAssistantOperatorRuntime {
  constructor(
    private readonly provider: AssistantOperatorDecisionProvider,
    private readonly gateway: AssistantOperatorToolExecutor,
    private readonly maxSteps = resolveAiOperatorMaxSteps(),
  ) {}

  async run(input: AssistantOperatorRunInput): Promise<AssistantOperatorRunResult> {
    const { trustedContext, signal, taskId } = input;
    const observations: AssistantOperatorObservation[] = [];
    const released: AssistantOperatorObservation[] = [];
    const configuredMaxSteps = Number.isFinite(this.maxSteps) ? Math.min(ASSISTANT_OPERATOR_MAX_STEPS, Math.max(1, Math.floor(this.maxSteps))) : resolveAiOperatorMaxSteps();
    const diagnostics: AssistantOperatorRunResult["diagnostics"] = {
      configuredMaxSteps, stepsConsumed: 0, providerDecisionCount: 0, printersHeroToolDecisionCount: 0, continuationCount: 0, finalSynthesisUsed: false,
    };
    let safeWorkingSummary = input.initialWorkingSummary ?? null;
    const operationCatalog = await this.gateway.initialCatalog?.(trustedContext) ?? [];
    const preparations = new Set(operationCatalog.filter(op=>op.kind==='preparation').map(op=>op.id));
    const readOperationIds = new Set(operationCatalog.filter(op=>op.kind==='read').map(op=>op.id));
    const approved = input.approvedExecution ? [input.approvedExecution, ...(input.earlierApprovedExecutions ?? [])] : [];
    const alreadyApproved = (operation: unknown, args: unknown) =>
      approved.some(target => target.operation === operation && isDeepStrictEqual(target.input, args));
    let verificationReminderSent = false;
    const rejectedPreparations: {args:Record<string,unknown>; observation:Omit<AssistantOperatorObservation,'step'>}[] = [];
    const finish = (status: AssistantOperatorRunResult["status"], response: string, missingInformation: string[] = []): AssistantOperatorRunResult =>
      ({ status, response, missingInformation, observations, safeWorkingSummary, diagnostics });

    // A server-validated UI action may supply an authorized native read before
    // the first provider decision. The gateway remains the execution boundary.
    for (const call of input.initialCalls ?? []) {
      signal?.throwIfAborted();
      const execution = await this.gateway.execute({ ...call, context: trustedContext });
      const observation = { ...execution, step: 0, diagnosticToolName: execution.toolName, gatewayToolName: call.toolName, durationMs: 0 };
      observations.push(observation);
      const { presentation: _cards, pendingQuestion: _question, ...evidence } = observation;
      released.push(evidence);
    }

    for (let step = 1; ; step++) {
      signal?.throwIfAborted();
      const finalSynthesis = step > configuredMaxSteps;
      const toolCatalog = finalSynthesis ? [] : this.gateway.catalog({ ...trustedContext, analysisObservations: observations });
      diagnostics.stepsConsumed = Math.min(step, configuredMaxSteps);
      diagnostics.finalSynthesisUsed = finalSynthesis;
      diagnostics.providerDecisionCount++;
      const start = performance.now();
      let received: unknown;
      try {
        received = await this.provider.decide({
          goal: input.goal, taskId, correlationId: trustedContext.correlationId, signal, step, remainingSteps: Math.max(0, configuredMaxSteps - step), finalSynthesis,
          conversationMessages: input.conversationMessages, currentImages: input.currentImages,
          pageContext: trustedContext.context, activeAttachmentIds: trustedContext.activeAttachmentIds,
          priorReplyUnavailable: trustedContext.priorReplyUnavailable,
          afterApprovedExecution: Boolean(input.approvedExecution),
          readOnly: trustedContext.readOnly,
          shopInstructions: input.shopInstructions,
          trustedObservations: trustedContext.task?.trustedObservations?.slice(-12),
          operationCatalog: step === 1 ? operationCatalog : undefined, readOperationIds,
          toolCatalog, observations: released.slice(), safeWorkingSummary,
          onTerminalFailure: failure => { diagnostics.decisionFailure = failure; },
        });
      } catch {
        signal?.throwIfAborted();
        diagnostics.terminalFailure = "operator_decision_unavailable";
        return finish("failed", "The assistant could not obtain a provider response.");
      }
      signal?.throwIfAborted();
      const parsed = cleanOperatorDecisionSchema.safeParse(received);
      if (!parsed.success) {
        recordResponseParseFailure();
        diagnostics.terminalFailure = "operator_decision_schema_rejected";
        return finish("failed", "The provider returned an invalid decision. No tool ran for that decision.");
      }
      const decision = parsed.data;
      console.info("[AI_OPERATOR_TRACE]", { stage: "model_driven_decision", taskId, correlationId: trustedContext.correlationId, step, kind: decision.kind });
      if (decision.kind === "fail") {
        diagnostics.terminalFailure = "operator_fail_decision";
        diagnostics.providerDecisionShape = decision.providerDecisionShape;
        if (diagnostics.decisionFailure?.kind !== "truncated_output") return finish("failed", decision.response);
        const checks = observations.flatMap(observation => {
          if (observation.toolName !== "products.preview_draft_pricing" || observation.status !== "succeeded") return [];
          const data = observation.result?.data as {cases?:{label:string;totalCents:number}[]; totalPrice?:number} | undefined;
          if (data?.cases) return data.cases.map(item => item.label + " $" + (item.totalCents/100).toFixed(2));
          return data?.totalPrice != null ? ["Pricing preview $" + data.totalPrice.toFixed(2)] : [];
        }).slice(0,20);
        return finish("failed",decision.response + (checks.length ? " Completed calculator checks: "+checks.join("; ")+".":"") +
          " Remaining checks and any unprepared review are still pending. Support reference: " + trustedContext.correlationId + ".");
      }
      safeWorkingSummary = decision.workingSummary ?? safeWorkingSummary;
      if (decision.kind === "complete") {
        if (input.approvedExecution && !observations.some(item => item.gatewayToolName === "application.dispatch"
          && readOperationIds.has(item.toolName) && ["succeeded", "not_found"].includes(item.status))) {
          if (!finalSynthesis && readOperationIds.size > 0 && !verificationReminderSent) {
            verificationReminderSent = true;
            released.push({ step, toolName: "approved_execution_verification", status: "rejected",
              warning: "Completion needs a fresh read of the relevant record. Read it now, or explain exactly why you cannot finish." });
            continue;
          }
          return finish("step_limit", "The approved action result is saved. I could not verify the resulting records or confirm that your full request is complete.");
        }
        recordFinalDecisionDuration(start);
        return finish("completed", decision.response);
      }
      if (finalSynthesis) return finish("step_limit", "The assistant reached its step limit before completing the request.");
      if (decision.kind === "ask_user") return { ...finish("awaiting_input", decision.question, decision.missingInformation), clarification: decision.clarification?.kind ?? null };
      if (decision.kind === "continue") { diagnostics.continuationCount++; continue; }

      // Validate the whole batch before touching the gateway. An unoffered name must never be dispatched.
      if (decision.calls.some(call => !toolCatalog.some(tool => tool.name === call.toolName))) {
        diagnostics.terminalFailure = "operator_decision_schema_rejected";
        return finish("failed", "The provider selected an unavailable tool. No tool ran for that decision.");
      }
      diagnostics.printersHeroToolDecisionCount++;
      for (const call of decision.calls) {
        signal?.throwIfAborted();
        const executionStarted = performance.now();
        let execution: Omit<AssistantOperatorObservation, "step">;
        try {
          const preparing = call.toolName==='application.dispatch' && preparations.has(String(call.arguments.operation));
          const prior=preparing && rejectedPreparations.find(item=>isDeepStrictEqual(item.args,call.arguments));
          if (preparing && alreadyApproved(call.arguments.operation, call.arguments.arguments)) {
            execution = { toolName: String(call.arguments.operation), status: "rejected",
              warning: "This exact action already has a saved result. Read the current records and prepare only a different remaining action." };
          } else if(prior) {
            execution={...prior.observation,warning:'Identical preparation already rejected. Correct the inputs or obtain new evidence. '+(prior.observation.warning ?? '')};
          } else {
            execution = await measureOperatorTool(() => this.gateway.execute({ ...call, context: { ...trustedContext, analysisObservations: observations.slice() } }));
            if(preparing && execution.status==='rejected') rejectedPreparations.push({args:call.arguments,observation:execution});
            if(call.toolName==='application.dispatch' && !preparing && execution.status==='succeeded') rejectedPreparations.length=0;
          }
        } catch {
          signal?.throwIfAborted();
          execution = { toolName: call.toolName, status: "failed", warning: "The requested capability was unavailable." };
        }
        const proposed = execution.presentation?.cards.find(card => card.kind === "action_proposal");
        if (proposed?.kind === "action_proposal" &&
          alreadyApproved(proposed.plan?.operation, (proposed.plan?.snapshot as { input?: unknown } | undefined)?.input)) {
          execution = { toolName: execution.toolName, status: "rejected",
            warning: "This exact action already has a saved result. Verify it and propose only remaining work." };
        }
        signal?.throwIfAborted();
        const observation = { ...execution, step, diagnosticToolName: execution.toolName, gatewayToolName: call.toolName, durationMs: Math.round(performance.now() - executionStarted) };
        observations.push(observation);
        recordToolEvidence(observation.result?.data, false);
        console.info("[AI_OPERATOR_TRACE]", { stage: "observation_returned", taskId, correlationId: trustedContext.correlationId, step, gateway: call.toolName, toolName: execution.toolName, status: observation.status });
        // A turn has only one human confirmation control. Never prepare competing proposals in a batch.
        const review = observation.presentation?.cards.find(card => card.kind === "action_proposal" || card.kind === "action_plan");
        if (review && "summary" in review) return finish("completed", review.summary);
        const { presentation: _cards, pendingQuestion: _legacyQuestion, ...evidence } = observation;
        released.push(evidence);
      }
    }
  }
}
