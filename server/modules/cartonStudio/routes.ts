import type { Express, Request, RequestHandler } from "express";
import { db } from "../../db";
import {
  staffActorFromRequest,
  staffOperationsFor,
  StaffOperationError,
} from "../../operations";
import { cartonOperations } from "./operations";
import { type Tx } from "./context";

function input(req: Request, op: string) {
  const body: Record<string, unknown> =
    req.method === "GET" ? { ...req.query } : (req.body ?? {});
  if (typeof body !== "object" || Array.isArray(body))
    throw new StaffOperationError(400, "Expected a JSON object");
  if (req.method === "GET")
    for (const k of ["archived", "favorite"]) {
      if (body[k] === "true" || body[k] === "false")
        body[k] = body[k] === "true";
    }
  if (op === "cartonStudio.import") return { json: JSON.stringify(body) };
  if (op === "cartonStudio.updateProfile")
    return { id: req.params.id, profile: body };
  const { rev, ...params } = req.params;
  if (
    Object.keys(params).some((k) => Object.hasOwn(body, k)) ||
    (rev && Object.hasOwn(body, "revision"))
  )
    throw new StaffOperationError(400, "Unexpected target in request");
  return { ...body, ...params, ...(rev ? { revision: Number(rev) } : {}) };
}
export function registerCartonStudio(
  app: Express,
  {
    isAuthenticated,
    tenantContext,
  }: { isAuthenticated: RequestHandler; tenantContext: RequestHandler },
  database: typeof db = db,
) {
  const registry = staffOperationsFor(app);
  for (const op of cartonOperations(database)) {
    registry.register(op);
    const { method, path } = op.transports[0];
    const verb = method.toLowerCase() as "get" | "put" | "patch" | "post" | "delete";
    app.route(path)[verb](
        isAuthenticated,
        tenantContext,
        async (req, res) => {
          try {
            const actor = staffActorFromRequest(req),
              body = input(req, op.id);
            const data =
              op.kind === "read"
                ? await registry.read(op.id, actor, body)
                : await database.transaction((tx: Tx) =>
                    registry.execute(op.id, actor, body, tx),
                  );
            res.json({ success: true, data });
          } catch (e) {
            if (e instanceof StaffOperationError) {
              res
                .status(e.status)
                .json({
                  success: false,
                  error: e.message,
                  code: "CARTON_OPERATION_ERROR",
                });
              return;
            }
            const code =
              (e as { cause?: { code?: string } })?.cause?.code ??
              (e as { code?: string })?.code;
            if (code === "23503" || code === "23505") {
              res
                .status(409)
                .json({
                  success: false,
                  error: "Already linked or referenced record changed.",
                });
              return;
            }
            console.error("[Carton Studio]", op.id, code ?? "request failed");
            res
              .status(500)
              .json({ success: false, error: "Carton Studio request failed." });
          }
        },
      );
  }
}
