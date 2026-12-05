import { DrizzleAiFoundationRepository, type AiFoundationRepository } from "../../storage/aiFoundation.repo";
import type { AssistantCapabilityResolver } from "./assistantService";
import { aiProviderResolver } from "../ai/aiProviderResolver";
export async function getAssistantCapabilityProjection(permissions: readonly string[]) {
  const readTools: string[] = [], preparationTools: string[] = [];
  if (permissions.includes("assistant.internal_staff")) {
    const { assistantToolRegistry, isAuthorizedForAssistantTool } = await import("./toolRegistry");
    const { createOperatorCapabilityBindings } = await import("./operatorCapabilityBindings");
    for (const def of Array.from(assistantToolRegistry.values())) {
      if (isAuthorizedForAssistantTool(def.requiredPermission, { permissions })) readTools.push(def.name);
    }
    // Vision changes attachment arguments, not the available operation names.
    for (const binding of createOperatorCapabilityBindings({ vision: false })) {
      if (binding.permits(permissions)) (binding.kind === "read" ? readTools : preparationTools).push(binding.tool.name);
    }
  }
  return { readTools, preparationTools };
}

/**
 * The organization switch is the master kill switch. Stage 2 additionally
 * checks the dedicated assistant feature and only advertises business tools
 * when an OpenAI-compatible provider can be resolved server-side.
 */
export class OrganizationAssistantCapabilityResolver implements AssistantCapabilityResolver {
  constructor(private readonly aiSettings: AiFoundationRepository = new DrizzleAiFoundationRepository()) {}

  async isEnabled(organizationId: string): Promise<boolean> {
    const settings = await this.aiSettings.getSettings(organizationId);
    return Boolean(settings?.isEnabled && settings?.assistantEnabled);
  }

  async getCapabilities(organizationId: string) {
    const enabled = await this.isEnabled(organizationId);
    if (!enabled) {
      return { enabled: false, toolsEnabled: false, providerConfigured: false, externalResearchEnabled: false, unavailableReason: "The assistant is disabled for this organization." };
    }
    try {
      const provider = await aiProviderResolver.resolveProvider({ orgId: organizationId, feature: "assistant" });
      const toolsEnabled = Boolean(provider.enabled && provider.endpoint && provider.apiKey && provider.model
        && (provider.provider === "openai" || provider.provider === "openai_compatible"));
      return {
        enabled: true,
        toolsEnabled,
        providerConfigured: toolsEnabled,
        externalResearchEnabled: false,
        unavailableReason: toolsEnabled ? null : "Business questions are unavailable until a compatible AI provider is configured.",
      };
    } catch {
      return { enabled: true, toolsEnabled: false, providerConfigured: false, externalResearchEnabled: false, unavailableReason: "Business questions are unavailable until AI configuration is complete." };
    }
  }
}
