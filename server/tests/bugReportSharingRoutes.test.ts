import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import { inflateRawSync } from "node:zlib";
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {staffOperationsFor} from '../operations';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const jpeg = Buffer.from([255, 216, 255, 0]);
const downloadFile = jest.fn<(path: string) => Promise<Buffer>>();
const getCurrentReviewForBugReport = jest.fn<(...args: any[]) => Promise<any>>();
const select = jest.fn<(columns: Record<string, unknown>) => unknown>();
let report: Record<string, unknown>;
let notes: Record<string, unknown>[];
const dialect = new PgDialect();

function zipEntries(buffer: Buffer): Map<string, Buffer> {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("Missing ZIP central directory");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map<string, Buffer>();
  for (let index = 0; index < count; index++) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    const dataOffset = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const stored = buffer.subarray(dataOffset, dataOffset + compressed);
    entries.set(name, method === 8 ? inflateRawSync(stored) : stored);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

jest.unstable_mockModule("../db", () => ({ db: { select } }));
jest.unstable_mockModule('../services/assistant/assistantToolAdapters',()=>({createStage2AssistantToolAdapters:()=>({})}));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule("../supabaseStorage", () => ({
  isSupabaseConfigured: () => true,
  SupabaseStorageService: class { downloadFile = downloadFile; },
}));
jest.unstable_mockModule("../storage/aiReviews.repo", () => ({
  DrizzleAiReviewsRepository: class { getCurrentReviewForBugReport = getCurrentReviewForBugReport; },
  toAiReviewDto: (value: unknown) => value,
}));

let registerBugReportRoutes: (app: express.Express, middleware: { isAuthenticated: express.RequestHandler; tenantContext: express.RequestHandler }) => void;

beforeAll(async () => {
  registerBugReportRoutes = (await import("../routes/bugReports")).registerBugReportRoutes;
});

function appFor(orgId: string, role: string, authenticated = true) {
  const app = express();
  registerBugReportRoutes(app, {
    isAuthenticated: (req, res, next) => {
      if (!authenticated) return res.status(401).json({ message: "Unauthorized" });
      req.user = { id: "user_1", email: "admin@example.com" } as typeof req.user;
      next();
    },
    tenantContext: (req, _res, next) => {
      req.organizationId = orgId;
      req.orgRole = role;
      next();
    },
  });
  return app;
}

describe("bug report sharing routes", () => {
  it('mounts only tenant-admin report business contracts, with status and note fields restricted',async()=>{
    const ops=staffOperationsFor(appFor('org_1','admin'));
    const actor={userId:'user_1',organizationId:'org_1',organizationRole:'admin',permissions:[]};
    expect((await ops.discover(actor)).map(op=>op.id)).toEqual(['bugReports.addNote','bugReports.create','bugReports.detail','bugReports.list','bugReports.notes','bugReports.package','bugReports.screenshotFile','bugReports.screenshots','bugReports.setStatus','bugReports.shareText','bugReports.stageScreenshot']);
    expect((await ops.discover({...actor,organizationRole:'manager'})).map(op=>op.id)).toEqual(['bugReports.create','bugReports.stageScreenshot']);
    expect((await ops.inspect('bugReports.setStatus',actor)).choices.status).toEqual(['open','in_review','resolved','closed']);
    for(const input of [{id:'a',status:'bogus'},{id:'a',status:'open',orgId:'foreign'},{id:'a',status:'open',severity:'critical'}]) await expect(ops.preview('bugReports.setStatus',actor,input)).rejects.toMatchObject({status:400});
    await expect(ops.preview('bugReports.addNote',actor,{id:'a',note:'x'.repeat(2001)})).rejects.toMatchObject({status:400});
    expect(select).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SUPABASE_URL = "https://storage.example.com";
    report = {
      id: "bug_1", referenceNumber: "B-0042", type: "bug", title: "Save fails", description: "Save did not work",
      severity: "high", status: "open", url: "https://dev.printershero.com/orders/42", userAgent: "Browser",
      screenWidth: 1000, screenHeight: 800, createdAt: new Date("2026-12-03T10:00:00Z"), createdByEmail: "reporter@example.com",
      metadata: {}, screenshotUrl: null, screenshotUrls: [], screenshotAttachments: [],
    };
    notes = [{ note: "Reproduced", createdAt: new Date("2026-12-03T11:00:00Z"), createdByEmail: "admin@example.com" }];
    getCurrentReviewForBugReport.mockResolvedValue(null);
    select.mockImplementation((columns) => ({
      from: () => ({
        where: (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => {
          const params = dialect.sqlToQuery(condition).params;
          const accessible = params.includes("org_1") && params.includes("bug_1");
          return {
             limit: async () => accessible && (columns.referenceNumber || columns.screenshotAttachments) ? [report] : [],
            orderBy: async () => accessible && columns.note ? notes : [],
          };
        },
      }),
    }));
    downloadFile.mockImplementation(async (objectPath) => objectPath.endsWith("first.png") ? png : jpeg);
  });

  it("requires authentication and an admin or owner role before any data read", async () => {
    expect((await request(appFor("org_1", "admin", false)).get("/api/bug-reports/bug_1/share-text")).status).toBe(401);
    expect((await request(appFor("org_1", "member")).get("/api/bug-reports/bug_1/share-text")).status).toBe(403);
    expect((await request(appFor("org_1", "member")).get("/api/bug-reports/bug_1/report-package")).status).toBe(403);
    expect(select).not.toHaveBeenCalled();
  });

  it("returns 404 for another organization's report and never reads its screenshots", async () => {
    expect((await request(appFor("org_2", "admin")).get("/api/bug-reports/bug_1/share-text")).status).toBe(404);
    expect((await request(appFor("org_2", "owner")).get("/api/bug-reports/bug_1/report-package")).status).toBe(404);
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("serves redacted text without changing the report", async () => {
    report.description = "token=private123";
    const response = await request(appFor("org_1", "owner")).get("/api/bug-reports/bug_1/share-text");
    expect(response.status).toBe(200);
    expect(response.text).toContain("B-0042");
    expect(response.text).toContain("Reproduced");
    expect(response.text).not.toContain("private123");
    expect(getCurrentReviewForBugReport).toHaveBeenCalledWith("org_1", "bug_1");
    expect(report.status).toBe("open");
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });

  it('serves scoped legacy bytes only, without reading or changing business rows',async()=>{
    const folder=createHash('sha256').update('org_1').digest('hex')+'-'+randomUUID(),dir=path.resolve('uploads','bug-screenshots',folder),url=`/api/bug-reports/screenshot/file/${folder}/fixture.png`;
    await mkdir(dir,{recursive:true});try {
      await writeFile(path.join(dir,'fixture.png'),png);
      await request(appFor('org_1','member')).get(url).expect(403);await request(appFor('org_2','admin')).get(url).expect(404);
      const response=await request(appFor('org_1','admin')).get(url).expect(200);expect(response.body).toEqual(png);expect(response.headers['cache-control']).toBe('private, no-store');expect(select).not.toHaveBeenCalled();
    } finally {await rm(dir,{recursive:true,force:true});}
  });

  it('gateway returns non-secret file routes; only an authorized browser fetch reads storage',async()=>{
    const signed='https://storage.example.com/storage/v1/object/sign/titan-private/org_org_1/bug-screenshots/temp/first.png?token=secret';
    report.screenshotUrls=[signed,'org_other/bug-screenshots/temp/other.png','https://other.example/image.png?token=secret'];
    const app=appFor('org_1','admin'),ops=staffOperationsFor(app);
    const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
    const gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
    const dispatch=(operation:string,args:Record<string,unknown>,role='admin',org='org_1')=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope:{organizationId:org,userId:'user_1'},actor:{userId:'user_1',organizationRole:role},permissions:['assistant.internal_staff'],conversationId:'test'} as any});
    const screens=await dispatch('bugReports.screenshots',{id:'bug_1'});
    expect(screens).toMatchObject({status:'succeeded',result:{data:[{url:'/api/bug-reports/bug_1/screenshots/0'}]}});
    for(const [op,args] of [['bugReports.package',{id:'bug_1'}],['bugReports.screenshotFile',{id:'bug_1',index:0}]] as const){
      const handoff=await dispatch(op,args);expect(handoff).toMatchObject({status:'succeeded',result:{data:{requiresAuthentication:true}}});expect(JSON.stringify(handoff)).not.toMatch(/token|storage\.example|org_org_1|secret/);
      expect((await dispatch(op,args,'member')).status).not.toBe('succeeded');expect((await dispatch(op,args,'admin','org_2')).status).not.toBe('succeeded');
    }
    expect(downloadFile).not.toHaveBeenCalled();
    await request(appFor('org_1','member')).get('/api/bug-reports/bug_1/screenshots/0').expect(403);
    await request(appFor('org_2','admin')).get('/api/bug-reports/bug_1/screenshots/0').expect(404);
    expect(downloadFile).not.toHaveBeenCalled();
    const delivered=await request(app).get('/api/bug-reports/bug_1/screenshots/0').expect(200);
    expect(delivered.body).toEqual(png);expect(downloadFile).toHaveBeenCalledWith('org_org_1/bug-screenshots/temp/first.png');
  });

  it("packages multiple original image formats and reports a missing image", async () => {
    report.screenshotAttachments = [
      { filename: "first.png", mimeType: "image/png", size: 9, storagePath: "org_org_1/bug-screenshots/temp/first.png", displayOrder: 0 },
      { filename: "second.jpg", mimeType: "image/jpeg", size: 4, storagePath: "org_org_1/bug-screenshots/temp/second.jpg", displayOrder: 1 },
      { filename: "missing.png", mimeType: "image/png", size: 9, storagePath: "org_org_1/bug-screenshots/temp/missing.png", displayOrder: 2 },
    ];
    downloadFile.mockImplementation(async (objectPath) => {
      if (objectPath.endsWith("missing.png")) throw new Error("Not found");
      return objectPath.endsWith("first.png") ? png : jpeg;
    });
    const response = await request(appFor("org_1", "admin")).get("/api/bug-reports/bug_1/report-package").buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => callback(null, Buffer.concat(chunks)));
    });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("application/zip");
    expect(response.headers["x-report-screenshots-included"]).toBe("2");
    expect(response.headers["x-report-screenshots-unavailable"]).toBe("1");
    expect(response.headers["access-control-expose-headers"]).toContain("X-Report-Screenshots-Unavailable");
    const entries = zipEntries(response.body as Buffer);
    expect(entries.get("screenshots/screenshot-1.png")).toEqual(png);
    expect(entries.get("screenshots/screenshot-2.jpg")).toEqual(jpeg);
    expect(entries.get("unavailable-screenshots.txt")?.toString()).toContain("Screenshot 3");
    expect(entries.get("report.txt")?.toString()).toContain("B-0042");
    expect(report.status).toBe("open");
  });
});
