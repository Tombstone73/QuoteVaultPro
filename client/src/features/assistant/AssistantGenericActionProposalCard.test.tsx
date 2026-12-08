import { toGenericActionProposal } from "./AssistantGenericActionProposalCard";
import { summarizeSavedNativeProposal } from '@shared/nativeReviewPresentation';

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
  test('saved native PO draft review exposes the bound material, date, costs and document effect after reopen', () => {
    const snapshot={input:{body:{vendorId:'vendor-id',issueDate:'2026-12-08',notes:'Order Confirmation #36381989',
      lineItems:[{materialId:'material-id',vendorSku:'UB8412W',description:'UltraBoard Classic 48 x 96, White, 1/2',quantityOrdered:3,unitCost:'86.89'}],shippingTotal:'0.00'}},
      effects:['purchase_order.create'],preview:{summary:'Create a draft purchase order for tracking.',details:{vendor:{name:'Grimco'},
        materials:[{id:'material-id',name:'UltraBoard 1/2',unit:'sheet'}],lines:[]}}};
    const plan={action:'native.reviewed_operation',operation:'purchase_orders.create',proposalFingerprint:fingerprint,snapshot};
    const before=toGenericActionProposal({kind:'action_proposal',turnId:'turn',plan})!.review!;
    const reopened=toGenericActionProposal(JSON.parse(JSON.stringify({kind:'action_proposal',turnId:'turn',plan})))!.review!;
    expect(reopened).toEqual(before);
    expect(before.title).toBe('Create draft purchase order');
    expect(before.fields).toEqual(expect.arrayContaining([
      {label:'Vendor',value:'Grimco'},{label:'Effective PO date',value:'2026-12-08'},
      {label:'Merchandise subtotal',value:'$260.67'},{label:'Shipping',value:'$0.00'},
      {label:'Tax',value:'Not supplied · editable on the draft'},
    ]));
    expect(before.lines[0]).toEqual(expect.objectContaining({fields:expect.arrayContaining([
      {label:'Vendor SKU',value:'UB8412W'},{label:'Ordered',value:'3 sheet'},
      {label:'Unit cost',value:'$86.89'},{label:'Merchandise line total',value:'$260.67'},
    ])}));
    expect(before.effects).toContain('Original vendor PDF is not linked by this action');
    expect(before.effects).toContain('No stock received or payment recorded');
  });
  test('receipt review shows the effective date on the stock-changing action',()=>{
    const plan={action:'native.reviewed_operation',operation:'purchase_orders.receive',proposalFingerprint:fingerprint,
      snapshot:{input:{purchaseOrderId:'po-1',body:{expectedVersion:2,items:[{lineItemId:'line-1',quantityToReceive:'3',receivedDate:'2026-12-05T12:00:00.000Z'}]}},
        effects:['receipt.record','inventory.adjust'],preview:{summary:'Record actual receipts',details:{purchaseOrder:{number:'PO-1'},
          lines:[{id:'line-1',description:'UltraBoard',purchaseUnit:'sheet'}]}}}};
    const review=toGenericActionProposal({kind:'action_proposal',turnId:'turn',plan})!.review!;
    expect(review.lines).toEqual([{name:'UltraBoard',fields:[{label:'Receiving',value:'3 sheet'},{label:'Effective received date',value:'2026-12-05'}]}]);
    expect(review.effects).toContain('Record this receipt and add its material to on-hand stock once');
  });
  test('legacy totals distinguish derived merchandise from unknown charges; duplicates never create a new PO', () => {
    const input = {target:{kind:'draft',data:{taxTotal:'0',lineItems:[{description:'Film',quantityOrdered:'3',unitCost:'12.3456'}]}}};
    const snapshot = {input, effects:['vendor_document.attach_original','purchase_order.create_only_if_draft_target'],
      preview:{summary:'Create a tracking draft with this original. No issue, receipt or payment.',details:{vendor:{name:'Supply Co'},identity:{status:'new'}}}};
    const plan = {action:'native.reviewed_operation',proposalFingerprint:fingerprint,operation:'purchase_orders.apply_vendor_document',snapshot};
    const saved = JSON.stringify(plan);
    const view = toGenericActionProposal({kind:'action_proposal',turnId:'turn',plan})!.review!;
    expect(view.fields).toEqual(expect.arrayContaining([{label:'Tax',value:'$0.00'},{label:'PO total',value:'Not supplied'}]));
    expect(view.lines[0].fields).toContainEqual({label:'Unit cost',value:'$12.3456'});
    expect(view.lines[0].fields).toContainEqual({label:'Calculated line total',value:'$37.0368'});
    const prose = summarizeSavedNativeProposal(plan)!;
    for (const part of ['1 line (0 matched, 1 free-text)','Merchandise subtotal: $37.04 (calculated','Tax: $0.00; shipping: Not supplied; PO total: Not supplied','Selecting GO would attach the original vendor document and create a tracking draft purchase order']) expect(prose).toContain(part);
    const complete = {...snapshot,input:{target:{...input.target,data:{...input.target.data,shippingTotal:'2.00',otherCharges:[{description:'Handling',amount:'3.00'}]}}}};
    expect(summarizeSavedNativeProposal({...plan,snapshot:complete})).toContain('shipping: $2.00; Handling: $3.00; PO total: $42.04');
    const broken = {...snapshot,input:{target:{...input.target,data:{...input.target.data,lineItems:[...input.target.data.lineItems,{quantityOrdered:'',unitCost:'6'}]}}}};
    expect(summarizeSavedNativeProposal({...plan,snapshot:broken})).toContain('Merchandise subtotal: Not supplied');
    expect(JSON.stringify(plan)).toBe(saved);
    const duplicate = {...plan,snapshot:{...snapshot,preview:{...snapshot.preview,details:{...snapshot.preview.details,identity:{status:'duplicate'}}}}};
    const reused = toGenericActionProposal({kind:'action_proposal',turnId:'turn',plan:duplicate})!.review!;
    expect(reused.title).toBe('Use the existing document link'); expect(reused.lines).toHaveLength(0);
    expect(reused.effects.join(' ')).not.toMatch(/create a tracking/i);
    expect(summarizeSavedNativeProposal({...plan,proposalFingerprint:null})).toBeNull();
  });
  test('generic balance review shows signed changes and keeps only display-safe typed inputs inspectable', () => {
    const input = {customerId:'internal-customer',amount:5,type:'credit',reason:'Artwork allowance',apiKey:'private-key',session:{name:'session-secret'}};
    const plan = {action:'native.reviewed_operation',operation:'customers.adjust_balance',proposalFingerprint:fingerprint,snapshot:{input,effects:['Update the customer balance'],preview:{summary:'Adjust balance for River Graphics',details:{...input,before:'20.00',after:'25.00'}}}};
    const view = toGenericActionProposal({kind:'action_proposal',turnId:'turn',plan})!.review!;
    expect(view.fields).toContainEqual({label:'Amount',value:'5'});
    expect(view.technical).toContainEqual({label:'Input / customerId',value:'internal-customer'});
    expect(view.summary).toContain('20.00 → 25.00'); expect(view.summary).toContain('Selecting GO would update the customer balance');
    expect(JSON.stringify(view)).not.toMatch(/private-key|session-secret|apiKey/);
  });
  test('shows the same native record revision that GO revalidates', () => {
    const card = {kind:'action_proposal',turnId:'turn',plan:{action:'native.reviewed_operation',operation:'future.change',proposalFingerprint:fingerprint,
      snapshot:{version:'1',revision:'record-42',input:{},effects:['Change record'],preview:{summary:'Review change',details:{}}}}};
    expect(toGenericActionProposal(card)?.review?.technical).toContainEqual({label:'Reviewed revision',value:'record-42'});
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
