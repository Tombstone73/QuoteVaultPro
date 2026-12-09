import { jest, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import sharp from "sharp";
import { assets } from "@shared/schema";
import {
  INVOICE_LOGO_DATA_URL_MESSAGE,
  INVOICE_LOGO_MAX_BYTES,
  INVOICE_LOGO_TOO_LARGE_MESSAGE,
} from "@shared/companyInfoInvoiceBranding";

let storedSettings: any = null;

const getCompanySettings = jest.fn<(...args: any[]) => Promise<any>>();
const createCompanySettings = jest.fn<(...args: any[]) => Promise<any>>();
const updateCompanySettings = jest.fn<(...args: any[]) => Promise<any>>();
const finalizeUpload = jest.fn<(...args: any[]) => Promise<any>>();
const enrichAssetWithUrls = jest.fn<(...args: any[]) => Promise<any>>();
const getAssetById = jest.fn<(...args: any[]) => Promise<any>>();
const transaction = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule("../db", () => ({ db: { transaction } }));

jest.unstable_mockModule("../storage", () => ({
  storage: {
    getCompanySettings,
    createCompanySettings,
    updateCompanySettings,
  },
}));

jest.unstable_mockModule("../tenantContext", () => ({
  getRequestOrganizationId: (req: any) => req.organizationId,
}));

jest.unstable_mockModule("../services/storage/StorageApplicationService", () => ({
  storageApplicationService: {
    finalizeUpload,
  },
}));

jest.unstable_mockModule("../services/assets/enrichAssetWithUrls", () => ({
  enrichAssetWithUrls,
}));

jest.unstable_mockModule("../services/assets/AssetRepository", () => ({
  assetRepository: {
    getAssetById,
  },
}));

let registerCompanySettingsRoutes: any;

function mockLogoTransaction() {
  let selected: any;
  const tx = {
    execute: jest.fn(async () => {}),
    select: jest.fn(() => ({ from: () => ({ innerJoin:()=>({where:()=>({limit:()=>({for:async()=>selected?[{fileRecordId:selected.fileRecordId,checksum:selected.sha256}]:[]})})}), where: () => ({ limit: async () => storedSettings ? [storedSettings] : [] }) }) })),
    update: jest.fn(() => ({ set: (values: any) => ({ where: () => ({ returning: async () => {
      await updateCompanySettings(storedSettings.organizationId, storedSettings.id, Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)));
      return [storedSettings];
    } }) }) })),
    insert: jest.fn((table: any) => ({ values: (values: any) => ({ returning: async () => {
      if (table === assets) { selected={ id: "asset_1", ...values };return [selected]; }
      const { organizationId, ...data } = values;
      await createCompanySettings(organizationId, data);
      return [storedSettings];
    } }) })),
  };
  transaction.mockImplementation(async (callback: any) => callback(tx));
  return tx;
}

beforeAll(async () => {
  const routeModule = await import("../routes/companySettings.routes");
  registerCompanySettingsRoutes = routeModule.registerCompanySettingsRoutes;
});

function buildApp(options: { orgRole?: string; orgId?: string } = {}) {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  const isAuthenticated = (req: any, _res: any, next: any) => {
    req.user = { id: "user_1", email: "admin@example.test", role: "admin" };
    next();
  };
  const tenantContext = (req: any, _res: any, next: any) => {
    req.organizationId = options.orgId ?? "org_1";
    req.orgRole = options.orgRole ?? "admin";
    next();
  };
  const requireOrgOwnerAdmin = (req: any, res: any, next: any) => {
    if (req.orgRole === "owner" || req.orgRole === "admin") return next();
    return res.status(403).json({ message: "Access denied. Organization Owner or Admin role required." });
  };
  registerCompanySettingsRoutes(app, { isAuthenticated, tenantContext, requireOrgOwnerAdmin });
  return app;
}

