import { readFileSync } from 'node:fs';
import { beforeEach, expect, jest, test } from "@jest/globals";
import crypto from "node:crypto";
import express from "express";
import supertest from "supertest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { shippingDirectPrintRequestSchema, upsLabelDirectPrintRequestSchema,
  claimedUpsLabelSchema, matchesShippingPrintRequest } from "../../shared/directPrintDocuments";
import { supportedAgentDocumentTypes, supportsShippingDocumentAgent, supportsUpsLabelAgent } from "../lib/directPrintAgentCapabilities";

const dialect = new PgDialect();
const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
let rows: Record<string, any[]>;
const writes: any[] = [];
const reads: any[] = [];
const party = { name: "Recipient", company: null, address1: "123 Main", address2: null, city: "City", state: "CA", postalCode: "90210", country: "US", phone: null, email: null };
const frozenSource: any = { version: 1, basis: "draft", organizationId: "org", shipmentId: "shipment", shipmentReference: "S-1", shipDate: null, carrier: null, serviceLevel: null, trackingNumber: null, destination: party, sender: party, blindShipping: false, orders: [], internalNotes: null,
  packages: ["package-a", "package-b"].map((id, index) => ({ id, ordinal: index + 1, packageReference: id, weightLbs: null, dimLengthIn: null, dimWidthIn: null, dimHeightIn: null, internalNotes: null, lines: [] })), lines: [], capturedAt: "2026-10-01T12:00:00Z" };
