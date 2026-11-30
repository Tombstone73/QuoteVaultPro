import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import { readInputJsonSchema } from "./readToolDescriptor";
import { productionOperationsService, productionIntakeRequestSchema } from "./productionOperationsService";
import { reviewedProductionIntakePreviewSchema } from "../productionScheduling";
import { z } from "zod";

const operation = "production.intake_line_items";
const requiredPermissions = ["assistant.internal_staff", "assistant.production.intake_line_items"];
const evidence = reviewedProductionIntakePreviewSchema.omit({ input: true, fingerprint: true }).extend({ executable: z.literal(false) });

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
    description: "Inspect native scheduling candidates for explicit lines of ONE resolved order. This is inspection only: report candidate routes, native blockers and unknown effects; direct the operator to the staff scheduling screen. No GO or job creation. Use scoped order lookup and line details first. Do not guess selections or supply a station or override.",
    inputSchema: readInputJsonSchema(productionIntakeRequestSchema),
    action: { operation, inspectionOnly: true, nativeService: "previewReviewedProductionIntake", input: productionIntakeRequestSchema,
      preview: evidence, result: evidence, entityType: "order", requiredPermissions,
      sideEffects: ["Read only. No proposal, job, event or confirmation is created."],
      overrides: null, validation: "PH inspects one order and the selected lines. Candidate routes and gate evidence do not certify effects. GO is unavailable.",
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
        const { input: _scope, fingerprint: _fingerprint, ...facts } = await prepare({ ...parsed.data, organizationId: context.scope.organizationId, userId: context.scope.userId, conversationId: context.conversationId });
        return { status: "succeeded", result: { status: "succeeded", data: evidence.parse({ ...facts, executable: false }), warning: "Inspection only. No jobs were scheduled. Use the order's Send Selected to Production action to schedule through PrintersHero." } };
      } catch {
        return reject("PrintersHero could not inspect the selected order lines. Verify the order and line selection. Nothing was submitted.");
      }
    },
  };
}
