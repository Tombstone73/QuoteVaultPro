import type { Request } from 'express';
import type { SessionData } from 'express-session';
import type { StaffOperationTransaction } from '../operations';

export type PlatformRole = 'operator' | 'admin';
type Scope = { userId: string; organizationId: string };
type Login = string | { id?: string; claims?: { sub?: string }; expires_at?: number };
function identity(login?: Login) {
  if (typeof login === 'string') return login;
  if (!login || (login.id && login.claims?.sub && login.id !== login.claims.sub)) return undefined;
  if (login.expires_at != null && !(login.expires_at * 1000 > Date.now())) return undefined;
  return login.claims?.sub ?? login.id;
}

export function withinPlatformWindow(at: number | undefined, milliseconds: number, now = Date.now()) {
  return at !== undefined && Number.isFinite(at) && at <= now && now - at < milliseconds;
}

export type PlatformSessionAuthority = ReturnType<typeof bindPlatformSession>;
export async function loadPlatformUser(userId:string,tx?:StaffOperationTransaction) {
  const { db } = await import('../db');
  const { users } = await import('@shared/schema');
  const { eq } = await import('drizzle-orm');
  const query = (tx ?? db).select({ admin: users.isPlatformAdmin, developer: users.isPlatformDeveloper,
    accountType: users.accountType, role: users.role, lastLoginAt: users.lastLoginAt }).from(users).where(eq(users.id, userId)).limit(1);
  const [row] = await (tx ? query.for('share') : query);
  return row;
}
export function hasPlatformRole(current:Awaited<ReturnType<typeof loadPlatformUser>> | undefined, role:PlatformRole) {
  return !!current && current.accountType === 'INTERNAL_USER' && current.role !== 'customer' &&
    (current.admin === true || (role === 'operator' && current.developer === true));
}
export function bindPlatformSession(req: Request) {
  const userId = identity(req.user as Login | undefined), org = req.organizationId;
  const sid = req.sessionID, store = req.sessionStore;
  if (!userId || !org || !sid || !store || !req.isAuthenticated?.()) return undefined;
  return async (scope: Scope, role: PlatformRole, stepUp = false, tx?: StaffOperationTransaction) => {
    if (scope.userId !== userId || scope.organizationId !== org) return false;
    const stored = await new Promise<(SessionData & {passport?: {user?: Login}}) | null | undefined>((resolve, reject) =>
      store.get(sid, (err, session) => err ? reject(err) : resolve(session)));
    if (!stored || identity(stored.passport?.user) !== userId || stored.staffPortalPreview || stored.developerPortalImpersonation ||
        (stored.cookie?.expires && !(new Date(stored.cookie.expires).getTime() > Date.now()))) return false;
    const current = await loadPlatformUser(userId,tx);
    return hasPlatformRole(current,role) &&
      (!stepUp || withinPlatformWindow(stored.platformReauthAt, 600_000) || withinPlatformWindow(current.lastLoginAt?.getTime(), 900_000));
  };
}
