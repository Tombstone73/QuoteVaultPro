import type { Request } from 'express';
import type { SessionData } from 'express-session';
import { canStartStaffPortalPreview, isStaffPortalPreviewExpired, loadCustomerForStaffPortalPreview } from './staffPortalPreviewService';

type Scope = { userId: string; organizationId: string };
export type PreviewReadAuthority = {
  available(scope: Scope): boolean;
  resolve(scope: Scope): Promise<Request>;
};

/** Minted by the authenticated staff transport, never by tenant role or operation arguments. */
export function bindPreviewReads(req: Request): PreviewReadAuthority | undefined {
  const preview = req.session?.staffPortalPreview;
  const user = req.user as (Express.User & { id?: string; claims?: { sub?: string } }) | undefined;
  if (!preview || !preview.customerId || !req.sessionID || !req.sessionStore || !canStartStaffPortalPreview(user) ||
      req.session.developerPortalImpersonation || preview.actorUserId !== user?.id || (user?.claims?.sub && user.claims.sub !== user.id) || preview.organizationId !== req.organizationId ||
      isStaffPortalPreviewExpired(preview)) return undefined;
  const available = (scope: Scope) => scope.userId === preview.actorUserId && scope.organizationId === preview.organizationId && !isStaffPortalPreviewExpired(preview);
  return { available, async resolve(scope) {
    const denied = () => Object.assign(new Error('Staff preview unavailable.'), { status: 403 });
    if (!available(scope)) throw denied();
    // A turn may outlast a browser session or an end/switch in another tab.
    const session = await new Promise<SessionData | null | undefined>((resolve, reject) => req.sessionStore.get(req.sessionID, (err, value) => err ? reject(denied()) : resolve(value)));
    const current = session?.staffPortalPreview;
    if (!current || session?.developerPortalImpersonation || current.actorUserId !== scope.userId || current.organizationId !== scope.organizationId ||
        current.customerId !== preview.customerId || current.startedAt !== preview.startedAt || current.expiresAt !== preview.expiresAt || isStaffPortalPreviewExpired(current)) throw denied();
    const customer = await loadCustomerForStaffPortalPreview(scope.organizationId, current.customerId, scope.userId);
    if (!customer || customer.id !== current.customerId || customer.organizationId !== scope.organizationId || isStaffPortalPreviewExpired(current)) throw denied();
    // Ordinary portal projections consume these fields only. No customer access grant, request body, guest scope or billing authority.
    return { user, organizationId: scope.organizationId, portalCustomerId: customer.id, portalCustomer: customer,
      portalAccess: null, staffPortalPreview: current, query: {} } as Request;
  } };
}
