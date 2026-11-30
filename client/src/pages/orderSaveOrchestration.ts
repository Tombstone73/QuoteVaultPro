/**
 * Save Order orchestration.
 *
 * Save Order is the "save all dirty work on this page" action. It persists, in
 * strict order:
 *   1. check any Customer ownership change before writes
 *   2. the open dirty line item
 *   3. order-level field edits
 *
 * A required review stops both writes. A line-item failure stops the header save.
 */

export function changedOrderCustomerId(persistedCustomerId: string | null | undefined, proposedCustomerId: unknown): string | null {
  return typeof proposedCustomerId === "string" && proposedCustomerId !== "" && proposedCustomerId !== persistedCustomerId
    ? proposedCustomerId : null;
}

export function withoutOrderOwnershipDraft<T extends { customerId?: unknown; contactId?: unknown }>(draft: T) {
  const { customerId: _customerId, contactId: _contactId, ...otherEdits } = draft;
  return otherEdits;
}

export type OrderSaveStepResult = { ok: boolean; error?: string; customerReviewRequired?: true };
export type OrderSaveStep = () => Promise<OrderSaveStepResult>;

export type OrchestrateOrderSaveResult =
  | { ok: true }
  | { ok: false; failedStep: "preflight" | "lineItem" | "order"; error?: string; customerReviewRequired?: true };

export async function orchestrateOrderSave(input: {
  checkCustomerChange?: OrderSaveStep;
  hasDirtyLineItem: boolean;
  saveDirtyLineItem: OrderSaveStep;
  hasOrderLevelChanges: boolean;
  saveOrderLevelChanges: OrderSaveStep;
}): Promise<OrchestrateOrderSaveResult> {
  const { hasDirtyLineItem, saveDirtyLineItem, hasOrderLevelChanges, saveOrderLevelChanges } = input;

  const preflight = await input.checkCustomerChange?.();
  if (preflight && !preflight.ok) return { ...preflight, ok: false, failedStep: "preflight" };

  // Save the open dirty line item before the header for normal saves.
  if (hasDirtyLineItem) {
    const result = await saveDirtyLineItem();
    if (!result.ok) {
      // Abort: do not touch order-level fields, keep all dirty state.
      return { ok: false, failedStep: "lineItem", error: result.error };
    }
  }

  // Save the header only after the line item succeeded.
  if (hasOrderLevelChanges) {
    const result = await saveOrderLevelChanges();
    if (!result.ok) {
      return { ...result, ok: false, failedStep: "order" };
    }
  }

  return { ok: true };
}
