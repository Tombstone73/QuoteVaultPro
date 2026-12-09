import { describe, expect, jest, test } from "@jest/globals";
import { productionJobListInputSchema } from "@shared/productionJobList";
import { assistantToolResultEnvelopeSchema } from "@shared/assistantContracts";
import { createProductionJobListTool } from "../services/assistant/productionJobListTool";
import { productionJobListReadDescriptor } from "../services/assistant/productionJobListReadDescriptor";
import { createAssistantToolRegistry, validateAssistantToolResult, type AssistantTrustedToolContext } from "../services/assistant/toolRegistry";
import { sortProductionQueueJobs } from "@shared/productionQueueSort";

const context: AssistantTrustedToolContext = {scope: {organizationId: "tenant-a", userId: "actor"}, actor: {userId: "actor", email: null}, permissions: ["assistant.internal_staff"], context: {contextVersion: "v1", route: "/production", pageTitle: "Production", selectedRecordIds: [], activeFilters: [],capturedAt:"2026-11-30T12:00:00Z",unsavedChanges:false}, correlationId: "test", signal: new AbortController().signal};
const row = (i: number) => ({id: `job-${i}`, orderId: `order-${i}`, orderNumber: `${i}`, displayNumber: null, lineItemId: null, customerId: "buyer-a", customerName: "Customer A", stationKey: "custom_station", stepKey: "custom_step", status: "queued", orderState: "open", orderStatus: "in_production", dueDate: null});
const fixture = (rows: any[]) => {
  const list = jest.fn<any>().mockResolvedValue({rows, stationIssues: []});
  return {list, tool: createProductionJobListTool({list, now: () => new Date("2026-11-30T12:00:00Z")})};
};
describe("Production native job list descriptor", () => {
  test("shared native comparator uses priority/status ranks, missing dates and numeric strings",()=>{
    const rows=[
      {id:"j10",status:"queued",order:{orderNumber:"10",priority:"low",dueDate:null}},
      {id:"j2",status:"in_progress",order:{orderNumber:"2",priority:"rush",dueDate:"2026-11-30"}},
      {id:"j3",status:"paused",order:{orderNumber:"3",priority:"high",dueDate:"2026-11-29"}},
      {id:"j4",status:"done",order:{orderNumber:"4",priority:"normal",dueDate:null}},
    ];
    expect(sortProductionQueueJobs(rows,"priority","asc").map(r=>r.id)).toEqual(["j2","j3","j4","j10"]);
    expect(sortProductionQueueJobs(rows,"status","asc").map(r=>r.id)).toEqual(["j2","j3","j10","j4"]);
    expect(sortProductionQueueJobs(rows,"due_date","asc").map(r=>r.id)).toEqual(["j3","j2","j4","j10"]);
    expect(sortProductionQueueJobs(rows,"customer","asc").map(r=>r.id)).toEqual(["j2","j3","j4","j10"]);
    expect(rows[0].id).toBe("j10");
  });
  test("one descriptor binds strict runtime/provider contracts and native handler", () => {
    const definition = createAssistantToolRegistry().get("production.list_jobs")!;
    expect(definition.inputSchema).toBe(productionJobListReadDescriptor.inputSchema);
    expect(definition.providerInputSchema).toEqual(productionJobListReadDescriptor.providerInputSchema);
    expect(definition.readSemantics?.pagination).toBe("page");
    expect(definition.requiredPermission).toBe("internal_staff");
    expect((definition.providerInputSchema as any).additionalProperties).toBe(false);
    expect((definition.providerInputSchema as any).properties.pageSize.maximum).toBe(20);
  });
  test("customer/order/job-state/station filters reach the native list before paging", async () => {
    const {tool, list} = fixture([row(1)]);
    const result = await tool.execute({customerId: "buyer-a", orderId: "order-1", orderState: "open", status: "queued", station: "custom_station", completion: "unfinished"}, context);
    expect(list).toHaveBeenCalledWith("tenant-a", expect.objectContaining({customerId: "buyer-a", orderId: "order-1", orderState: "open", status: "queued", station: "custom_station", completion: "unfinished", productionOnly: true}));
    expect(result.status).toBe("succeeded");
    expect((result.data as any).jobs[0]).toMatchObject({jobId: "job-1", orderState: "open", status: "queued"});
    expect(assistantToolResultEnvelopeSchema.safeParse(result).success).toBe(true);
    expect(validateAssistantToolResult(createAssistantToolRegistry().get("production.list_jobs")!, result).status).toBe("succeeded");
  });
  test("later page and exact count preserve all unrelated fixture identities", async () => {
    const {tool} = fixture(Array.from({length: 23}, (_, i) => row(i)));
    const result = await tool.execute({page: 2, pageSize: 20}, context);
    expect(result.status).toBe("partial");
    expect((result.data as any).jobs.map((r: any) => r.jobId)).toEqual(["job-20", "job-21", "job-22"]);
    expect((result.data as any).pagination).toEqual({page: 2, pageSize: 20, totalPages: 2, hasMore: false});
    expect((result.data as any).totalMatchingJobs).toBe(23);
    expect((result.provenance as any).sourceLinks).toHaveLength(3);
  });
  test("empty late page does not claim global absence or completion", async () => {
    const {tool} = fixture([row(1)]);
    const result = await tool.execute({page: 100}, context);
    expect(result.status).toBe("partial");
    expect((result.data as any).totalMatchingJobs).toBe(1);
    expect((result.data as any).pagination.hasMore).toBe(false);
    expect((result.data as any).jobs).toEqual([]);
  });
  test("zero native matches is valid authorized data without fabricated source records", async () => {
    const {tool} = fixture([]);
    const result = await tool.execute({}, context);
    expect(result.status).toBe("succeeded");
    expect((result.data as any).totalMatchingJobs).toBe(0);
    expect(assistantToolResultEnvelopeSchema.safeParse(result).success).toBe(true);
  });
  test("omitted completion preserves native exact terminal-status default",async()=>{
    const {tool,list}=fixture([]);
    await tool.execute({status:"done"},context);
    expect(list).toHaveBeenCalledWith("tenant-a",expect.objectContaining({status:"done",completion:"terminal"}));
    await expect(tool.execute({status:"done",completion:"unfinished"},context)).rejects.toBeDefined();
    await expect(tool.execute({status:"queued",completion:"terminal"},context)).rejects.toBeDefined();
  });
  test.each([{organizationId: "injected"}, {userId: "injected"}, {productionOnly: false}, {page: 0}, {pageSize: 21}, {page: 10001}, {completion: "active"}, {customerId: "x/y"}, {status: "ready_for_shipment"}])("rejects invalid/authority or fulfillment arguments %j", async input => {
    const {tool, list} = fixture([]);
    await expect(tool.execute(input, context)).rejects.toBeDefined();
    expect(list).not.toHaveBeenCalled();
  });
  test("current staff authority is mandatory and tenant is fresh on every execution", async () => {
    const {tool, list} = fixture([]);
    expect(await tool.execute({}, {...context, permissions: []})).toEqual({status: "permission_denied", data: null});
    expect(list).not.toHaveBeenCalled();
    await tool.execute({}, {...context, scope: {organizationId: "tenant-b", userId: "actor"}});
    expect(list).toHaveBeenCalledWith("tenant-b", expect.anything());
  });
  test("native failure is not success/zero and results are never cached", async () => {
    const {tool, list} = fixture([]);
    await tool.execute({}, context);
    list.mockRejectedValueOnce(new Error("native read unavailable"));
    await expect(tool.execute({}, context)).rejects.toThrow("native read unavailable");
    expect(list).toHaveBeenCalledTimes(2);
  });
  test("twenty jobs retain bounded provenance", async () => {
    const {tool} = fixture(Array.from({length: 20}, (_, i) => row(i)));
    const result = await tool.execute({}, context);
    expect(result.provenance?.sourceLinks).toHaveLength(10);
    expect(assistantToolResultEnvelopeSchema.safeParse(result).success).toBe(true);
  });
});