const source = jest.fn(async () => frozenSource);
const wake = jest.fn(async (_hash: string) => ({ published: true, attempts: 1 }));
const getUpsLabelHistory = jest.fn(async (_organizationId: string, _shipmentId: string) => [
  { id: 'purchase', status: 'PURCHASED', environment: 'live', labels: [{ packageId: 'package-a', trackingNumber: '1ZPKG' }] },
]);
const readUpsPackageLabel = jest.fn(async () => ({ bytes: readFileSync('server/tests/fixtures/shipping-labels/landscape-left.gif'), mimeType: 'image/gif', trackingNumber: '1ZPKG' }));
const updatePrinterProfile = jest.fn(async (_organizationId: string, id: string, change: any) => {
  const profile = rows.printer_profiles.find((item) => item.id === id);
  Object.assign(profile, change);
  return profile;
});
function matching(table: string, condition: any) {
  const { sql, params } = dialect.sqlToQuery(condition);
  reads.push({ table, sql, params });
  return (rows[table] ?? []).filter((row) => {
    for (const match of sql.matchAll(/"[^"]+"\."([^"]+)" = \$(\d+)/g)) {
      if (row[camel(match[1])] !== params[Number(match[2]) - 1]) return false;
    }
    for (const match of sql.matchAll(/"[^"]+"\."([^"]+)" in \(([^)]+)\)/g)) {
      const allowed = Array.from(match[2].matchAll(/\$(\d+)/g), (entry) => params[Number(entry[1]) - 1]);
      if (!allowed.includes(row[camel(match[1])])) return false;
    }
    const capability = sql.match(/"supported_documents" \? \$(\d+)/);
    return !capability || row.supportedDocuments?.includes(params[Number(capability[1]) - 1]);
  });
}
const fakeDb: any = {
  select: (selection?: Record<string, any>) => {
    let table = "", condition: any, limit = Infinity, groupedColumn: string | null = null;
    const chain: any = { from: (value: any) => { table = getTableName(value); return chain; }, where: (value: any) => { condition = value; return chain; }, limit: (value: number) => { limit = value; return chain; },
      then: (resolve: any) => Promise.resolve(groupedColumn
        ? Object.values(matching(table, condition).reduce((groups: Record<string, { agentId: string; count: number }>, row) => {
          const agentId = row[camel(groupedColumn!)];
          if (agentId) { groups[agentId] ??= { agentId, count: 0 }; groups[agentId].count += 1; }
          return groups;
        }, {}))
        : matching(table, condition).slice(0, limit).flatMap(row=>{
          if(table==='printer_profiles' && selection?.profile){const a=rows.local_bridge_agents.find(a=>a.id===row.printAgentId&&a.organizationId===row.organizationId&&a.status==='active');return a?[{...a,profile:row,agentId:a.id,lastSeen:a.lastSeenAt}]:[];}
          if(table==='ups_package_labels' && selection?.bytes){const p=rows.ups_label_purchases?.find(p=>p.id===row.purchaseId&&p.environment==='live'&&p.status==='PURCHASED');return p?[row]:[];}
          return [row];
        }).map((row) => selection && !selection.profile
        ? Object.fromEntries(Object.entries(selection).map(([key, column]) => [key, row[key] ?? row[camel(column.name)]]))
        : row)).then(resolve) };
    chain.orderBy = chain.for = () => chain;
    chain.groupBy = (column: any) => { groupedColumn = column.name; return chain; };
    chain.leftJoin = chain.innerJoin = () => chain; return chain;
  },
  insert: (table: any) => ({ values: (value: any) => getTableName(table) === "audit_logs"
    ? Promise.resolve(writes.push({ table: "audit_logs", value }))
    : ({ onConflictDoNothing: () => ({ returning: async () => {
    const name = getTableName(table);
    if (name !== "direct_print_jobs") throw new Error("Unexpected business write");
    if (rows[name].some((row) => row.organizationId === value.organizationId && row.requestKey === value.requestKey)) return [];
    const job = { id: "job", status: "queued", ...value }; writes.push({ table: name, value }); rows[name].push(job); return [job];
  } }) }) }),
  update: (table: any) => ({ set: (value: any) => ({ where: (condition: any) => {
    const name = getTableName(table);
    if (!["direct_print_jobs", "local_bridge_agents", "printer_profiles"].includes(name)) throw new Error("Unexpected business write");
    const selected = matching(name, condition); selected.forEach((row) => { const { attempts, ...fields } = value; Object.assign(row, fields); if (attempts) row.attempts = (row.attempts ?? 0) + 1; });
    const result: any = Promise.resolve(); result.returning = async () => selected; return result;
  } }) }),
  transaction: (callback: (tx: any) => Promise<unknown>) => callback(fakeDb),
};
jest.unstable_mockModule("../db", () => ({ db: fakeDb }));
jest.unstable_mockModule("../storage", () => ({ storage: { updatePrinterProfile } }));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: (req: any) => req.organizationId, existingTenantContext: (_req:any,_res:any,next:any)=>next() }));
jest.unstable_mockModule("../services/shippingDocumentService", () => ({ getShippingDocumentSource: source }));
jest.unstable_mockModule('../services/ups/upsLabels', () => ({ getUpsLabelHistory, readUpsPackageLabel }));
jest.unstable_mockModule("../services/orderTravelerSourceService", () => ({ getOrderTravelerSource: async()=>({orderNumber:'fixture',lineItems:[]}) }));
jest.unstable_mockModule("../services/fulfillment/canonicalFulfillmentOperations", () => ({ canonicalFulfillmentOperations: {} }));
jest.unstable_mockModule("../services/printAgentWake", () => ({ publishPrintAgentWake: wake, getPrintAgentRealtimeConfiguration: () => null }));
jest.unstable_mockModule("../objectStorage", () => ({ ObjectStorageService: class {} }));
jest.unstable_mockModule('../services/artwork/ArtworkFileAccessService', () => ({ readArtworkFileForOrganization: () => { throw new Error('Unexpected artwork read'); } }));
jest.unstable_mockModule('../services/productionItemLabelService', () => ({ validateClaimedProductionLabelDestination: () => { throw new Error('Unexpected production label claim'); } }));
jest.unstable_mockModule("../lib/appRuntimeConfig", () => ({ getPublicWebOrigin: () => "https://dev.printershero.com" }));
const { registerPrinterProfileRoutes } = await import("../routes/printerProfiles.routes");
const { registerLocalBridgeRoutes } = await import("../routes/localBridge.routes");
const app = express(); app.use(express.json());
const auth = (req: any, res: any, next: any) => { if (req.headers["x-staff"] !== "yes") return res.sendStatus(401); req.organizationId = req.headers["x-org"] || "org"; req.user={id:'staff'}; req.orgRole='admin'; next(); };
const next = (_req: any, _res: any, proceed: any) => proceed();
registerPrinterProfileRoutes(app, { isAuthenticated: auth, tenantContext: next, isAdminOrOwner: next });
registerLocalBridgeRoutes(app, { isAuthenticated: auth, tenantContext: next, requireOrgOwnerAdmin: next });
const payload = { documentType: "package_ticket", printerProfileId: "printer", requestKey: "key", copies: 2 };
const enqueue = (body = payload, shipmentId = "shipment", org = "org") => supertest(app).post(`/api/fulfillment/shipments/${shipmentId}/direct-print`).set("x-staff", "yes").set("x-org", org).send(body);
beforeEach(() => {
  writes.length = reads.length = 0; jest.clearAllMocks();
  source.mockImplementation(async () => frozenSource);
  rows = { direct_print_jobs: [], printer_profiles: [{ id: "printer", organizationId: "org", isActive: true, printAgentId: "agent", windowsQueueName: "queue-secret", queueName: "queue-secret", configuredQueueName: "queue-secret", displayName: "Office", location: "Shop", defaultCopies: 1, isDefault: true, supportedDocuments: ["packing_slip", "shipment_manifest", "package_ticket"], agentVersion: "1.0.25", agentStatus: "active", agentId: "agent" }],
    shipments:[{id:'shipment',organizationId:'org',at:new Date(frozenSource.capturedAt)}],ups_label_purchases:[{id:'purchase',status:'PURCHASED',environment:'live'}],ups_package_labels:[{organizationId:'org',purchaseId:'purchase',packageId:'package-a',tracking:'1ZPKG',bytes:readFileSync('server/tests/fixtures/shipping-labels/landscape-left.gif')}],local_bridge_agents: [{ id: "agent", organizationId: "org", status: "active", tokenHash: crypto.createHash("sha256").update("bearer").digest("hex"), agentVersion: "1.0.25", configuredTravelerPrinterName: "queue-secret" }] };
});

