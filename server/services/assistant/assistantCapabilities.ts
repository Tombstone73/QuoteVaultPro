import { DrizzleAiFoundationRepository, type AiFoundationRepository } from "../../storage/aiFoundation.repo";
import type { AssistantCapabilityResolver } from "./assistantService";
import { aiProviderResolver } from "../ai/aiProviderResolver";
import type { StaffOperationActor, StaffOperationRegistry } from '../../operations';

export async function getAssistantCapabilityProjection(actor: StaffOperationActor, staffOperations?: StaffOperationRegistry) {
  const { createCleanCapabilityGateway } = await import('./cleanCapabilityGateway');
  const { entries } = await createCleanCapabilityGateway({ vision: false, staffOperations }).listAuthorized(actor);
  return { readTools: entries.filter(op => op.kind === 'read').map(op => op.name),
    preparationTools: entries.filter(op => op.kind === 'preparation').map(op => op.name) };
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
