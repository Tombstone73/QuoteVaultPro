import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import express from "express";
import request from "supertest";

const readArtworkFileForOrganization = jest.fn<(...args: any[]) => Promise<any>>();
const requestArtworkDerivativeRecovery = jest.fn<(...args: any[]) => Promise<void>>();
const selectArtworkContent=jest.fn(async(i:any)=>({fileRecordId:i.fileRecordId,variant:i.variant,status:'missing'}));
const reviewArtworkRecovery=jest.fn(async()=>({revision:'fixture-revision',details:{},summary:'Retry'}));
jest.unstable_mockModule('../db',()=>({db:{transaction:(run:any)=>run({})}}));
const inspectArtworkPdfSize = jest.fn<(...args: any[]) => Promise<any>>();
class ArtworkOriginalAccessError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number) { super(code); }
}
let registerArtworkAccessRoutes: any;

jest.unstable_mockModule("../services/artwork/ArtworkFileAccessService", () => ({
  readArtworkFileForOrganization,
  ArtworkOriginalAccessError,
}));
jest.unstable_mockModule("../services/artwork/requestArtworkDerivativeRecovery", () => ({
  requestArtworkDerivativeRecovery,selectArtworkContent,reviewArtworkRecovery,
}));
jest.unstable_mockModule("../tenantContext", () => ({
  getRequestOrganizationId: (req: any) => req.organizationId,
}));

beforeAll(async () => {
  ({ registerArtworkAccessRoutes } = await import("../routes/artworkAccess.routes"));
});

function buildApp(options: { authenticated?: boolean; internal?: boolean; organizationId?: string } = {}) {
  const app = express();
  app.use(express.json());
  const isAuthenticated = (req: any, res: any, next: any) => {
    if (options.authenticated === false) return res.status(401).json({ message: "Unauthorized" });
    req.user = { id: "user_1" };
    return next();
  };
  const tenantContext = (req: any, _res: any, next: any) => {
    req.organizationId = options.organizationId ?? "org_1";
    req.orgRole='admin';
    return next();
  };
  const assertInternalUser = (_req: any, res: any) => options.internal === false
    ? (res.status(403).json({ message: "Forbidden" }), false)
    : true;
  registerArtworkAccessRoutes(app, { isAuthenticated, tenantContext, assertInternalUser }, {
    readArtworkFileForOrganization,
    requestArtworkDerivativeRecovery,
    inspectArtworkPdfSize,
  });
  return app;
}

