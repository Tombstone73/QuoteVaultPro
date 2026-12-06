import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { and, eq, gt, sql } from 'drizzle-orm';
import { aiIdempotencyRecords as records } from '@shared/schema';
import { isNativeBrowserRoute, type NativeBrowserRoute } from '@shared/nativeBrowserRoutes';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

const invalid = () => new StaffOperationError(409, 'Browser handoff expired or unavailable. Request a new review.');
const digest = (value:string) => createHash('sha256').update(value).digest('hex');
type Login = string | {id?:string; claims?:{sub?:string}; expires_at?:number};
function identity(login?: Login) {
  if (typeof login === 'string') return login;
  if (!login || (login.id && login.claims?.sub && login.id !== login.claims.sub) ||
      (login.expires_at != null && !(login.expires_at * 1000 > Date.now()))) return undefined;
  return login.id ?? login.claims?.sub;
}

// Opaque even if an actor is inadvertently serialized. No request body, header,
// or reconstructed object can supply this capability.
export type BrowserSession = Readonly<object>;
const sessions = new WeakMap<BrowserSession,(userId:string)=>Promise<string>>();
export function bindBrowserSession(req: Request): BrowserSession | undefined {
  const sid=req.sessionID, store=req.sessionStore, userId=identity(req.user as Login | undefined);
  if (!sid || !store || !userId || !req.isAuthenticated?.()) return undefined;
  const handle=Object.freeze({});
  sessions.set(handle,async expected=>{
    if (expected !== userId || req.sessionID !== sid || !req.isAuthenticated?.() || identity(req.user as Login) !== expected) throw invalid();
    const stored=await new Promise<(import('express-session').SessionData & {passport?:{user?:Login}}) | null | undefined>((resolve,reject)=>
      store.get(sid,(err,row)=>err ? reject(invalid()) : resolve(row)));
    if (!stored || identity(stored.passport?.user) !== expected || stored.staffPortalPreview || stored.developerPortalImpersonation ||
        (stored.cookie?.expires && !(new Date(stored.cookie.expires).getTime()>Date.now()))) throw invalid();
    return sid;
  });
  return handle;
}

const ttl=5*60_000;
type Delivery={route:NativeBrowserRoute;cookie:string;path:string;token:string};
const deliveries=new WeakMap<object,Delivery>();
export const isBrowserDelivery=(value:unknown)=>!!value && typeof value==='object' && deliveries.has(value);
export function deliverToBrowser(value:unknown,res:Response) {
  if (!value || typeof value!=='object') return;
  const data=deliveries.get(value);
  if (!data) return;
  deliveries.delete(value);
  res.cookie(data.cookie,data.token,{path:data.path,httpOnly:true,sameSite:'strict',secure:process.env.NODE_ENV==='production',maxAge:ttl});
  return {route:data.route};
}

// Definition-time configuration, not operation input. The consumer must still
// authorize its own target in the same transaction as redemption.
export function defineBrowserHandoff(operation:string,route:NativeBrowserRoute,path:string) {
  if (!isNativeBrowserRoute(route) || !/^\/api\/(?:[\w-]+\/)*[\w-]+$/.test(path)) throw new Error('Invalid native handoff destination');
  const cookie='ph_handoff_'+digest(JSON.stringify([operation,route,path])).slice(0,24);
  const key=(sid:string,token:string)=>digest(JSON.stringify([cookie,sid,token]));
  // Split the delivery material: neither the database nor the browser's cookies
  // alone suffice to derive a device credential outside authorized redemption.
  const secret=(token:string,sid:string,org:string,target:string,salt:string)=>createHmac('sha256',Buffer.from(token,'base64url'))
    .update(JSON.stringify(['private-delivery-v1',cookie,sid,org,target,salt])).digest('base64url');
  async function issue(actor:StaffOperationActor,tx:StaffOperationTransaction,credential?:{target:string; activate:(token:string)=>Promise<unknown>}) {
    const review=actor.confirmedReview, session=review?.browserSession && sessions.get(review.browserSession);
    if (review?.operation!==operation || !session) throw invalid();
    const token=randomBytes(32).toString('base64url'), sid=await session(actor.userId);
    const salt=credential ? randomBytes(32).toString('base64url') : '';
    await tx.insert(records).values({orgId:actor.organizationId,actorUserId:actor.userId,commandName:operation,commandVersion:review.version,
      planId:review.planId,idempotencyKey:review.planId,requestHash:key(sid,token),status:'locked',expiresAt:new Date(Date.now()+ttl),
      ...(credential && {resultReference:credential.target,resultSummary:{role:actor.organizationRole,salt}})});
    if (credential) await credential.activate(secret(token,sid,actor.organizationId,credential.target,salt));
    const handle=Object.freeze({});deliveries.set(handle,{route,path,cookie,token});return handle;
  }
  async function consume(tx:StaffOperationTransaction,userId:string,req:Request) {
      const handle=bindBrowserSession(req), session=handle && sessions.get(handle);
      const token=req.headers.cookie?.split(/;\s*/).find(c=>c.startsWith(cookie+'='))?.slice(cookie.length+1);
      if (!session || !token || !/^[\w-]{43}$/.test(token)) throw invalid();
      const sid=await session(userId);
      const [row]=await tx.update(records).set({status:'completed',completedAt:new Date()}).where(and(eq(records.commandName,operation),
         eq(records.actorUserId,userId),eq(records.requestHash,key(sid,token)),eq(records.status,'locked'),gt(records.expiresAt,sql`clock_timestamp()`))).returning({source:records.orgId,target:records.resultReference,summary:records.resultSummary});
      if (!row) throw invalid();
      return {row,token,sid};
  }
  return {
    issue:(actor:StaffOperationActor,tx:StaffOperationTransaction)=>issue(actor,tx),
    redeem:async(tx:StaffOperationTransaction,userId:string,req:Request)=>(await consume(tx,userId,req)).row.source,
    issueCredential:(actor:StaffOperationActor,tx:StaffOperationTransaction,target:string,activate:(credential:string)=>Promise<unknown>)=>{
      if(!target) throw invalid();return issue(actor,tx,{target,activate});
    },
    async receiveCredential(tx:StaffOperationTransaction,actor:StaffOperationActor,req:Request){
      const {row,token,sid}=await consume(tx,actor.userId,req);
      if(!row.target || row.source!==actor.organizationId || row.summary?.role!==actor.organizationRole || typeof row.summary?.salt!=='string') throw invalid();
      return {target:row.target,credential:secret(token,sid,row.source,row.target,row.summary.salt)};
    },
  };
}
