import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import { readInputJsonSchema } from "./readToolDescriptor";
import { productionOperationsService, productionIntakeRequestSchema, productionIntakeReceiptSchema } from "./productionOperationsService";
import { reviewedProductionIntakePreviewSchema } from "../productionScheduling";

const operation = "production.intake_line_items";
const requiredPermissions = ["assistant.internal_staff", "assistant.production.intake_line_items"];
const evidence = reviewedProductionIntakePreviewSchema.omit({ input: true, fingerprint: true });

function knownOrders(ctx: AssistantOperatorTrustedContext) {
  const records = [...(ctx.task?.displayedOrderGroup?.records ?? [])];
  for (const observation of ctx.analysisObservations ?? []) {
    if (observation.toolName !== "orders.search" || observation.status !== "succeeded") continue;
    for (const ref of observation.result?.provenance?.sourceLinks ?? []) {
      if (ref.entityType === "order" && ref.entityId) records.push({ orderId: ref.entityId, orderNumber: ref.label });
    }
  }
  return records;
}

// Preparation binding only. The gateway exposes the command name, not a new model function.
export function productionIntakeBinding(prepare = productionOperationsService.prepareIntake.bind(productionOperationsService)): AssistantOperatorSemanticTool {
  return {
    name: operation,
    description: "Review native production intake for explicit lines of one resolved order. Resolve the order and line selection first. Report each reviewed destination or blocker; only human GO schedules. A review is not a job. Do not guess lines, routes or overrides.",
    inputSchema: readInputJsonSchema(productionIntakeRequestSchema),
    action: { operation, nativeService: "scheduleOrderLineItemsForProduction", input: productionIntakeRequestSchema,
      preview: evidence, result: productionIntakeReceiptSchema, entityType: "order", requiredPermissions,
      sideEffects: ["GO schedules selected lines through PH, creating or reusing jobs and recording native workflow and timeline changes. Lines can succeed or fail independently. Configured order status effects may follow."],
      overrides: null, validation: "PH rechecks the reviewed targets, ownership, destinations, proof and applicable credit gates. Held lines require explicit native resume. No route or hold override is supported here.",
      contextAvailable: ctx => ctx.context.entityType === "order" || ctx.context.route === "/orders" || knownOrders(ctx).length > 0 },
    async execute({ arguments: raw, context }) {
      const reject = (warning: string) => ({ status: "rejected" as const, failureCategory: "business_validation" as const, warning });
      if (!requiredPermissions.every(p => context.permissions.includes(p))) return { status: "permission_denied", warning: "Production intake permission is required." };
      const parsed = productionIntakeRequestSchema.safeParse(raw);
      if (!parsed.success) return reject("Identify one order and its intended line items before reviewing intake.");
      const { orderId } = parsed.data;
      const records = knownOrders(context);
      const onOrder = context.context.entityType === "order" && context.context.entityId === orderId && context.context.route === `/orders/${orderId}`;
      const reference = /(?:\border\s+#?|#|\b(?=ord-))([\w-]*\d[\w-]*)\b/ig;
      const ordinals: number[] = [];
      const orderText = context.goal.replace(/\blines?\s+#?\d+(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#?\d+)*\b/gi, selection => {
        ordinals.push(...Array.from(selection.matchAll(/\d+/g), match => Number(match[0])));
        return " ";
      });
      if (ordinals.length) {
        const displayed = context.context.displayedOrderLineIds;
        if (!onOrder || !displayed || ordinals.length !== parsed.data.lineItemIds.length ||
          ordinals.some((ordinal, i) => displayed[ordinal - 1] !== parsed.data.lineItemIds[i])) return reject("Verify the selected line numbers against the open order before inspecting intake.");
      }
      const mentions = Array.from(orderText.matchAll(reference), match => match[1].toLowerCase());
      const matches = (display: string) => mentions.includes(display.toLowerCase()) || mentions.includes(display.replace(/^ord-/i, "").toLowerCase());
      const currentOnly = onOrder && /\b(?:this|current|open) order\b/i.test(orderText) && !/\b(?:other|first|second|third|last|previous|next|orders)\b|\d/i.test(orderText);
      if (mentions.length ? mentions.length !== 1 || new Set(records.filter(r => matches(r.orderNumber)).map(r => r.orderId)).size !== 1 || !records.some(r => r.orderId === orderId && matches(r.orderNumber)) : !currentOnly) return reject("Look up the requested order number and select one unambiguous order before inspecting intake.");
      try {
        const instruction = context.goal.trim().replace(/[’]/g, "'");
        const requested = /^(?:(?:please|can you|could you|would you)\s+)*(?:get|put|send|schedule|route|start|move)\b/i.test(instruction) && /\bproduction\b/i.test(instruction) && !/\b(?:not|don't|never|if|unless|after|before|then|override|skip|orders|ship|box|complete)\b/i.test(instruction);
        const { input: _scope, fingerprint: _fingerprint, proposal, ...facts } = await prepare({ ...parsed.data, organizationId: context.scope.organizationId, userId: context.scope.userId, conversationId: context.conversationId, reviewOnly: !requested });
        const data = evidence.parse(facts);
        if (!proposal || !requested) return { status: "succeeded", result: { status: "succeeded", data, warning: "No executable review was issued. No jobs were scheduled." } };
        return { status: "succeeded", result: { status: "succeeded", data: { ...data, response: proposal.summary } }, presentation: { cards: [{ kind: "action_proposal", title: "Review production intake", summary: proposal.summary, details: { parameters: proposal.reviewedLines.map((value, index) => ({ label: `Selection ${index + 1}`, value })) }, sourceLinks: proposal.sourceLinks, plan: { action: operation, productionIntakeSessionId: proposal.productionIntakeSessionId, proposalFingerprint: proposal.proposalFingerprint } }] } };
      } catch {
        return reject("PrintersHero could not inspect the selected order lines. Verify the order and line selection. Nothing was submitted.");
      }
    },
  };
}
