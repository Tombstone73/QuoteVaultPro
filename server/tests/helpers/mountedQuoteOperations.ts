import express from 'express';
import { staffOperationsFor } from '../../operations';
import { registerQuoteRoutes } from '../../routes/quotes.routes';

export function mountedQuoteOperations() {
  const app = express();
  const next: express.RequestHandler = (_req, _res, proceed) => proceed();
  registerQuoteRoutes(app, { isAuthenticated: next, tenantContext: next, isAdmin: next });
  return staffOperationsFor(app);
}
