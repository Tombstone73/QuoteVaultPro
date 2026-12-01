import { describe, expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { organizationRoleValues, resolveOrganizationRoleAuthority } from "@shared/organizationRoleAuthority";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { purchasingCommandNames } from "@shared/purchasingAssistantCommands";
import { createPurchasingCommandDefinition, createPurchasingExecutionCommand } from "../services/assistant/execution/purchasingCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import type { ExecutionPlanRecord, ExecutionPlanRepository, ExecutionCommandResult } from "../services/assistant/execution/types";

const [attach, draft] = purchasingCommandNames;
const scope = {organizationId:"org", userId:"admin", organizationRole:"admin", permissions:resolveOrganizationRoleAuthority("admin").grants, environment:"test"};
const args = {conversationId:"conv", proposalId:"task", proposalFingerprint:"a".repeat(64), vendorId:"vendor", purchaseOrderId:"po"};
const context = assistantContextEnvelopeSchema.parse({contextVersion:"v1",route:"/assistant",pageTitle:"Assistant",selectedRecordIds:[],activeFilters:[],capturedAt:new Date().toISOString(),unsavedChanges:false});
const native = { organizationId:"org",userId:"admin",vendorId:"vendor",invoiceRef:"INV-09",summary:"Attach the final invoice to PO-1",parameters:[{label:"Tax",value:"not supplied"}],target:{kind:"existing" as const,purchaseOrderId:"po",expectedVersion:4},original:{attachmentId:"doc",sha256:"c".repeat(64),fileName:"mock.pdf",mimeType:"application/pdf",bytes:Buffer.from("example")} };
const receipt = {outcome:"associated" as const,purchaseOrderId:"po",poNumber:"PO-1",documentId:"doc-1"};
function harness() {
  const load = jest.fn(async () => native), apply = jest.fn(async () => receipt);
  const command = createPurchasingExecutionCommand(attach,{load,apply});
  let plan:ExecutionPlanRecord, hash:string|undefined, completed:ExecutionCommandResult|undefined;
  const repo:ExecutionPlanRepository = {
    create:async p => plan=p, update:async p=>plan=p, get:async (s,id)=>plan?.id===id && s.userId===plan.userId && s.organizationId===plan.organizationId ? plan : null,
    createConfirmation:async c=>{hash=c.tokenHash;},consumeConfirmation:async c=>{if(!hash || c.tokenHash!==hash)return "invalid";hash=undefined;return "consumed";},
    acquireIdempotency:async()=>completed?{kind:"completed",result:completed}:{kind:"acquired"},completeIdempotency:async c=>{completed=c.result;},recordAudit:async()=>{},recordSteps:async()=>{},
  };
  const planner=new ExecutionPlanningService(repo,{get:n=>n===attach?command:undefined,list:()=>[command]},{allowProductionExecution:true});
  const create=()=>planner.createPlan(scope,{conversationId:args.conversationId,commandName:attach,arguments:args,context});
  async function ready(){const p=await create();const c=await planner.issueConfirmation(scope,p.id,p.version);return {planId:p.id,expectedVersion:c.plan.version,token:c.token,context};}
  return {planner,create,ready,load,apply,command};
}

describe("purchasing GO",()=>{
  test.each(purchasingCommandNames)("%s has exactly the native purchasing roles and no receiving grant",name=>{
    const cmd=createPurchasingCommandDefinition(name);
    for(const role of [...organizationRoleValues,"unknown"]) {
      expect(cmd.allowedRoles.includes(role)).toBe(hasAdminOrOwnerOperationalRole(role));
      expect(resolveOrganizationRoleAuthority(role).grants.includes(cmd.requiredCapability)).toBe(hasAdminOrOwnerOperationalRole(role));
    }
    expect(cmd.confirmationRequired).toBe(true);expect(cmd.name).not.toContain("receive");
  });
  test("no write until valid GO; original receipt replays without loading changed records or writing again",async()=>{
    const h=harness();const go=await h.ready();expect(h.apply).not.toHaveBeenCalled();
    await expect(h.planner.confirmAndExecute(scope,{...go,token:"GO"})).rejects.toMatchObject({code:"INVALID_CONFIRMATION"});
    const first=await h.planner.confirmAndExecute(scope,go);expect(first.result?.details?.purchasing).toEqual(receipt);
    h.load.mockRejectedValue(new Error("source changed")); const loads=h.load.mock.calls.length;
    expect((await h.planner.confirmAndExecute(scope,go)).result).toEqual(first.result);expect(h.load.mock.calls).toHaveLength(loads);expect(h.apply).toHaveBeenCalledTimes(1);
    for(const other of [{...scope,userId:"other"},{...scope,organizationId:"other"},{...scope,organizationRole:"employee"}]) await expect(h.planner.confirmAndExecute(other,go)).rejects.toThrow();
  });
  test("stale evidence or rematched PO invalidates before native submission",async()=>{
    for(const stale of ["evidence","target"]) {const h=harness();const go=await h.ready();
      if(stale==="evidence")h.load.mockRejectedValue(new Error("original hash changed"));else h.load.mockResolvedValue({...native,target:{...native.target,purchaseOrderId:"other"}});
      await expect(h.planner.confirmAndExecute(scope,go)).rejects.toMatchObject({code:"PLAN_STALE"});expect(h.apply).not.toHaveBeenCalled();}
  });
  test("rejects forged native inputs and action/target mismatch",async()=>{
    const h=harness();await expect(h.command.buildPreview({scope,context,arguments:{...args,receive:true}})).rejects.toThrow();
    const cmd=createPurchasingExecutionCommand(draft,{load:h.load,apply:h.apply});await expect(cmd.buildPreview({scope,context,arguments:args})).rejects.toMatchObject({code:"PLAN_STALE"});
    expect(h.apply).not.toHaveBeenCalled();
  });
});
