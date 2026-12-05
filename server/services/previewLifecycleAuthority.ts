import {createHmac} from 'node:crypto';
import type {Request} from 'express';
import {and,eq,gt,sql} from 'drizzle-orm';
import {sessions} from '@shared/schema';
import type {StaffOperationTransaction} from '../operations';
import type {StaffPortalPreviewSession} from './staffPortalPreviewService';

type Login = {id?:string;claims?:{sub?:string};expires_at?:number};
type Session = {passport?:{user?:string|Login};developerPortalImpersonation?:unknown;staffPortalPreview?:StaffPortalPreviewSession};
const denied = () => Object.assign(new Error('Authenticated staff session unavailable.'),{status:403});

/** The session selector never enters the tool schema, receipts, or review. Lock the
 * actual connect-pg-simple row together with the audit and GO idempotency record. */
export function bindPreviewLifecycle(req:Request) {
  const sid = req.sessionID, org = req.organizationId, user = req.user as Login|undefined;
  if (!sid || !org || !user?.id || (user.claims?.sub && user.claims.sub!==user.id) || !req.isAuthenticated?.()) return undefined;
  return async (scope:{organizationId:string;userId:string},tx?:StaffOperationTransaction) => {
    if (scope.userId!==user.id || scope.organizationId!==org) throw denied();
    const where = and(eq(sessions.sid,sid),gt(sessions.expire,sql`clock_timestamp()`));
    const {canStartStaffPortalPreview}=await import('./staffPortalPreviewService');
    if (!canStartStaffPortalPreview(req.user)) throw denied();
    const sess=tx ? (await tx.select({sess:sessions.sess}).from(sessions).where(where).limit(1).for('update'))[0]?.sess as Session|undefined :
      await new Promise<Session|undefined>((resolve,reject)=>req.sessionStore.get(sid,(err,row)=>err?reject(denied()):resolve(row??undefined)));
    const login=sess?.passport?.user, marker=sess?.staffPortalPreview;
    const id=typeof login==='string'?login:login?.id??login?.claims?.sub;
    if (!sess || id!==scope.userId || (typeof login==='object' && ((login.claims?.sub && login.claims.sub!==id) || (login.expires_at!=null && !(login.expires_at*1000>Date.now())))) || sess.developerPortalImpersonation ||
        (marker && (marker.actorUserId!==scope.userId || marker.organizationId!==org))) throw denied();
    const binding=createHmac('sha256',sid).update(JSON.stringify([org,id,marker??null])).digest('hex');
    const sessionRef=createHmac('sha256',sid).update(JSON.stringify([org,id])).digest('hex');
    return {marker:marker??null,binding,sessionRef,async save(next:StaffPortalPreviewSession|null){
      if (!tx) throw denied();
      const [updated]=await tx.update(sessions).set({sess:next?sql`jsonb_set(${sessions.sess}::jsonb,'{staffPortalPreview}',${JSON.stringify(next)}::jsonb)` : sql`${sessions.sess}::jsonb - 'staffPortalPreview'`}).where(where).returning({ok:sql`true`});
      if(!updated)throw denied();
    }};
  };
}
