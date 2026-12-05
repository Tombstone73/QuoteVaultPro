import type { Express, Request, Response } from "express";
import { staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationTransaction } from '../operations';
import { inkMasterOperations } from '../operations/inkMaster';
import { db } from '../db';
import * as inkMasterService from "../services/inkMasterService";

function respondError(res: Response, error: unknown) {
  if (error instanceof inkMasterService.InkMasterError) {
    return res.status(error.status).json({ success: false, code: error.status === 404 ? "INK_MASTER_NOT_FOUND" : "INK_MASTER_CONFLICT", error: error.message });
  }
  if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, code: error.status === 400 ? 'INK_MASTER_VALIDATION_ERROR' : 'INK_MASTER_ACCESS_DENIED', error: error.message });
  const pg = (error as { cause?: { code?: string } })?.cause ?? error as { code?: string };
  if (pg?.code === "23505") {
    return res.status(409).json({ success: false, code: "INK_MASTER_DUPLICATE", error: "A printer with this name already exists" });
  }
  if (pg?.code === "23503") {
    return res.status(409).json({ success: false, code: "INK_MASTER_PRINTER_UNAVAILABLE", error: "Select a printer in this organization" });
  }
  console.error("[Ink Master] Request failed", error);
  return res.status(500).json({ success: false, code: "INK_MASTER_ERROR", error: "Ink Master request failed" });
}

function handle(work: (req: Request) => Promise<unknown>, status = 200) {
  return async (req: Request, res: Response) => {
    try {
      const data = await work(req);
      return res.status(status).json({ success: true, data });
    } catch (error) {
      return respondError(res, error);
    }
  };
}

export function registerInkMasterRoutes(
  app: Express,
  middleware: { isAuthenticated: any; tenantContext: any },
  service: typeof inkMasterService = inkMasterService,
  transaction: (work: (tx: StaffOperationTransaction) => Promise<unknown>) => Promise<unknown> = work => db.transaction(work),
) {
  const { isAuthenticated, tenantContext } = middleware;
  const registry = staffOperationsFor(app);
  const ops = inkMasterOperations(service);
  for (const op of Object.values(ops)) {
    registry.register(op);
    const { method, path } = op.transports[0];
    const route = app.route(path);
    route[method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete'](isAuthenticated, tenantContext, handle(async req => {
      const actor = staffActorFromRequest(req);
      if (op.kind === 'read') return registry.read(op.id, actor, req.query);
      let input: unknown = req.body ?? {};
      if (method === 'PATCH') input = { id: req.params.id, patch: input };
      else if (req.params.id) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new StaffOperationError(400, 'Unexpected request body');
        input = { id: req.params.id };
      }
      return transaction(tx => registry.execute(op.id, actor, input, tx));
    }, op === ops.createPrinter || op === ops.createSpec ? 201 : 200));
  }
}
