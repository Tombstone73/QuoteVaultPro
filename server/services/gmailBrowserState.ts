import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor } from '../operations';
import type { GmailSetup } from '../operations/gmailSetup';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export async function startGmailBrowserState(sessionId:string|undefined, actor:StaffOperationActor, setup:GmailSetup){
  if(!sessionId) throw new StaffOperationError(403,'An authenticated browser session is required.');
  const state=randomBytes(32).toString('base64url');
  await db.transaction(async tx=>{
    await tx.execute(sql`delete from gmail_browser_states where expires_at <= now()`);
    await tx.execute(sql`insert into gmail_browser_states (state_hash,session_hash,purpose,organization_id,user_id,reconnect_mailbox_id)
      values (${hash(state)},${hash(sessionId)},${setup.purpose},${actor.organizationId},${actor.userId},${setup.reconnectMailboxId})`);
  });
  return state;
}

// DELETE RETURNING is single-use across instances and simultaneous callbacks.
// No callback query parameter selects the actor, organization or mailbox.
export async function consumeGmailBrowserState(purpose:GmailSetup['purpose'], req:{sessionID?:string;user?:{id?:string;claims?:{sub?:string}}},state:unknown){
  const id=req.user?.id??req.user?.claims?.sub;
  if(!id || !req.sessionID || typeof state!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  const result=await db.execute(sql`delete from gmail_browser_states s using user_organizations m, users u, organizations o
    where s.state_hash=${hash(state)} and s.session_hash=${hash(req.sessionID)} and s.purpose=${purpose} and s.user_id=${id} and s.expires_at>now()
      and m.organization_id=s.organization_id and m.user_id=s.user_id and m.is_active and m.role in ('owner','admin')
      and u.id=s.user_id and u.account_type='INTERNAL_USER' and u.role <> 'customer' and o.id=s.organization_id and not o.is_archived and o.delete_state='active'
    returning s.organization_id as "organizationId",s.user_id as "actorUserId",s.reconnect_mailbox_id as "reconnectMailboxId"`);
  return (result.rows[0] as {organizationId:string;actorUserId:string;reconnectMailboxId:string|null}|undefined)??null;
}
