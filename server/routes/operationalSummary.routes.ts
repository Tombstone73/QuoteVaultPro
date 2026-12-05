/**
 * operationalSummary.routes.ts
 *
 * Single endpoint that returns all sidebar operational badge counts.
 * One canonical aggregation call — sidebar consumes one payload.
 *
 *   GET /api/operational-summary
 *
 * Placement: server/routes/operationalSummary.routes.ts
 * Exported surface: registerOperationalSummaryRoutes
 */

import type { Express } from "express";
import { getRequestOrganizationId } from "../tenantContext";
import { operationalSummary } from '../operations/dashboard';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import { operationalCountCoordinator, type BadgeMessage } from "../services/operationalCountCoordinator";
import { db } from "../db";
import { organizations } from "../../shared/schema";
import { eq } from "drizzle-orm";

interface RouteMiddleware {
  isAuthenticated: any;
  tenantContext: any;
}

export function registerOperationalSummaryRoutes(
  app: Express,
  { isAuthenticated, tenantContext }: RouteMiddleware,
) {
  const connectionsByUser = new Map<string, number>();
  const operations = staffOperationsFor(app);
  operations.register(operationalSummary);
  app.get("/api/operational-summary/events", isAuthenticated, tenantContext, async (req: any, res) => {
    let connectionKey: string | undefined;
    let closed = false;
    let unsubscribe = () => {};
    try {
    if (process.env.OPERATIONAL_BADGE_MODE !== "events" ||
        process.env.OPERATIONAL_BADGE_SINGLE_PROCESS !== "true" ||
        process.env.RAILWAY_REPLICA_COUNT !== "1") {
      return res.status(503).json({ code: "BADGE_EVENT_TOPOLOGY_UNAVAILABLE" });
    }
    const organizationId = getRequestOrganizationId(req);
    const userId = String(req.user?.id ?? "");
    const role = String(req.actorOrgRole ?? req.orgRole ?? "").toLowerCase();
    if (!organizationId || !userId || !["owner", "admin", "manager", "member", "employee"].includes(role)) {
      return res.status(403).json({ code: "BADGE_EVENT_FORBIDDEN" });
    }
    const [org] = await db.select({ settings: organizations.settings }).from(organizations)
      .where(eq(organizations.id, organizationId)).limit(1);
    if (!org || (org.settings as any)?.preferences?.sidebar?.showOperationalBadges === false) {
      return res.status(403).json({ code: "BADGES_DISABLED" });
    }
    const key = `${organizationId}:${userId}`;
    if ((connectionsByUser.get(key) ?? 0) >= 12 || operationalCountCoordinator.getSubscriberCount(organizationId) >= 100) {
      return res.status(429).json({ code: "BADGE_EVENT_CONNECTION_LIMIT" });
    }
    connectionsByUser.set(key, (connectionsByUser.get(key) ?? 0) + 1);
    connectionKey = key;
    const approvalsAllowed = ["owner", "admin", "manager", "employee"].includes(role) &&
      (org.settings as any)?.preferences?.quotes?.requireApproval === true;
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    res.write("retry: 5000\n\n");
    const send = (message: BadgeMessage) => {
      if (res.writableEnded) return;
      const counts = { ...message.counts };
      if (!approvalsAllowed) delete counts["quotes.approvals"];
      if (!res.write(`event: badge\ndata: ${JSON.stringify({ ...message, organizationId, counts })}\n\n`)) res.end();
    };
    unsubscribe = operationalCountCoordinator.subscribe(organizationId, send, approvalsAllowed);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.write(": heartbeat\n\n")) res.end();
    }, 25_000);
    // Reconnect through authentication and tenantContext; permission changes have a bounded lifetime.
    const sessionExpiry = req.session?.cookie?.expires ? new Date(req.session.cookie.expires).getTime() : Infinity;
    const lifetime = Math.max(1_000, Math.min(5 * 60_000, sessionExpiry - Date.now()));
    const reauth = setTimeout(() => res.end(), lifetime);
    res.on("close", () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
      clearTimeout(reauth);
      const remaining = (connectionsByUser.get(key) ?? 1) - 1;
      if (remaining > 0) connectionsByUser.set(key, remaining);
      else connectionsByUser.delete(key);
    });
    if (res.writableEnded) res.emit("close");
    } catch (error) {
      console.error("[OperationalSummary] Failed to establish badge event stream:", error);
      unsubscribe();
      if (connectionKey && !closed) {
        closed = true;
        const remaining = (connectionsByUser.get(connectionKey) ?? 1) - 1;
        if (remaining > 0) connectionsByUser.set(connectionKey, remaining);
        else connectionsByUser.delete(connectionKey);
      }
      if (!res.headersSent) return res.status(500).json({ code: "BADGE_EVENT_CONNECTION_FAILED" });
      res.end();
    }
  });
  /**
   * GET /api/operational-summary
   *
   * Returns lightweight operational counts for the sidebar badges.
   * All counts are derived from existing canonical workflow state — read-only, no mutations.
   */
  app.get("/api/operational-summary", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const summary = await operations.read('reports.operations.summary', staffActorFromRequest(req), req.query.view==='attention'?{view:'attention'}:{});
      return res.json({ success: true, data: summary });
    } catch (error: any) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error("[OperationalSummary] Error computing operational summary:", error);
      return res.status(500).json({ error: error?.message || "Failed to compute operational summary" });
    }
  });
}
