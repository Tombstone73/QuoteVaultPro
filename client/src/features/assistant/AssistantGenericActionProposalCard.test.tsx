import { toGenericActionProposal } from "./AssistantGenericActionProposalCard";

const fingerprint = "a".repeat(64);

function proposal(action: string) {
  const sessionKey = action.startsWith("customers.") || action.startsWith("contacts.") ? "crmIntakeSessionId"
    : action.startsWith("orders.") || action === "quotes.convert_to_order" ? "orderIntakeSessionId"
      : action.startsWith("production.") ? "productionIntakeSessionId"
        : action.startsWith("fulfillment.") ? "fulfillmentIntakeSessionId"
          : action.startsWith("billing.") ? "billingIntakeSessionId" : "paymentIntakeSessionId";
  return { kind: "action_proposal", title: "Server action", summary: "Only server-supplied preview text.", plan: { action, [sessionKey]: "session_1", proposalFingerprint: fingerprint }, proposal: { action, [sessionKey]: "session_1", proposalFingerprint: fingerprint, turnId: "turn_1" } };
}

describe("generic assistant action proposal adapter", () => {
  test('shows the same native record revision that GO revalidates', () => {
    const card = {kind:'action_proposal',turnId:'turn',plan:{action:'native.reviewed_operation',operation:'future.change',proposalFingerprint:fingerprint,
      snapshot:{version:'1',revision:'record-42',input:{},effects:['Change record'],preview:{summary:'Review change',details:{}}}}};
    expect(toGenericActionProposal(card)?.parameters).toContainEqual({label:'Reviewed revision',value:'record-42'});
  });
  test.each(["purchasing.attach_vendor_document", "purchasing.create_draft_from_vendor_document"])('retains the reviewed target and all purchasing fields for %s', action => {
    const proposal = { action, proposalId:'task', vendorId:'vendor', ...(action === 'purchasing.attach_vendor_document' ? {purchaseOrderId:'po'} : {}), proposalFingerprint:fingerprint, turnId:'turn' };
    const parameters = Array.from({length:103}, (_,i) => ({label:`Row ${i}`,value:`${i}.00` }));
    expect(toGenericActionProposal({kind:'action_proposal',proposal,details:{parameters}})?.parameters).toEqual(parameters);
    expect(toGenericActionProposal({kind:'action_proposal',proposal:{...proposal,proposalId:null}})).toBeNull();
    expect(toGenericActionProposal({kind:'action_proposal',proposal:{...proposal,action:'purchasing.receive'}})).toBeNull();
  });
  test.each([
    "customers.create", "contacts.update", "quotes.convert_to_order", "production.update_job_status", "fulfillment.mark_shipped", "billing.send_invoice", "payments.record_manual_payment",
  ])("accepts the registered %s proposal shape", (action) => {
    const parsed = toGenericActionProposal(proposal(action));
    expect(parsed).toMatchObject({ turnId: "turn_1", command: action, summary: "Only server-supplied preview text." });
  });

  test("preserves all 25 reviewed selections for intake before GO", () => {
    const parameters = Array.from({ length: 25 }, (_, index) => ({ label: `Selection ${index + 1}`, value: `Line ${index + 1}: ${index === 24 ? "blocked" : "reuse job"}` }));
    const card = { ...proposal("production.intake_line_items"), details: { parameters } };
    expect(toGenericActionProposal(card)?.parameters).toEqual(parameters);
    expect(toGenericActionProposal({ ...proposal("customers.update_profile"), details: { parameters } })?.parameters).toHaveLength(12);
  });

  test("rejects unknown, malformed, and dedicated-card proposals", () => {
    expect(toGenericActionProposal({ kind: "action_proposal", proposal: { action: "production.complete_job", proposalFingerprint: fingerprint, turnId: "turn_1" } })).toMatchObject({ command: "production.complete_job", turnId: "turn_1" });
    expect(toGenericActionProposal(proposal("orders.cancel_everything"))).toBeNull();
    expect(toGenericActionProposal({ ...proposal("customers.create"), proposal: { action: "customers.create", turnId: "turn_1", crmIntakeSessionId: "session_1", proposalFingerprint: "not-a-fingerprint" } })).toBeNull();
    expect(toGenericActionProposal({ kind: "action_proposal", plan: { action: "quotes.add_internal_note" }, proposal: { action: "quotes.add_internal_note", turnId: "turn_1" } })).toBeNull();
    expect(toGenericActionProposal({ kind: "action_proposal", plan: { action: "products.create_inactive_draft" }, proposal: { action: "products.create_inactive_draft", turnId: "turn_1" } })).toBeNull();
  });

  test("uses only related server details for records, parameters, risks, and warnings", () => {
    const card = proposal("customers.update_profile");
    const parsed = toGenericActionProposal(card, [{ kind: "crm_operation_proposal", sourceLinks: [{ label: "Open Acme", href: "/customers/customer_1" }], details: { commandName: "customers.update_profile", summary: "Update Acme's contact preferences.", riskLevel: "high", changes: [{ field: "phone", after: "555-0100" }], warnings: ["Verify the new number."] } }]);
    expect(parsed).toMatchObject({ riskLevel: "high", affectedEntities: [{ label: "Open Acme", href: "/customers/customer_1" }], parameters: [{ label: "phone", value: "555-0100" }], warnings: ["Verify the new number."] });
  });
});
