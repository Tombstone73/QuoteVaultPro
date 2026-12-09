import { afterEach, beforeAll, beforeEach, expect, jest, test } from "@jest/globals";
import { Client } from "@neondatabase/serverless";
import type { AssistantRepository } from "../services/assistant/assistantService";

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasPageCountStatusColumn: () => false, hasQuoteAttachmentPagesTable: () => false }));
let AssistantService: typeof import("../services/assistant/assistantService").AssistantService;
let DrizzleAssistantRepository: typeof import("../storage/assistant.repo").DrizzleAssistantRepository;
beforeAll(async () => {
  ({ AssistantService } = await import("../services/assistant/assistantService"));
  ({ DrizzleAssistantRepository } = await import("../storage/assistant.repo"));
});
const key = { organizationId: "org", userId: "user" }, conversationId = "conversation";
const actor = { userId: "user", permissions: ["assistant.internal_staff"], email: null, ipAddress: null, userAgent: null };
const request = { message: "Review this", clientRequestId: "request1", attachmentIds: [], context: { contextVersion: "v1" as const, route: "/", pageTitle: "Home", selectedRecordIds: [], activeFilters: [], capturedAt: new Date().toISOString(), unsavedChanges: false } };

function fixture() {
  let held = false;
  const owners = new WeakSet<Client>();
  jest.spyOn(Client.prototype, "connect").mockImplementation(async () => undefined);
  jest.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, text: any) {
    expect(text).toContain("pg_try_advisory_lock");
    const acquired = !held;
    if (acquired) { held = true; owners.add(this); }
    return Promise.resolve({ rows: [{ acquired }] });
  } as any);
  jest.spyOn(Client.prototype, "end").mockImplementation(function (this: Client) {
    if (owners.delete(this)) held = false;
    return Promise.resolve();
  });
  const conversation = { ...key, id: conversationId, operatorMode: "model_driven_v1", messages: [] };
  const repo = new DrizzleAssistantRepository();
  const replay = jest.spyOn(repo, "getTurnByClientRequestId").mockImplementation(async () => { expect(held).toBe(true); return null; });
  const service = new AssistantService(repo as AssistantRepository, { getCapabilities: async () => ({ enabled: true }) });
  jest.spyOn(service, "getCapabilities").mockResolvedValue({ conversationsEnabled: true, toolsEnabled: true } as any);
  const load = jest.spyOn(repo, "getConversation").mockResolvedValue(conversation as any);
  const run = jest.spyOn(service as any, "createModelDrivenTurn");
  const send = (id = "request1", message = "Review this") => service.createTurn(key, conversationId, actor, { ...request, message, clientRequestId: id } as any);
  return { send, load, run, replay, conversation };
}

beforeEach(() => { jest.replaceProperty(process, "env", { ...process.env, DIRECT_DATABASE_URL: "postgres://localhost/test" }); });
afterEach(() => { jest.restoreAllMocks(); });

test("a transaction pooler cannot silently run unguarded", async () => {
  const { send, run } = fixture();
  process.env.DIRECT_DATABASE_URL = "postgres://user@example-pooler.region.neon.tech/test";
  await expect(send()).rejects.toThrow("direct database session");
  expect(Client.prototype.connect).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test("overlapping duplicate and distinct turns do not prepare; a committed duplicate replays", async () => {
  const { run, send, replay, conversation } = fixture();
  const saved = { conversation, userMessage: { content: request.message }, assistantMessage: { role: "assistant", cleanEvidence: { version: 2, nativeChecks: [], authority: "" } } };
  const { createHash } = await import("node:crypto");
  saved.assistantMessage.cleanEvidence.authority = createHash("sha256").update(JSON.stringify([key.organizationId, key.userId, null, actor.permissions])).digest("hex");
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const pending = new Promise<void>(r => { finish = r; });
  run.mockImplementation(async () => { entered(); await pending; return saved; });
  const first = send();
  await Promise.race([started, first]);
  try {
    for (const id of ["request1", "request2"]) await expect(send(id)).rejects.toMatchObject({ code: "ASSISTANT_TURN_BUSY" });
  } finally { finish(); }
  expect(await first).toBe(saved);
  replay.mockResolvedValue(saved as any);
  expect(await send()).toBe(saved);
  await expect(send("request1", "Different")).rejects.toMatchObject({ code: "ASSISTANT_REQUEST_ID_CONFLICT" });
  expect(run).toHaveBeenCalledTimes(1);
});

test("an advanced conversation head fails before preparation; stale and failed turns release the session", async () => {
  const { load, run, conversation, send } = fixture();
  load.mockResolvedValueOnce(conversation as any).mockResolvedValueOnce({ ...conversation, messages: [{ id: "new" }] } as any);
  await expect(send()).rejects.toMatchObject({ code: "ASSISTANT_TURN_STALE" });
  expect(run).not.toHaveBeenCalled();
  run.mockImplementationOnce(async () => { throw new Error("provider failure"); }).mockImplementationOnce(async () => ({ turnId: "retry" }));
  await expect(send()).rejects.toThrow("provider failure");
  await expect(send()).resolves.toMatchObject({ turnId: "retry" });
});
