import type { Express, RequestHandler } from 'express';
import { customerLinkageDiagnostic } from '../operations/customerLinkageDiagnostic';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';

export function registerDebugRoutes(app: Express, { isAuthenticated, tenantContext }: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  if (process.env.NODE_ENV !== 'development') return;
  const ops = staffOperationsFor(app);
  ops.register(customerLinkageDiagnostic);
  app.get('/api/debug/user-customer-linkage', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const result = await ops.read(customerLinkageDiagnostic.id, staffActorFromRequest(req), req.query);
      return res.set('Cache-Control', 'no-store').json(result);
    } catch (e) {
      if (e instanceof StaffOperationError) return res.status(e.status).json({ message: e.message });
      return res.status(500).json({ message: 'Failed to check linkage' });
    }
  });
}
