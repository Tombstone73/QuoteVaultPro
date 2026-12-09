import { DrizzleAssistantExecutionRepository } from "../../../storage/assistantExecution.repo";
import { DrizzleCompositeAssistantExecutionRepository } from "../../../storage/compositeAssistantExecution.repo";
import { CompositeExecutionPlanningService } from "./compositeExecutionPlanningService";
import { ExecutionPlanningService } from "./executionPlanningService";
import { createQuoteInternalNoteExecutionCommand } from "./quoteInternalNoteExecutionCommand";
import { quoteInternalNotesService } from "../../quoteInternalNotesService";
import { OrganizationAssistantCapabilityResolver } from "../assistantCapabilities";

export function createQuoteInternalNoteCompositeExecutionService() {
  const childPlans = new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), {
    get: (name) => name === "quotes.add_internal_note" ? createQuoteInternalNoteExecutionCommand(quoteInternalNotesService) : undefined,
    list: () => [createQuoteInternalNoteExecutionCommand(quoteInternalNotesService)],
  }, { allowProductionExecution: true, enablement: new OrganizationAssistantCapabilityResolver() });
  return new CompositeExecutionPlanningService(new DrizzleCompositeAssistantExecutionRepository(), childPlans);
}