test("admin can reassign a Traveler profile to the newly paired agent on the same Epson queue", async () => {
  rows.printer_profiles[0].supportedDocuments = ["traveler"];
  rows.printer_profiles[0].printAgentId = "old-agent";
  rows.orders = [{ id: "order", organizationId: "org" }];
  rows.direct_print_jobs.push({ id: "previous-job", organizationId: "org", orderId: "order", destinationId: "printer", agentId: "old-agent", status: "queued", requestKey: "previous-key" });
  const newTokenHash = crypto.createHash("sha256").update("new-token").digest("hex");
  rows.local_bridge_agents.push({ id: "new-agent", organizationId: "org", status: "active", configuredTravelerPrinterName: "queue-secret", agentVersion: "1.0.26", tokenHash: newTokenHash });
  const response = await supertest(app).patch("/api/printer-profiles/printer").set("x-staff", "yes").send({ printAgentId: "new-agent" });
  expect(response.status).toBe(200);
  expect(rows.printer_profiles[0].printAgentId).toBe('new-agent');
  expect(rows.direct_print_jobs[0]).toMatchObject({ id: "previous-job", agentId: "old-agent", status: "queued" });
  expect(writes).toHaveLength(0);
  const queued = await supertest(app).post("/api/orders/order/direct-print/traveler").set("x-staff", "yes").set("Idempotency-Key", "new-key")
    .send({ destinationId: "printer", copies: 1 });
  expect(queued.status).toBe(202);
  expect(writes[0]).toMatchObject({ table: "direct_print_jobs", value: { agentId: "new-agent", destinationId: "printer", orderId: "order" } });
  expect(wake).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledWith(newTokenHash);
});

test.each([
  { organizationId: "other-org", status: "active", configuredTravelerPrinterName: "queue-secret" },
  { organizationId: "org", status: "active", configuredTravelerPrinterName: "Zebra" },
  { organizationId: "org", status: "revoked", configuredTravelerPrinterName: "queue-secret" },
])("rejects an unsafe printer re-pair without changing a job or profile: %j", async (agent) => {
  rows.local_bridge_agents.push({ id: "new-agent", ...agent });
  const response = await supertest(app).patch("/api/printer-profiles/printer").set("x-staff", "yes").send({ printAgentId: "new-agent" });
  expect(response.status).toBe(409);
  expect(updatePrinterProfile).not.toHaveBeenCalled();
  expect(writes).toHaveLength(0);
});

