import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import type { Express, RequestHandler } from 'express';
import { db } from '../db';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import { adminDirectory, changeMemberRole, directory, removeMembership } from '../operations/memberships';
import { createStaff, inviteStaff, resetStaff } from '../operations/staffAccounts';

export function registerUsersRoutes(app: Express, middleware: {
  isAuthenticated: RequestHandler; tenantContext: RequestHandler; requireOrgOwnerAdmin: RequestHandler;
  requireOrgCanInvite: RequestHandler; isAdminOrOwner: RequestHandler;
}) {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin, isAdminOrOwner } = middleware;
  const registry = staffOperationsFor(app);
  for (const op of [directory, adminDirectory, changeMemberRole, removeMembership, createStaff, inviteStaff, resetStaff]) registry.register(op);

  const handle = (id: string, input: (req: Parameters<RequestHandler>[0]) => unknown = () => ({})): RequestHandler => async (req,res) => {
    try {
      const actor = staffActorFromRequest(req);
      if (id === directory.id || id === adminDirectory.id) {
        const rows = await registry.read(id,actor,{});
        res.json(id === directory.id ? rows : {success:true,data:rows});
      } else {
        const result = await withOperationalEventScope(() => db.transaction(tx => registry.execute(id, actor, input(req), tx)));
        res.json(result);
      }
    } catch (error) {
      if (error instanceof StaffOperationError) { res.status(error.status).json({message:error.message}); return; }
      console.error('Staff membership operation failed', { operation: id });
      res.status(500).json({message:'Staff membership operation failed'});
    }
  };
  app.get('/api/users', isAuthenticated, tenantContext, handle(directory.id));
  app.get('/api/admin/users', isAuthenticated, tenantContext, isAdminOrOwner, handle(adminDirectory.id));
  app.patch('/api/users/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, handle(changeMemberRole.id, req => ({...req.body, memberId:req.params.id})));
  app.delete('/api/users/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, handle(removeMembership.id, req => ({memberId:req.params.id})));
  app.post('/api/users/invite', isAuthenticated, tenantContext, requireOrgOwnerAdmin, handle(inviteStaff.id, req => req.body));
  app.post('/api/admin/users', isAuthenticated, tenantContext, isAdminOrOwner, handle(createStaff.id, req => req.body));
  app.post('/api/admin/users/:id/reset-password', isAuthenticated, tenantContext, isAdminOrOwner, handle(resetStaff.id, req => ({...req.body,memberId:req.params.id})));
}
