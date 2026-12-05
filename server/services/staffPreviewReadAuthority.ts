import type { Request } from 'express';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { canStartStaffPortalPreview, currentStoredPreview, isStaffPortalPreviewExpired, loadCustomerForStaffPortalPreview } from './staffPortalPreviewService';

type Scope = { userId: string; organizationId: string };
export type PreviewReadAuthority = {
  reviewBinding(): string;
  available(scope: Scope): boolean;
  resolve(scope: Scope): Promise<Request>;
  seal(operation: string, input: unknown, digest: string): string;
  open(operation: string, sealed: string): {input: unknown; digest: string};
};

/** Minted by the authenticated staff transport, never by tenant role or operation arguments. */
export function bindPreviewReads(req: Request): PreviewReadAuthority | undefined {
  const preview = req.session?.staffPortalPreview;
  const user = req.user as (Express.User & { id?: string; claims?: { sub?: string } }) | undefined;
  if (!preview || !preview.customerId || !req.sessionID || !req.sessionStore || !canStartStaffPortalPreview(user) ||
      req.session.developerPortalImpersonation || preview.actorUserId !== user?.id || (user?.claims?.sub && user.claims.sub !== user.id) || preview.organizationId !== req.organizationId ||
      isStaffPortalPreviewExpired(preview)) return undefined;
  const available = (scope: Scope) => scope.userId === preview.actorUserId && scope.organizationId === preview.organizationId && !isStaffPortalPreviewExpired(preview);
  // The server-generated express session ID never leaves the request. Receipts contain only
  // authenticated ciphertext, not customer filters, configuration values, IDs or session tokens.
  const key = Buffer.from(hkdfSync('sha256', req.sessionID, 'staff-preview-replay-v1', JSON.stringify([
    preview.actorUserId, preview.organizationId, preview.customerId, preview.instanceId, preview.startedAt, preview.expiresAt,
  ]), 32));
  return { available,
    reviewBinding: () => createHmac('sha256',key).update('payment-review:v1').digest('hex'),
    seal(operation,input,digest) {
      const plain = Buffer.from(JSON.stringify({input,digest}));
      if (plain.length > 24_000) throw new Error('Preview selectors too large');
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(Buffer.from(operation));
      const data = Buffer.concat([cipher.update(plain),cipher.final()]);
      return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
    },
    open(operation,sealed) {
      const data = Buffer.from(sealed,'base64url');
      const cipher = createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      cipher.setAAD(Buffer.from(operation)); cipher.setAuthTag(data.subarray(12,28));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8'));
    },
    async resolve(scope) {
    const denied = () => Object.assign(new Error('Staff preview unavailable.'), { status: 403 });
    if (!available(scope)) throw denied();
    // A turn may outlast a browser session or an end/switch in another tab.
    const current = await currentStoredPreview(req,preview);
    if (!current) throw denied();
    const customer = await loadCustomerForStaffPortalPreview(scope.organizationId, current.customerId, scope.userId);
    if (!customer || customer.id !== current.customerId || customer.organizationId !== scope.organizationId || isStaffPortalPreviewExpired(current)) throw denied();
    // Ordinary portal projections consume these fields only. No customer access grant, request body, guest scope or billing authority.
    return { user, sessionID:req.sessionID, sessionStore:req.sessionStore, organizationId: scope.organizationId, portalCustomerId: customer.id, portalCustomer: customer,
      portalAccess: null, staffPortalPreview: current, query: {} } as Request;
  } };
}