test("agent list omits credential hashes while exposing pairing status", async () => {
  const response = await supertest(app).get("/api/local-bridge/admin/agents").set("x-staff", "yes");
  expect(response.status).toBe(200);
  expect(response.body.data[0]).toMatchObject({ id: "agent", configuredTravelerPrinterName: "queue-secret" });
  expect(response.body.data[0]).not.toHaveProperty("tokenHash");
  expect((await supertest(app).get("/api/local-bridge/admin/agents")).status).toBe(401);
  expect((await supertest(app).get("/api/local-bridge/admin/agents").set("x-staff", "yes").set("x-org", "other-org")).body.data).toEqual([]);
});
test("replacement preview keeps exact queue identity and warns about unfinished jobs", async () => {
  rows.local_bridge_agents.push({ id: "replacement", organizationId: "org", status: "active", agentVersion: "1.0.28",
    configuredTravelerPrinterName: "different primary", knownWindowsQueues: ["queue-secret", "Zebra ZD421"] });
  rows.direct_print_jobs.push({ id: "pending", organizationId: "org", agentId: "agent", status: "queued" });
  const preview = await supertest(app).get("/api/local-bridge/admin/agents/agent/replacement-preview?targetAgentId=replacement").set("x-staff", "yes");
  expect(preview.status).toBe(200);
  expect(preview.body.data).toMatchObject({ outstandingPrintJobs: 1,
    profiles: [{ id: "printer", windowsQueueName: "queue-secret", targetHasQueue: true }] });
  expect(preview.body.data.warning).toContain("old agent");
  const blockedRetirement = await supertest(app).post("/api/local-bridge/admin/agents/agent/revoke").set("x-staff", "yes");
  expect(blockedRetirement.status).toBe(409);
  expect(rows.local_bridge_agents[0].status).toBe("active");
  expect((await supertest(app).get("/api/local-bridge/admin/agents/agent/replacement-preview?targetAgentId=replacement")
    .set("x-staff", "yes").set("x-org", "other-org")).status).toBe(409);
});
test("one authenticated paired agent reports a second queue and routes its test print there", async () => {
  const agent = rows.local_bridge_agents[0];
  const heartbeat = await supertest(app).post("/api/local-bridge/heartbeat").set("Authorization", "Bearer bearer")
    .send({ name: "SHOP-PC", agentVersion: "1.0.28", windowsQueues: ["queue-secret", "Zebra ZD421"] });
  expect(heartbeat.status).toBe(200);
  expect(agent).toMatchObject({ agentVersion: "1.0.28", knownWindowsQueues: ["queue-secret", "Zebra ZD421"] });
  const profile = rows.printer_profiles[0];
  profile.windowsQueueName = "Zebra ZD421"; profile.printerType = "shipping_label"; profile.supportedDocuments = ["ups_label"];
  const queued = await supertest(app).post("/api/printer-profiles/printer/test-print").set("x-staff", "yes").set("Idempotency-Key", "zebra-test");
  expect(queued.status).toBe(202);
  expect(writes[0].value).toMatchObject({ destinationId: "printer", agentId: "agent", printContext: { mediaKind: "label" } });
  expect(profile.windowsQueueName).toBe("Zebra ZD421");
  expect(agent.configuredTravelerPrinterName).toBe("queue-secret");
});
test("explicit replacement reassigns only profiles, preserving queued job ownership and exact queue", async () => {
  const profileId = "ba27e14c-2757-43ee-87dc-247eb38e1bce";
  const targetId = "fb139294-815a-4fb5-ae21-3b77af357d0f";
  rows.printer_profiles[0].id = profileId;
  rows.direct_print_jobs.push({ id: "old-job", organizationId: "org", agentId: "agent", destinationId: profileId, status: "queued" });
  rows.local_bridge_agents.push({ id: targetId, organizationId: "org", status: "active", agentVersion: "1.0.28",
    configuredTravelerPrinterName: "other primary", knownWindowsQueues: ["queue-secret"] });
  const response = await supertest(app).post("/api/local-bridge/admin/agents/agent/reassign-profiles").set("x-staff", "yes")
    .send({ targetAgentId: targetId, expectedProfileIds: [profileId] });
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ reassignedProfiles: 1, futureJobsOnly: true });
  expect(rows.printer_profiles[0]).toMatchObject({ printAgentId: targetId, windowsQueueName: "queue-secret" });
  expect(rows.direct_print_jobs[0]).toMatchObject({ agentId: "agent", destinationId: profileId, status: "queued" });
  expect(writes.filter(write => write.table === "audit_logs")).toHaveLength(1);
});
test('profile test queues only a saved, tenant-bound job and requires the matching current agent', async () => {
  const profile = rows.printer_profiles[0]; const agent = rows.local_bridge_agents[0];
  profile.printerType = 'shipping_label'; profile.supportedDocuments = ['ups_label'];
  expect((await supertest(app).post('/api/printer-profiles/printer/test-print')).status).toBe(401);
  profile.printAgentId = null;
  const unpaired = await supertest(app).post('/api/printer-profiles/printer/test-print').set('x-staff', 'yes').set('Idempotency-Key','unpaired');
  expect(unpaired.status).toBe(409);
  profile.printAgentId = 'agent';
  agent.agentVersion = '1.0.26';
  expect((await supertest(app).post('/api/printer-profiles/printer/test-print').set('x-staff', 'yes').set('Idempotency-Key','outdated')).status).toBe(409);
  expect(writes).toHaveLength(0);
  agent.agentVersion = '1.0.27'; agent.name = 'QA workstation';
  const queued = await supertest(app).post('/api/printer-profiles/printer/test-print').set('x-staff', 'yes').set('Idempotency-Key', 'test-once');
  expect(queued.status).toBe(202);
  expect(writes).toHaveLength(1);
  expect(writes[0].value).toMatchObject({ orderId: null, documentType: 'profile_test', copies: 1,
    printContext: { mediaKind: 'label' }, destinationId: 'printer', agentId: 'agent' });
  expect(wake).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledWith(agent.tokenHash);
  expect((await supertest(app).get('/api/printer-profiles/printer/test-print/job').set('x-staff', 'yes').set('x-org', 'foreign')).status).toBe(404);
  expect((await supertest(app).get('/api/local-bridge/direct-print/jobs/job/document').set('Authorization', 'Bearer bearer')).status).toBe(404);
  const claim = await supertest(app).post('/api/local-bridge/direct-print/jobs/job/claim').set('Authorization', 'Bearer bearer').send({});
  expect(claim.status).toBe(200);
  const document = await supertest(app).get('/api/local-bridge/direct-print/jobs/job/document').set('Authorization', 'Bearer bearer');
  expect(document.status).toBe(200);
  expect(document.body.data).toMatchObject({ documentType: 'profile_test', profileName: 'Office', queueName: 'queue-secret', mediaKind: 'label' });
  expect(document.body.data).not.toHaveProperty('tokenHash');
});
test("one full package ticket set creates one frozen print job and no business writes", async () => {
  const response = await enqueue(); expect(response.status).toBe(202);
  expect(writes).toHaveLength(1); expect(writes[0]).toMatchObject({ table: "direct_print_jobs", value: { documentType: "package_ticket", copies: 2, printContext: { shipmentId: "shipment", packageId: null, source: frozenSource } } });
  expect(wake).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledWith(rows.local_bridge_agents[0].tokenHash);
});
test('UPS label reprint queues only the existing purchased image and blocks canceled labels', async () => {
  rows.printer_profiles[0].printerType = 'shipping_label';
  rows.printer_profiles[0].supportedDocuments = ['ups_label'];
  rows.local_bridge_agents[0].agentVersion = '1.0.26';
  const route = '/api/fulfillment/shipments/shipment/ups-labels/purchase/packages/package-a/direct-print';
  const body = { printerProfileId: 'printer', requestKey: 'label-once', copies: 1 };
  const first = await supertest(app).post(route).set('x-staff', 'yes').send(body);
  expect(first.status).toBe(202);
  expect(writes).toHaveLength(1);
  expect(writes[0].value).toMatchObject({ documentType: 'ups_label',
    printContext: { shipmentId: 'shipment', purchaseId: 'purchase', packageId: 'package-a' } });
  const replay = await supertest(app).post(route).set('x-staff', 'yes').send(body);
  expect(replay.status).toBe(200); expect(writes).toHaveLength(1);
  rows.direct_print_jobs[0].status = 'claimed';
  const image = await supertest(app).get('/api/local-bridge/direct-print/jobs/job/document').set('Authorization', 'Bearer bearer');
  expect(image.status).toBe(200);
  expect(image.body.data).toMatchObject({ documentType: 'ups_label', trackingNumber: '1ZPKG', labelFormat: 'PNG' });
  rows.ups_label_purchases[0].status='VOID_ACCEPTED';
  const canceled = await supertest(app).post(route).set('x-staff', 'yes').send({ ...body, requestKey: 'label-after-void' });
  expect(canceled.status).toBe(409); expect(writes).toHaveLength(1);
  expect(readUpsPackageLabel).not.toHaveBeenCalled();
});
test.each(['test', 'unknown'])('UPS %s label cannot be queued for direct print', async environment => {
  rows.printer_profiles[0].printerType = 'shipping_label';
  rows.printer_profiles[0].supportedDocuments = ['ups_label'];
  rows.local_bridge_agents[0].agentVersion = '1.0.26';
  rows.ups_label_purchases[0].environment=environment;
  const result = await supertest(app).post('/api/fulfillment/shipments/shipment/ups-labels/purchase/packages/package-a/direct-print')
    .set('x-staff', 'yes').send({ printerProfileId: 'printer', requestKey: `blocked-${environment}`, copies: 1 });
  expect(result.status).toBe(409);
  expect(writes).toHaveLength(0);
});
test("stable replay keeps the frozen job and wakes its original agent", async () => {
  await enqueue(); source.mockImplementation(async () => { throw new Error("Live source changed"); });
  rows.direct_print_jobs[0].agentId = "original-agent";
  rows.local_bridge_agents.push({ id: "original-agent", organizationId: "org", status: "active", tokenHash: "original-hash" });
  const replay = await enqueue(); expect(replay.status).toBe(200); expect(replay.body.data.duplicate).toBe(true);
  expect(source).toHaveBeenCalledTimes(1); expect(writes).toHaveLength(1);
  expect(wake).toHaveBeenCalledTimes(2);
  expect(wake).toHaveBeenLastCalledWith("original-hash");
});
test.each([{ copies: 3 }, { documentType: "packing_slip" }, { printerProfileId: "other" }, { packageId: "package-a" }])("reused key rejects changed semantics %j", async (change) => {
  await enqueue(); expect((await enqueue({ ...payload, ...change } as any)).status).toBe(409); expect(writes).toHaveLength(1);
});
test("cross-resource and cross-type key collisions conflict, not return unrelated jobs", async () => {
  await enqueue(); expect((await enqueue(payload, "other-shipment")).status).toBe(409);
  rows.direct_print_jobs[0].documentType = "traveler"; expect((await enqueue()).status).toBe(409);
});
test("rejects unsupported old profiles/agents, foreign tenants/packages, and operator HTML", async () => {
  rows.printer_profiles[0].supportedDocuments = ["traveler", "quick_note"]; expect((await enqueue()).status).toBe(409);
  rows.printer_profiles[0].supportedDocuments = ["package_ticket"]; rows.local_bridge_agents[0].agentVersion = "1.0.24"; expect((await enqueue()).status).toBe(409);
  rows.local_bridge_agents[0].agentVersion = "1.0.25"; expect((await enqueue(payload, "shipment", "other-org")).status).toBe(404);
  expect((await enqueue({ ...payload, packageId: "foreign" } as any)).status).toBe(404);
  expect((await enqueue({ ...payload, html: "<p>untrusted</p>" } as any)).status).toBe(400); expect(writes).toHaveLength(0);
});
test.each([0, 100, 1.5, "2"])("rejects invalid copies %j before any source/write", async (copies) => {
  expect((await enqueue({ ...payload, copies } as any)).status).toBe(400); expect(source).not.toHaveBeenCalled(); expect(writes).toHaveLength(0);
});
test("foreign shipment and missing package set cannot freeze a printable job", async () => {
  expect((await enqueue(payload, "foreign-shipment")).status).toBe(404);
  source.mockImplementation(async () => ({ ...frozenSource, packages: [] }));
  expect((await enqueue()).status).toBe(409); expect(writes).toHaveLength(0);
});
test("public destination DTO excludes all queue/token fields and requires staff auth", async () => {
  const path = "/api/fulfillment/shipping-print-destinations?documentType=package_ticket";
  expect((await supertest(app).get(path)).status).toBe(401);
  const response = await supertest(app).get(path).set("x-staff", "yes"); expect(response.status).toBe(200);
  expect(response.body.data[0]).toMatchObject({ id: "printer", available: true }); expect(JSON.stringify(response.body)).not.toContain("queue-secret"); expect(response.body.data[0]).not.toHaveProperty("agentId");
});
test("shipping claimed source enforces bearer, org, assigned agent, claimed status, and explicit type", async () => {
  await enqueue(); const path = "/api/local-bridge/direct-print/jobs/job/document";
  expect((await supertest(app).get(path)).status).toBe(401);
  const get = () => supertest(app).get(path).set("Authorization", "Bearer bearer");
  expect((await get()).status).toBe(404);
  const job = rows.direct_print_jobs[0]; job.status = "claimed";
  const valid = await get(); expect(valid.status).toBe(200); expect(valid.body.data).toMatchObject({ jobId: "job", source: frozenSource, documentType: "package_ticket", copies: 2 });
  expect((await supertest(app).get("/api/local-bridge/direct-print/jobs/job/traveler").set("Authorization", "Bearer bearer")).status).toBe(404);
  for (const [field, wrong] of [["organizationId", "foreign"], ["agentId", "foreign-agent"], ["status", "submitted"], ["documentType", "traveler"]]) {
    const saved = job[field]; job[field] = wrong; expect((await get()).status).toBe(404); job[field] = saved;
  }
  expect(source).toHaveBeenCalledTimes(1);
});
test("old agents cannot list or claim shipping jobs and unknown types never dispatch", async () => {
  await enqueue(); rows.local_bridge_agents[0].agentVersion = "1.0.24";
  const list = await supertest(app).get("/api/local-bridge/direct-print/jobs").set("Authorization", "Bearer bearer"); expect(list.body.data).toEqual([]);
  const claim = () => supertest(app).post("/api/local-bridge/direct-print/jobs/job/claim").set("Authorization", "Bearer bearer").send({});
  expect((await claim()).status).toBe(409); expect(rows.direct_print_jobs[0].status).toBe("queued");
  rows.local_bridge_agents[0].agentVersion = "1.0.25";
  const accepted = await claim(); expect(accepted.status).toBe(200); expect(accepted.body.data.travelerUrl).toBe("https://dev.printershero.com/print-agent/documents/job");
  rows.direct_print_jobs[0].status = "queued"; rows.direct_print_jobs[0].documentType = "unknown"; expect((await claim()).status).toBe(409);
});
test("claimed source rejects malformed, wrong tenant/resource/package snapshots rather than falling back live", async () => {
  await enqueue(); const job = rows.direct_print_jobs[0]; job.status = "claimed";
  for (const context of [{ shipmentId: "shipment", packageId: null, source: {} },
    { shipmentId: "shipment", packageId: null, source: { ...frozenSource, organizationId: "foreign" } },
    { shipmentId: "wrong-shipment", packageId: null, source: frozenSource },
    { shipmentId: "shipment", packageId: "foreign", source: frozenSource }]) {
    job.printContext = context;
    expect((await supertest(app).get("/api/local-bridge/direct-print/jobs/job/document").set("Authorization", "Bearer bearer")).status).toBe(409);
  }
  expect(source).toHaveBeenCalledTimes(1);
});
test("closed request and semantic/version helpers preserve intentional old capabilities", () => {
  expect(supportsShippingDocumentAgent("1.0.24")).toBe(false); expect(supportsShippingDocumentAgent("1.0.25")).toBe(true);
  expect(supportsUpsLabelAgent('1.0.25')).toBe(false); expect(supportsUpsLabelAgent('1.0.26')).toBe(true);
  expect(supportedAgentDocumentTypes('1.0.25')).not.toContain('ups_label');
  expect(supportedAgentDocumentTypes('1.0.26')).toContain('ups_label');
  expect(upsLabelDirectPrintRequestSchema.safeParse({ printerProfileId: 'printer', requestKey: 'once', copies: 1 }).success).toBe(true);
  expect(claimedUpsLabelSchema.safeParse({ jobId: 'job', documentType: 'ups_label', purchaseId: 'purchase',
    packageId: 'package', trackingNumber: '1ZPKG', labelFormat: 'GIF', labelBase64: 'R0lGODlh', copies: 1 }).success).toBe(true);
  expect(supportedAgentDocumentTypes("1.0.23")).toEqual(["traveler", "pickup_traveler"]);
  expect(shippingDirectPrintRequestSchema.safeParse({ ...payload, documentType: "unknown" }).success).toBe(false);
  expect(shippingDirectPrintRequestSchema.safeParse({ ...payload, documentType: "packing_slip", packageId: "a" }).success).toBe(false);
  expect(matchesShippingPrintRequest({ documentType: "package_ticket", destinationId: "printer", copies: 2, printContext: { shipmentId: "shipment", packageId: null, source: { changed: true } } }, "shipment", payload as any)).toBe(true);
});
