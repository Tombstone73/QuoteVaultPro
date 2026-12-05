import type {Request} from 'express';
import {createHmac} from 'node:crypto';
import type {SessionData} from 'express-session';

/** Only the authenticated staff request can supply the session selector. Re-read
 * Passport and the exact marker; never fall back to another login for the company. */
export function bindDiagnosticCart(req:Request) {
  const sid=req.sessionID, marker=req.session?.developerPortalImpersonation, user=req.user as {id?:string;claims?:{sub?:string}}|undefined;
  if(!sid||!marker||!user?.id||user.id!==marker.actorUserId||(user.claims?.sub&&user.claims.sub!==user.id)||req.organizationId!==marker.organizationId||!req.isAuthenticated?.())return undefined;
  const snapshot={...marker}, actor={...user}, store=req.sessionStore;
  const digest=(value:unknown)=>createHmac('sha256',sid).update(JSON.stringify(value)).digest('hex');
  const markerKey=(m:typeof marker)=>Object.entries(m).sort(([a],[b])=>a.localeCompare(b));
  const binding=digest(markerKey(snapshot));
  return {binding,async resolve(scope:{organizationId:string;userId:string;organizationRole?:string|null}) {
    const denied=()=>Object.assign(new Error('Diagnostic cart unavailable.'),{status:403});
    if(scope.organizationId!==snapshot.organizationId||scope.userId!==actor.id||!scope.organizationRole)throw denied();
    const session=await new Promise<SessionData|null|undefined>((resolve,reject)=>store.get(sid,(err,s)=>err?reject(denied()):resolve(s)));
    const login=(session as (SessionData&{passport?:{user?:string|{id?:string;claims?:{sub?:string};expires_at?:number}}})|null)?.passport?.user;
    if(!login||(typeof login==='string'?login:login.id??login.claims?.sub)!==scope.userId||
      (typeof login==='object'&&((login.claims?.sub&&login.claims.sub!==scope.userId)||(login.expires_at!=null&&!(login.expires_at*1000>Date.now()))))||
      session?.staffPortalPreview||!session?.developerPortalImpersonation||digest(markerKey(session.developerPortalImpersonation))!==binding)throw denied();
    const {developerMembershipRole,resolveDeveloperPortalImpersonation}=await import('./developerPortalImpersonationService');
    if(await developerMembershipRole(scope.userId,scope.organizationId)!==scope.organizationRole)throw denied();
    const target=await resolveDeveloperPortalImpersonation({organizationId:scope.organizationId,user:actor} as Request,snapshot);
    return {organizationId:scope.organizationId,portalCustomerId:snapshot.customerId,portalCustomer:target.customer,portalAccess:target.access,user:target.user} as unknown as Request;
  }};
}