describe("company settings routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedSettings = null;
    getCompanySettings.mockImplementation(async () => storedSettings);
    createCompanySettings.mockImplementation(async (organizationId: string, data: any) => {
      storedSettings = {
        id: "settings_1",
        organizationId,
        taxRate: "0",
        defaultMargin: "0",
        ...data,
      };
      return storedSettings;
    });
    updateCompanySettings.mockImplementation(async (organizationId: string, id: string, data: any) => {
      storedSettings = {
        ...(storedSettings ?? { id, organizationId, taxRate: "0", defaultMargin: "0" }),
        ...data,
        id,
        organizationId,
      };
      return storedSettings;
    });
    getAssetById.mockResolvedValue(null);
    enrichAssetWithUrls.mockImplementation(async (asset: any) => asset);
    transaction.mockReset();
    mockLogoTransaction();
  });

  test("GET returns a safe normalized empty shape when no settings row exists", async () => {
    const response = await request(buildApp()).get("/api/company-settings");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: null,
      companyName: "",
      companyDisplayName: null,
      upsShippingHandlingFeeCents: 0,
      physicalAddress: {},
      remittanceAddress: { enabled: false },
      invoiceLogoUrl: null,
      invoicePaymentInstructions: null,
      invoiceFooterNote: null,
      checksPayableTo: null,
    });
  });

  test("saves tenant handling fees and preserves them on saves that omit the fee", async () => {
    const app = buildApp();
    const created = await request(app).post("/api/company-settings").send({ upsShippingHandlingFeeCents: 250 });
    expect(created.status).toBe(200);
    expect(created.body.upsShippingHandlingFeeCents).toBe(250);
    expect(createCompanySettings).toHaveBeenCalledWith("org_1", expect.objectContaining({ upsShippingHandlingFeeCents: 250 }));

    for (const response of [
      await request(app).patch("/api/company-settings/settings_1").send({ companyDisplayName: "Updated name" }),
      await request(app).post("/api/company-settings").send({ companyDisplayName: "Older client" }),
    ]) {
      expect(response.status).toBe(200);
      expect(response.body.upsShippingHandlingFeeCents).toBe(250);
    }
    expect(updateCompanySettings.mock.calls.every(([, , payload]) => !Object.hasOwn(payload, "upsShippingHandlingFeeCents"))).toBe(true);

    const cleared = await request(app).patch("/api/company-settings/settings_1").send({ upsShippingHandlingFeeCents: 0 });
    expect(cleared.body.upsShippingHandlingFeeCents).toBe(0);
  });

  test.each([-1, 1.5, 2_147_483_648])("rejects invalid UPS handling fee cents: %s", async upsShippingHandlingFeeCents => {
    const response = await request(buildApp()).post("/api/company-settings").send({ upsShippingHandlingFeeCents });
    expect(response.status).toBe(400);
    expect(createCompanySettings).not.toHaveBeenCalled();
  });

  test("GET includes displayable logo preview URL when invoice logo asset is saved", async () => {
    storedSettings = {
      id: "settings_1",
      organizationId: "org_1",
      companyName: "Acme Print",
      invoiceLogoAssetId: "asset_1",
      invoiceLogoUrl: "uploads/private/logo.png",
    };
    getAssetById.mockResolvedValue({
      id: "asset_1",
      organizationId: "org_1",
      fileName: "logo.png",
      mimeType: "image/png",
    });
    enrichAssetWithUrls.mockResolvedValue({
      id: "asset_1",
      previewUrl: "/objects/uploads/org_1/invoice-logo/logo-preview.png",
      originalUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
      fileUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
    });

    const response = await request(buildApp()).get("/api/company-settings");

    expect(response.status).toBe(200);
    expect(getAssetById).toHaveBeenCalledWith("org_1", "asset_1");
    expect(response.body).toMatchObject({
      invoiceLogoAssetId: "asset_1",
      invoiceLogoUrl: "uploads/private/logo.png",
      invoiceLogoPreviewUrl: "/objects/uploads/org_1/invoice-logo/logo-preview.png",
      invoiceLogoOriginalUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
      invoiceLogoDisplayUrl: "/objects/uploads/org_1/invoice-logo/logo-preview.png",
    });
  });

  test("uses the canonical original when the derivative is pending and hides an asset outside the organization", async () => {
    storedSettings = { id: "settings_1", organizationId: "org_1", invoiceLogoAssetId: "asset_1", invoiceLogoUrl: "/objects/old-logo.png" };
    getAssetById.mockResolvedValue({ id: "asset_1", organizationId: "org_1" });
    enrichAssetWithUrls.mockResolvedValue({ id: "asset_1", previewUrl: null, originalUrl: "/objects/uploads/org_1/logo.png" });
    const available = await request(buildApp()).get("/api/company-settings");
    expect(available.body.invoiceLogoPreviewUrl).toBeNull();
    expect(available.body.invoiceLogoOriginalUrl).toBe("/objects/uploads/org_1/logo.png");
    expect(available.body.invoiceLogoDisplayUrl).toBe("/objects/uploads/org_1/logo.png");

    getAssetById.mockResolvedValue(null);
    const unavailable = await request(buildApp({ orgId: "org_2" })).get("/api/company-settings");
    expect(getAssetById).toHaveBeenCalledWith("org_2", "asset_1");
    expect(unavailable.body.invoiceLogoDisplayUrl).toBeNull();
    expect(unavailable.body.invoiceLogoOriginalUrl).toBeNull();
  });

  test("POST creates org-scoped company invoice branding settings and GET loads the same shape", async () => {
    const payload = {
      companyDisplayName: "Acme Print",
      legalCompanyName: "Acme Print LLC",
      phone: "555-0100",
      email: "billing@acme.test",
      website: "https://acme.test",
      taxId: "TAX-123",
      physicalAddress: {
        line1: "1 Shop Way",
        city: "Dayton",
        state: "OH",
        postalCode: "45402",
        country: "US",
      },
      remittanceAddress: {
        enabled: true,
        line1: "PO Box 99",
        city: "Dayton",
        state: "OH",
        postalCode: "45401",
        country: "US",
      },
      invoicePaymentInstructions: "ACH details on request.",
      invoiceFooterNote: "Thank you.",
      checksPayableTo: "Acme Print LLC",
    };

    const save = await request(buildApp()).post("/api/company-settings").send(payload);

    expect(save.status).toBe(200);
    expect(createCompanySettings).toHaveBeenCalledWith("org_1", expect.objectContaining({
      companyName: "Acme Print",
      address: "1 Shop Way\nDayton, OH 45402\nUS",
      remittanceAddress: expect.objectContaining({ enabled: true, line1: "PO Box 99" }),
      checksPayableTo: "Acme Print LLC",
    }));
    expect(storedSettings.invoicePaymentInstructions).toBe('ACH details on request.');

    const load = await request(buildApp()).get("/api/company-settings");
    expect(load.status).toBe(200);
    expect(load.body).toMatchObject({
      id: "settings_1",
      companyDisplayName: "Acme Print",
      legalCompanyName: "Acme Print LLC",
      physicalAddress: expect.objectContaining({ line1: "1 Shop Way" }),
      remittanceAddress: expect.objectContaining({ enabled: true, line1: "PO Box 99" }),
    });
  });

  test("save requires an org owner or admin", async () => {
    const response = await request(buildApp({ orgRole: "manager" }))
      .post("/api/company-settings")
      .send({ companyDisplayName: "Blocked" });

    expect(response.status).toBe(403);
    expect(createCompanySettings).not.toHaveBeenCalled();
  });

  test("invoice logo upload returns friendly JSON for oversized files", async () => {
    const response = await request(buildApp())
      .post("/api/company-settings/invoice-logo")
      .send({
        fileName: "too-large.png",
        mimeType: "image/png",
        dataBase64: Buffer.alloc(INVOICE_LOGO_MAX_BYTES + 1).toString("base64"),
      });

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      success: false,
      message: INVOICE_LOGO_TOO_LARGE_MESSAGE,
    });
    expect(finalizeUpload).not.toHaveBeenCalled();
  });

  test("rejects corrupt or falsely labeled images without writing an asset", async () => {
    const jpeg = await sharp({ create: { width: 12, height: 8, channels: 3, background: "white" } }).jpeg().toBuffer();
    for (const [mimeType, bytes] of [["image/png", Buffer.from("not an image")], ["image/png", jpeg]] as const) {
      const response = await request(buildApp()).post("/api/company-settings/invoice-logo").send({ fileName: "logo.png", mimeType, dataBase64: bytes.toString("base64") });
      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
    }
    expect(finalizeUpload).not.toHaveBeenCalled();
  });

  test("logo upload keeps owner/admin authorization", async () => {
    const response = await request(buildApp({ orgRole: "manager" })).post("/api/company-settings/invoice-logo").send({ fileName: "logo.png", mimeType: "image/png", dataBase64: "x" });
    expect(response.status).toBe(403);
    expect(finalizeUpload).not.toHaveBeenCalled();
  });

  test("rejects embedded data URLs in invoiceLogoUrl with a friendly message", async () => {
    const response = await request(buildApp())
      .post("/api/company-settings")
      .send({
        companyDisplayName: "Acme Print",
        invoiceLogoUrl: "data:image/png;base64,bG9nbw==",
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ message: INVOICE_LOGO_DATA_URL_MESSAGE });
    expect(createCompanySettings).not.toHaveBeenCalled();
  });

  test("logo upload atomically saves its org-scoped reference without other dirty fields", async () => {
    storedSettings = { id: "settings_1", organizationId: "org_1", companyName: "Original name", companyDisplayName: "Original name" };
    const tx = mockLogoTransaction();
    finalizeUpload.mockImplementation(async (options: any) => ({ linkedRecord: await options.persistLink(tx, {
      fileRecord: { id: "file_1" },
      storedObject: { objectKey: "uploads/org_1/invoice-logo/logo.png", originalFilename: "logo.png", mimeType: "image/png", sizeBytes: 178 * 1024, checksum: "hash" },
    }) }));
    enrichAssetWithUrls.mockResolvedValue({
      id: "asset_1",
      fileName: "logo.png",
      mimeType: "image/png",
      originalUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
      fileUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
      objectPath: "uploads/org_1/invoice-logo/logo.png",
    });

    const png = await sharp({ create: { width: 308, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const logo178Kb = Buffer.concat([png, Buffer.alloc(178 * 1024 - png.length)]);
    const upload = await request(buildApp())
      .post("/api/company-settings/invoice-logo")
      .send({
        fileName: "logo.png",
        mimeType: "image/png",
        dataBase64: logo178Kb.toString("base64"),
      });

    expect(upload.status).toBe(200);
    expect(upload.body).toMatchObject({
      success: true,
      assetId: "asset_1",
      invoiceLogoAssetId: "asset_1",
      invoiceLogoUrl: "/objects/uploads/org_1/invoice-logo/logo.png",
    });
    expect(upload.body.invoiceLogoUrl).not.toContain("data:image");
    expect(upload.body.previewUrl).toBe("/objects/uploads/org_1/invoice-logo/logo.png");
    expect(upload.body.settings).toMatchObject({ invoiceLogoAssetId: "asset_1", companyDisplayName: "Original name" });
    expect(storedSettings).toMatchObject({ invoiceLogoAssetId: "asset_1", companyDisplayName: "Original name" });
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(finalizeUpload).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: "org_1",
      resource: { organizationId: "org_1", resourceType: "organization", resourceId: "org_1" },
      source: expect.objectContaining({ kind: "buffer", mimeType: "image/png" }),
    }));
    expect((finalizeUpload.mock.calls[0][0] as any).source.buffer).toHaveLength(178 * 1024);

    const save = await request(buildApp())
      .post("/api/company-settings")
      .send({
        companyDisplayName: "Acme Print",
        invoiceLogoAssetId: "asset_stale",
        invoiceLogoUrl: "/objects/stale.png",
      });

    expect(save.status).toBe(200);
    const manualPayload = updateCompanySettings.mock.calls.at(-1)?.[2];
    expect(manualPayload).not.toHaveProperty("invoiceLogoAssetId");
    expect(manualPayload).not.toHaveProperty("invoiceLogoUrl");
    expect(storedSettings).toMatchObject({ invoiceLogoAssetId: "asset_1", invoiceLogoUrl: "/objects/uploads/org_1/invoice-logo/logo.png", companyDisplayName: "Acme Print" });
  });

  test("logo removal clears only the active reference and keeps owner/admin authorization", async () => {
    storedSettings = { id: "settings_1", organizationId: "org_1", companyDisplayName: "Unchanged", invoiceLogoAssetId: "asset_old", invoiceLogoUrl: "/objects/old.png", logoUrl: "/objects/old.png" };
    const tx = mockLogoTransaction();
    const denied = await request(buildApp({ orgRole: "manager" })).delete("/api/company-settings/invoice-logo");
    expect(denied.status).toBe(403);
    const removed = await request(buildApp()).delete("/api/company-settings/invoice-logo");
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ companyDisplayName: "Unchanged", invoiceLogoAssetId: null, invoiceLogoUrl: null });
    expect(tx.update).toHaveBeenCalledTimes(1);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  test("failed replacement retains the old reference, while URL enrichment failure does not undo a committed save", async () => {
    storedSettings = { id: "settings_1", organizationId: "org_1", invoiceLogoAssetId: "asset_old", invoiceLogoUrl: "/objects/old.png" };
    const png = await sharp({ create: { width: 12, height: 12, channels: 4, background: "transparent" } }).png().toBuffer();
    const app = buildApp();
    finalizeUpload.mockRejectedValueOnce(new Error("storage unavailable"));
    const failed = await request(app).post("/api/company-settings/invoice-logo")
      .send({ fileName: "logo.png", mimeType: "image/png", dataBase64: png.toString("base64") });
    expect(failed.status).toBe(400);
    expect(storedSettings.invoiceLogoAssetId).toBe("asset_old");

    const tx = mockLogoTransaction();
    finalizeUpload.mockImplementation(async (options: any) => ({ linkedRecord: await options.persistLink(tx, {
      fileRecord: { id: "file_new" },
      storedObject: { objectKey: "uploads/org_1/new.png", originalFilename: "logo.png", mimeType: "image/png", sizeBytes: png.length, checksum: "hash" },
    }) }));
    enrichAssetWithUrls.mockRejectedValue(new Error("preview service unavailable"));
    const saved = await request(app).post("/api/company-settings/invoice-logo")
      .send({ fileName: "logo.png", mimeType: "image/png", dataBase64: png.toString("base64") });
    expect(saved.status).toBe(200);
    expect(saved.body.settings.invoiceLogoAssetId).toBe("asset_1");
    expect(storedSettings.invoiceLogoAssetId).toBe("asset_1");
  });

  test("accepts a valid JPEG through canonical storage", async () => {
    finalizeUpload.mockResolvedValue({ linkedRecord: { id: "jpeg_asset", fileName: "logo.jpg", mimeType: "image/jpeg" } });
    enrichAssetWithUrls.mockResolvedValue({ id: "jpeg_asset", originalUrl: "/objects/uploads/org_1/logo.jpg", fileName: "logo.jpg", mimeType: "image/jpeg" });
    const jpeg = await sharp({ create: { width: 308, height: 300, channels: 3, background: "white" } }).jpeg().toBuffer();
    const response = await request(buildApp()).post("/api/company-settings/invoice-logo").send({ fileName: "logo.jpg", mimeType: "image/jpeg", dataBase64: jpeg.toString("base64") });
    expect(response.status).toBe(200);
    expect(finalizeUpload).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ mimeType: "image/jpeg" }) }));
  });
});
