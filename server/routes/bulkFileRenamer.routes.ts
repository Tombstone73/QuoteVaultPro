import type { Express } from "express";
import path from "node:path";
import { z } from "zod";
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { bulkFileRenamerOperations, renamePlanInput } from '../operations/bulkFileRenamer';
import type { ApprovedLocalRenamePlan } from '../services/localRenameAuthorization';
import { isFilePrefixToolsEnabled } from "../services/filePrefixTools";
import { issueLocalRenameToken, verifyLocalRenameToken } from "../services/localRenameAuthorization";

export function registerBulkFileRenamerRoutes(app: Express, middleware: {
  isAuthenticated: any;
  tenantContext: any;
  assertInternalUser: (req: any, res: any) => boolean;
}, dependencies: { isEnabled?: typeof isFilePrefixToolsEnabled } = {}): void {
  const requireStaff = [middleware.isAuthenticated, middleware.tenantContext];
  const isEnabled = dependencies.isEnabled ?? isFilePrefixToolsEnabled;
  const registry = staffOperationsFor(app);
  const ops = bulkFileRenamerOperations(isEnabled);
  for (const op of Object.values(ops)) registry.register(op);
  const guarded = (handler: (req: any, res: any) => Promise<unknown>) => (req: any, res: any) => {
    void handler(req, res).catch((error) => {
      if (error instanceof StaffOperationError) {
        if (error.status === 404) return res.status(403).json({ error: 'File Prefix Tools are disabled for this organization.' });
        return res.status(error.status).json({ error: error.message });
      }
      console.error("[BulkFileRenamer] Request failed", error instanceof Error ? error.name : "Error");
      if (!res.headersSent) res.status(503).json({ error: "File Prefix Tools are temporarily unavailable." });
    });
  };

  app.get("/api/tools/bulk-file-renamer/status", ...requireStaff, guarded(async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    return res.json(await registry.read(ops.status.id, staffActorFromRequest(req), req.query));
  }));

  app.get("/api/tools/bulk-file-renamer/helper", ...requireStaff, guarded(async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    await registry.read(ops.handoff.id, staffActorFromRequest(req), req.query);
    return res.download(path.resolve(process.cwd(), "dist", "bulk-file-renamer.py"), "printershero-bulk-file-renamer.py");
  }));

  const servePlan = (approved: boolean) => guarded(async (req: any, res) => {
    if (!middleware.assertInternalUser(req, res)) return;
    const actor = staffActorFromRequest(req);
    const plan = await registry.read(ops.preview.id, actor, req.body) as ApprovedLocalRenamePlan;
    if (plan.entries.some((entry) => entry.status === "invalid" || entry.status === "collision")) {
      return res.status(422).json({ error: "Resolve invalid names and collisions before approval.", entries: plan.entries });
    }
    if (!approved) return res.json(plan);
    return res.set('Cache-Control', 'no-store').json({ ...plan, authorizationToken: issueLocalRenameToken(actor.organizationId, plan), expiresInSeconds: 1800 });
  });
  app.post('/api/tools/bulk-file-renamer/preview', ...requireStaff, servePlan(false));
  app.post('/api/tools/bulk-file-renamer/plan', ...requireStaff, servePlan(true));

  // A short-lived plan capability lets the local helper recheck tenant authority
  // without receiving the browser session or sending local paths/file contents.
  app.post("/api/tools/bulk-file-renamer/authorize", guarded(async (req: any, res) => {
    const parsed = z.object({
      authorizationToken: z.string().max(4096),
      prefix: renamePlanInput.shape.prefix,
      entries: z.array(z.object({
        originalName: z.string().min(1).max(255),
        proposedName: z.string().min(1).max(255),
        status: z.enum(["ready", "already_prefixed", "invalid", "collision"]),
        reason: z.string().optional(),
      }).strict()).min(1).max(500),
    }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ authorized: false });
    const organizationId = verifyLocalRenameToken(parsed.data.authorizationToken, { prefix: parsed.data.prefix, entries: parsed.data.entries });
    if (!organizationId || !await isEnabled(organizationId)) return res.status(403).json({ authorized: false });
    return res.json({ authorized: true });
  }));
}