describe("artwork access route", () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test("PDF inspection passes only validated file identity, actor and tenant", async () => {
    inspectArtworkPdfSize.mockResolvedValue({ status: "succeeded", pages: [] });
    const response = await request(buildApp()).post("/api/artwork/pdf-size").send({ uploadId: "00000000-0000-4000-8000-000000000001" });
    expect(response.status).toBe(200);
    expect(inspectArtworkPdfSize).toHaveBeenCalledWith({ organizationId: "org_1", userId: "user_1", source: { uploadId: "00000000-0000-4000-8000-000000000001" } });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  test("PDF inspection rejects traversal, arbitrary paths, unauthenticated and portal users", async () => {
    expect((await request(buildApp()).post("/api/artwork/pdf-size").send({ uploadId: "../secret" })).status).toBe(400);
    expect((await request(buildApp()).post("/api/artwork/pdf-size").send({ fileRecordId: "fr_1", path: "/secret" })).status).toBe(400);
    expect((await request(buildApp({ authenticated: false })).post("/api/artwork/pdf-size").send({ fileRecordId: "fr_1" })).status).toBe(401);
    expect((await request(buildApp({ internal: false })).post("/api/artwork/pdf-size").send({ fileRecordId: "fr_1" })).status).toBe(403);
    expect(inspectArtworkPdfSize).not.toHaveBeenCalled();
  });

  test("PDF inspection failures return only the nonblocking public error", async () => {
    inspectArtworkPdfSize.mockRejectedValueOnce(new Error("private storage details"));
    const response = await request(buildApp()).post("/api/artwork/pdf-size").send({ fileRecordId: "fr_1" });
    expect(response.status).toBe(422);
    expect(response.body).toEqual({ message: "Dimensions unavailable." });
  });

  test("returns 401 before the canonical reader is called", async () => {
    const response = await request(buildApp({ authenticated: false })).get("/api/artwork/file-records/fr_1/content");
    expect(response.status).toBe(401);
    expect(readArtworkFileForOrganization).not.toHaveBeenCalled();
    expect(requestArtworkDerivativeRecovery).not.toHaveBeenCalled();
  });

  test("returns 403 for a non-internal identity", async () => {
    const response = await request(buildApp({ internal: false })).get("/api/artwork/file-records/fr_1/content");
    expect(response.status).toBe(403);
    expect(readArtworkFileForOrganization).not.toHaveBeenCalled();
    expect(requestArtworkDerivativeRecovery).not.toHaveBeenCalled();
  });

  test("passes tenant-scoped identity and derivative variant to the canonical reader", async () => {
    readArtworkFileForOrganization.mockResolvedValue({ buffer: Buffer.from("png"), mimeType: "image/png", filename: "logo.png" });
    const response = await request(buildApp({ organizationId: "org_7" })).get("/api/artwork/file-records/fr_7/content?variant=thumbnail");
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("image/png");
    expect(readArtworkFileForOrganization).toHaveBeenCalledWith({ organizationId: "org_7", fileRecordId: "fr_7", variant: "thumbnail" });
  });

  test("serves canonical originals as an attachment when a download is requested", async () => {
    readArtworkFileForOrganization.mockResolvedValue({ buffer: Buffer.from("pdf"), mimeType: "application/pdf", filename: "artwork.pdf" });
    const response = await request(buildApp({ organizationId: "org_7" })).get("/api/artwork/file-records/fr_7/content?download=1");
    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"]).toContain("attachment");
    expect(response.headers["content-type"]).toContain("application/pdf");
    expect(readArtworkFileForOrganization).toHaveBeenCalledWith({ organizationId: "org_7", fileRecordId: "fr_7", variant: "original" });
  });

  test("treats cross-tenant, unknown, or non-ready records as 404", async () => {
    readArtworkFileForOrganization.mockResolvedValue(null);
    const response = await request(buildApp({ organizationId: "org_other" })).get("/api/artwork/file-records/fr_1/content?variant=preview");
    expect(response.status).toBe(404);
    expect(readArtworkFileForOrganization).toHaveBeenCalledWith({ organizationId: "org_other", fileRecordId: "fr_1", variant: "preview" });
    expect(requestArtworkDerivativeRecovery).toHaveBeenCalledWith({ organizationId: "org_other", fileRecordId: "fr_1", variant: "preview" },'fixture-revision');
  });

  test("only missing derivatives request targeted recovery; original reads never do", async () => {
    readArtworkFileForOrganization.mockResolvedValue(null);
    const app = buildApp();
    expect((await request(app).get("/api/artwork/file-records/fr_1/content")).status).toBe(404);
    expect(requestArtworkDerivativeRecovery).not.toHaveBeenCalled();
    expect((await request(app).get("/api/artwork/file-records/fr_1/content?variant=thumbnail")).status).toBe(404);
    expect(requestArtworkDerivativeRecovery).toHaveBeenCalledTimes(1);
    expect(requestArtworkDerivativeRecovery).toHaveBeenCalledWith({ organizationId: "org_1", fileRecordId: "fr_1", variant: "thumbnail" },'fixture-revision');
  });

  test("distinguishes a missing original from temporary storage failure after authentication", async () => {
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      readArtworkFileForOrganization.mockRejectedValueOnce(new ArtworkOriginalAccessError("ARTWORK_ORIGINAL_MISSING", 404));
      const missing = await request(buildApp()).get("/api/artwork/file-records/fr_1/content?variant=original");
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe("ARTWORK_ORIGINAL_MISSING");
      readArtworkFileForOrganization.mockRejectedValueOnce(new ArtworkOriginalAccessError("ARTWORK_STORAGE_UNAVAILABLE", 503));
      const unavailable = await request(buildApp()).get("/api/artwork/file-records/fr_1/content?variant=original");
      expect(unavailable.status).toBe(503);
      expect(unavailable.body.code).toBe("ARTWORK_STORAGE_UNAVAILABLE");
      readArtworkFileForOrganization.mockRejectedValueOnce(new ArtworkOriginalAccessError("ARTWORK_ORIGINAL_RESTORING", 409));
      const restoring = await request(buildApp()).get("/api/artwork/file-records/fr_1/content?variant=original");
      expect(restoring.status).toBe(409);
      expect(restoring.body.message).toContain("restoration");
    } finally { errorLog.mockRestore(); }
  });

  test("a recovery scheduling failure does not change the missing-file response", async () => {
    readArtworkFileForOrganization.mockResolvedValue(null);
    requestArtworkDerivativeRecovery.mockRejectedValueOnce(new Error("queue unavailable"));
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request(buildApp()).get("/api/artwork/file-records/fr_1/content?variant=preview");
      expect(response.status).toBe(404);
      expect(response.body.message).toBe("Artwork file is unavailable.");
    } finally {
      errorLog.mockRestore();
    }
  });
});
