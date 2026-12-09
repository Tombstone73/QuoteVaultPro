import { randomUUID } from "node:crypto";
import type { AssistantContextEnvelope } from "@shared/assistantContracts";
import { investigationSurface, mcpInvestigationAccess } from "./investigationSurface";
import { resolveAssistantActorAuthority } from "../assistant/actorAuthorityResolver";
import { createStage2AssistantToolAdapters } from "../assistant/assistantToolAdapters";
import { canonicalCapabilityRegistry } from "../assistant/canonicalCapabilityRegistry";
import { AssistantOrchestrationService } from "../assistant/orchestration";
import { readInputJsonSchema } from "../assistant/readToolDescriptor";
import { createAssistantToolRegistry, isAuthorizedForAssistantTool, type AssistantToolAdapters } from "../assistant/toolRegistry";
import type { StaffOperationRegistry } from '../../operations';
import { vendorProfile, purchaseOrderProfile } from '../purchasing/detailViews';

export type McpReadActor = { userId: string; email: string | null; organizationId: string; organizationRole: unknown };

const externalReads = new Set(["production.list_jobs", "search.global", ...Object.keys(investigationSurface), "quotes.search", "quotes.get_detail", "customers.get_summary", "orders.get_summary", "orders.search", "products.get_summary", "products.get_pricing", "reports.operational_summary", "production.get_queue_summary", "operations.get_attention_summary", "orders.get_due_summary", "production.get_completed_jobs", "analytics.resolve_customer", "analytics.customer_product_sales", "analytics.customer_uninvoiced_orders", "analytics.invoice_activity", "analytics.invoice_filter_total", "analytics.customer_balance", "vendors.search", "vendors.get", "purchase_orders.search", "purchase_orders.get"]);

/** The canonical read registry supplies the contract, handler, and permission policy. */
export function createMcpAssistantReadBridge(adapters: AssistantToolAdapters = createStage2AssistantToolAdapters(), staff?: StaffOperationRegistry) {
  if (staff) {
    adapters = { ...adapters };
    for (const [name, profile] of [['vendors.get', vendorProfile], ['purchase_orders.get', purchaseOrderProfile]] as const) {
      delete adapters[name];
      if (!staff.implementsRead(profile)) continue;
      adapters[name] = { async execute(raw, context) {
        const data = await staff.read(profile.id, { ...context.scope, organizationRole: context.actor.organizationRole ?? null, permissions: context.permissions }, raw);
        if (data == null) return { status: 'not_found', data: null };
        return { status: 'succeeded', data, provenance: { freshness: { capturedAt: new Date().toISOString() },
          sourceLinks: [profile.recordLink!(data)] } };
      } };
    }
  }
  const tools = createAssistantToolRegistry(adapters);
  const orchestration = new AssistantOrchestrationService(adapters);
  const capabilities = canonicalCapabilityRegistry.filter((item) => item.mode === "read" && item.source === "read_tool" && item.aiEligibility === "eligible");

  function available(actor: McpReadActor) {
    const authority = resolveAssistantActorAuthority({ actorUserId: actor.userId, organizationId: actor.organizationId,
      organizationRole: actor.organizationRole, authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
    if (authority.status !== "resolved") return [];
    return capabilities.flatMap((capability) => {
      const tool = tools.get(capability.sourceId as never);
      if (!tool?.adapter || !externalReads.has(tool.name) || !tool.readOnly || tool.requiredContext.includes("page_context") ||
          !isAuthorizedForAssistantTool(tool.requiredPermission, { permissions: authority.grants })) return [];
      const surface = investigationSurface[tool.name];
      return [{ capability, tool: surface ? { ...tool, description: surface.description, providerInputSchema: surface.inputSchema } : tool }];
    });
  }

  return {
    discover(actor: McpReadActor, query = "", offset = 0, limit = 20) {
      const terms = query.trim().toLowerCase().split(/[\s._/-]+/).filter(Boolean);
      const matches = available(actor).filter(({ capability, tool }) => {
        const text = `${capability.id} ${capability.domain} ${tool.name} ${tool.description}`.toLowerCase();
        return terms.every((term) => text.includes(term));
      });
      return { capabilities: matches.slice(offset, offset + limit).map(({ capability, tool }) => ({
        id: capability.id, domain: capability.domain, name: tool.name, description: tool.description,
        inputSchema: tool.providerInputSchema ?? readInputJsonSchema(tool.inputSchema),
        maxResults: tool.maxResults, dataClassification: tool.dataClassification,
      })), total: matches.length, nextOffset: offset + limit < matches.length ? offset + limit : null,
      resourceTypes: mcpInvestigationAccess.resourceTypes,
      notice: "Discovery covers registered native read capabilities. Other PH page reads require a canonical read contract before MCP access." };
    },
    async read(actor: McpReadActor, name: string, args: Record<string, unknown>) {
      if (!available(actor).some(({ tool }) => tool.name === name)) return { status: "rejected", warning: "Read capability unavailable." };
      const surface = investigationSurface[name];
      if (surface && !surface.selectors.safeParse(args).success) return { status: "rejected", warning: "Unsupported investigation selector." };
      const context: AssistantContextEnvelope = { contextVersion: "v1", route: "/", pageTitle: "MCP read session",
        selectedRecordIds: [], activeFilters: [], capturedAt: new Date().toISOString(), unsavedChanges: false };
      const authority = resolveAssistantActorAuthority({ actorUserId: actor.userId, organizationId: actor.organizationId,
        organizationRole: actor.organizationRole, authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
      const execution = await orchestration.executeTool(name, args, {
        scope: { organizationId: actor.organizationId, userId: actor.userId }, actor: { userId: actor.userId, email: actor.email, organizationRole: typeof actor.organizationRole === 'string' ? actor.organizationRole : null },
        permissions: authority.grants, investigationAccess: mcpInvestigationAccess, context, correlationId: randomUUID(),
      });
      return execution.result ? { status: execution.status, result: execution.result } : {
        status: execution.status, warning: execution.warning ?? "Read could not be completed.",
      };
    },
  };
}
