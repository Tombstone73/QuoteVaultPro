import { FulfillmentService, fulfillmentServiceV2 } from "./service";
import type { StaffOperationTransaction } from '../../operations';
import type { db } from '../../db';

/**
 * Named application boundary for fulfillment mutations.  FulfillmentService
 * remains the lifecycle/eligibility/audit owner; UI and Assistant adapters use
 * this façade instead of carrying their own workflow logic.
 */
export class CanonicalFulfillmentOperations {
  previewAdministrativeReopen(...args: Parameters<typeof fulfillmentServiceV2.previewAdministrativeReopen>) { return fulfillmentServiceV2.previewAdministrativeReopen(...args); }
  previewVoidDraft(...args: Parameters<typeof fulfillmentServiceV2.previewVoidDraft>) { return fulfillmentServiceV2.previewVoidDraft(...args); }
  previewBox(...args: Parameters<typeof fulfillmentServiceV2.previewBox>) { return fulfillmentServiceV2.previewBox(...args); }
  previewPacking(...args: Parameters<typeof fulfillmentServiceV2.previewPacking>) { return fulfillmentServiceV2.previewPacking(...args); }
  previewHandoff(...args: Parameters<typeof fulfillmentServiceV2.previewHandoff>) { return fulfillmentServiceV2.previewHandoff(...args); }
  previewReversal(...args: Parameters<typeof fulfillmentServiceV2.previewReversal>) { return fulfillmentServiceV2.previewReversal(...args); }
  previewReadiness(...args: Parameters<typeof fulfillmentServiceV2.previewReadiness>) { return fulfillmentServiceV2.previewReadiness(...args); }
  previewChecklist(...args: Parameters<typeof fulfillmentServiceV2.previewChecklist>) { return fulfillmentServiceV2.previewChecklist(...args); }
  previewPackageTracking(...args: Parameters<typeof fulfillmentServiceV2.previewPackageTracking>) { return fulfillmentServiceV2.previewPackageTracking(...args); }
  pickupArchiveEvidence(...args: Parameters<typeof fulfillmentServiceV2.pickupArchiveEvidence>) { return fulfillmentServiceV2.pickupArchiveEvidence(...args); }
  inTransaction(tx: StaffOperationTransaction) { return new FulfillmentService({ dbInstance: tx as unknown as typeof db, postCommitOwner: fulfillmentServiceV2 }); }
  previewDispatch(...args: Parameters<typeof fulfillmentServiceV2.previewDispatch>) { return fulfillmentServiceV2.previewDispatch(...args); }
  getEligiblePickupOrder(...args: Parameters<typeof fulfillmentServiceV2.getEligiblePickupOrder>) { return fulfillmentServiceV2.getEligiblePickupOrder(...args); }
  previewShipmentDraft(...args: Parameters<typeof fulfillmentServiceV2.previewShipmentDraft>) { return fulfillmentServiceV2.previewShipmentDraft(...args); }
  getBulkOrderContext(...args: Parameters<typeof fulfillmentServiceV2.getBulkOrderContext>) { return fulfillmentServiceV2.getBulkOrderContext(...args); }
  getDeliveryProgress(...args: Parameters<typeof fulfillmentServiceV2.getDeliveryProgress>) { return fulfillmentServiceV2.getDeliveryProgress(...args); }
  recordDelivery(...args: Parameters<typeof fulfillmentServiceV2.recordDelivery>) { return fulfillmentServiceV2.recordDelivery(...args); }
  archiveCompleted(...args: Parameters<typeof fulfillmentServiceV2.archiveCompleted>) { return fulfillmentServiceV2.archiveCompleted(...args); }
  getShipmentCustomerAddressTarget(...args: Parameters<typeof fulfillmentServiceV2.getShipmentCustomerAddressTarget>) { return fulfillmentServiceV2.getShipmentCustomerAddressTarget(...args); }
  saveShipmentDestinationToCustomer(...args: Parameters<typeof fulfillmentServiceV2.saveShipmentDestinationToCustomer>) { return fulfillmentServiceV2.saveShipmentDestinationToCustomer(...args); }
  completeProductionFromFulfillment(...args: Parameters<typeof fulfillmentServiceV2.completeProductionFromFulfillment>) { return fulfillmentServiceV2.completeProductionFromFulfillment(...args); }
  previewProductionOverride(...args: Parameters<typeof fulfillmentServiceV2.previewProductionOverride>) { return fulfillmentServiceV2.previewProductionOverride(...args); }
  completeSelectedProduction(...args: Parameters<typeof fulfillmentServiceV2.completeSelectedProduction>) { return fulfillmentServiceV2.completeSelectedProduction(...args); }
  reopenAdministrativeFulfillment(...args: Parameters<typeof fulfillmentServiceV2.reopenAdministrativeFulfillment>) { return fulfillmentServiceV2.reopenAdministrativeFulfillment(...args); }
  listQueue(...args: Parameters<typeof fulfillmentServiceV2.listQueue>) { return fulfillmentServiceV2.listQueue(...args); }
  getOrderDetail(...args: Parameters<typeof fulfillmentServiceV2.getOrderDetail>) { return fulfillmentServiceV2.getOrderDetail(...args); }
  assertFulfillmentMethodChangeAllowed(...args: Parameters<typeof fulfillmentServiceV2.assertFulfillmentMethodChangeAllowed>) { return fulfillmentServiceV2.assertFulfillmentMethodChangeAllowed(...args); }
  changeFulfillmentMethod(...args: Parameters<typeof fulfillmentServiceV2.changeFulfillmentMethod>) { return fulfillmentServiceV2.changeFulfillmentMethod(...args); }
  markOrderReady(...args: Parameters<typeof fulfillmentServiceV2.markOrderReady>) { return fulfillmentServiceV2.markOrderReady(...args); }
  markOrderReadyForPickup(...args: Parameters<typeof fulfillmentServiceV2.markOrderReadyForPickup>) { return fulfillmentServiceV2.markOrderReadyForPickup(...args); }
  unreadyOrder(...args: Parameters<typeof fulfillmentServiceV2.unreadyOrder>) { return fulfillmentServiceV2.unreadyOrder(...args); }
  adjustReadyQuantities(...args: Parameters<typeof fulfillmentServiceV2.adjustReadyQuantities>) { return fulfillmentServiceV2.adjustReadyQuantities(...args); }
  updateChecklistItem(...args: Parameters<typeof fulfillmentServiceV2.updateChecklistItem>) { return fulfillmentServiceV2.updateChecklistItem(...args); }
  updatePickupHistoryNote(...args: Parameters<typeof fulfillmentServiceV2.updatePickupHistoryNote>) { return fulfillmentServiceV2.updatePickupHistoryNote(...args); }
  updatePickupDetails(...args: Parameters<typeof fulfillmentServiceV2.updatePickupDetails>) { return fulfillmentServiceV2.updatePickupDetails(...args); }
  addOrderNote(...args: Parameters<typeof fulfillmentServiceV2.addOrderNote>) { return fulfillmentServiceV2.addOrderNote(...args); }
  createShipment(...args: Parameters<typeof fulfillmentServiceV2.createShipment>) { return fulfillmentServiceV2.createShipment(...args); }
  getShipment(...args: Parameters<typeof fulfillmentServiceV2.getShipment>) { return fulfillmentServiceV2.getShipment(...args); }
  getCurrentOrderDestination(...args: Parameters<typeof fulfillmentServiceV2.getCurrentOrderDestination>) { return fulfillmentServiceV2.getCurrentOrderDestination(...args); }
  getShipmentDocument(...args: Parameters<typeof fulfillmentServiceV2.getShipmentDocument>) { return fulfillmentServiceV2.getShipmentDocument(...args); }
  patchShipment(...args: Parameters<typeof fulfillmentServiceV2.patchShipment>) { return fulfillmentServiceV2.patchShipment(...args); }
  createShipmentPackage(...args: Parameters<typeof fulfillmentServiceV2.createShipmentPackage>) { return fulfillmentServiceV2.createShipmentPackage(...args); }
  deleteShipmentPackage(...args: Parameters<typeof fulfillmentServiceV2.deleteShipmentPackage>) { return fulfillmentServiceV2.deleteShipmentPackage(...args); }
  markShipmentShipped(...args: Parameters<typeof fulfillmentServiceV2.markShipmentShipped>) { return fulfillmentServiceV2.markShipmentShipped(...args); }
  voidShipment(...args: Parameters<typeof fulfillmentServiceV2.voidShipment>) { return fulfillmentServiceV2.voidShipment(...args); }
  reverseTerminalFulfillment(...args: Parameters<typeof fulfillmentServiceV2.reverseTerminalFulfillment>) { return fulfillmentServiceV2.reverseTerminalFulfillment(...args); }
  getShipmentRepackAvailability(...args: Parameters<typeof fulfillmentServiceV2.getShipmentRepackAvailability>) { return fulfillmentServiceV2.getShipmentRepackAvailability(...args); }
  reopenShipmentForShipping(...args: Parameters<typeof fulfillmentServiceV2.reopenShipmentForShipping>) { return fulfillmentServiceV2.reopenShipmentForShipping(...args); }
  savePackageTracking(...args: Parameters<typeof fulfillmentServiceV2.savePackageTracking>) { return fulfillmentServiceV2.savePackageTracking(...args); }
  createOrGetPickupTicket(...args: Parameters<typeof fulfillmentServiceV2.createOrGetPickupTicket>) { return fulfillmentServiceV2.createOrGetPickupTicket(...args); }
  markPickupReady(...args: Parameters<typeof fulfillmentServiceV2.markPickupReady>) { return fulfillmentServiceV2.markPickupReady(...args); }
  markPickupPickedUp(...args: Parameters<typeof fulfillmentServiceV2.markPickupPickedUp>) { return fulfillmentServiceV2.markPickupPickedUp(...args); }
  recordPickupHandoff(...args: Parameters<typeof fulfillmentServiceV2.recordPickupHandoff>) { return fulfillmentServiceV2.recordPickupHandoff(...args); }
  getHistoricalFulfillmentReconciliationPreview(...args: Parameters<typeof fulfillmentServiceV2.getHistoricalFulfillmentReconciliationPreview>) { return fulfillmentServiceV2.getHistoricalFulfillmentReconciliationPreview(...args); }
  reconcileHistoricalFulfillment(...args: Parameters<typeof fulfillmentServiceV2.reconcileHistoricalFulfillment>) { return fulfillmentServiceV2.reconcileHistoricalFulfillment(...args); }
  reconcileTerminalBilling(...args: Parameters<typeof fulfillmentServiceV2.reconcileTerminalBilling>) { return fulfillmentServiceV2.reconcileTerminalBilling(...args); }
}

export const canonicalFulfillmentOperations = new CanonicalFulfillmentOperations();

export function renderCanonicalFulfillmentOperationMigrationMarkdown() {
  return `# Shared canonical Fulfillment operations\n\n| Operation family | Existing state owner | UI / Assistant use |\n|---|---|---|\n| readiness, checklist, shipment, pickup and notes | \`FulfillmentService\` plus fulfillment repositories | Fulfillment routes and existing GO-confirmed Assistant commands share this façade |\n\nEligibility remains production-complete and non-cancelled; terminal shipment and pickup actions retain the service's checklist, quantity, event, and audit behavior. Billing automation remains an existing downstream service, not a new Operator capability.\n`;
}
