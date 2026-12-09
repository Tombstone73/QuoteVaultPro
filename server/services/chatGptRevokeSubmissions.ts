import { sql } from 'drizzle-orm';
import { db } from '../db';
import { aiAdminPolicy } from '../operations/aiAdministration';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { afterOperationalCommit } from './operationalDependencyEvents';

type Delivery = {
  inspect(actor: StaffOperationActor): Promise<{ revision: string; ids: string[] }>;
  revoke(userId: string, grantId: string): Promise<void>;
};

// Read the authority and destination from the committed row, not from a request or capture.
export async function deliverChatGptRevoke(id: string, provider: Delivery) {
  const { rows: [row] } = await db.execute(sql`update chatgpt_revoke_submissions set state='claimed', updated_at=now()
    where id=${id} and state='queued' returning organization_id,actor_user_id,actor_role,revision`);
  if (!row) return; // A committed claim is never reclaimed, even after a crash.
  const actor = { organizationId: String(row.organization_id), userId: String(row.actor_user_id), organizationRole: String(row.actor_role), permissions: [] };
  let state = 'stale', started = false;
  try {
    if (await aiAdminPolicy.available(actor)) {
      const grants = await provider.inspect(actor);
      if (grants.revision === row.revision && grants.ids.length) {
        for (const grant of grants.ids) {
          if (!await aiAdminPolicy.available(actor)) throw new Error('Access changed');
          started = true;
          await provider.revoke(actor.userId, grant);
        }
        state = 'succeeded';
      }
    }
  } catch { state = started ? 'uncertain' : 'stale'; }
  await db.execute(sql`update chatgpt_revoke_submissions set state=${state},updated_at=now() where id=${id} and state='claimed'`);
}

export async function submitChatGptRevoke(actor: StaffOperationActor, revision: string, tx: StaffOperationTransaction, provider: Delivery) {
  const { rows: [row] } = await tx.execute(sql`insert into chatgpt_revoke_submissions (organization_id,actor_user_id,actor_role,revision)
    values (${actor.organizationId},${actor.userId},${actor.organizationRole},${revision}) on conflict (organization_id,actor_user_id,revision)
    do update set revision=excluded.revision returning id,state`);
  const submissionId = String(row.id);
  if (row.state === 'queued') afterOperationalCommit(() => deliverChatGptRevoke(submissionId, provider));
  return { submissionId };
}

export async function completedChatGptRevoke(actor: StaffOperationActor, submissionId: string) {
  const { rows: [row] } = await db.execute(sql`select state from chatgpt_revoke_submissions where organization_id=${actor.organizationId}
    and actor_user_id=${actor.userId} and id=${submissionId}`);
  if (row?.state !== 'succeeded') throw new StaffOperationError(409, 'Revocation not confirmed. Refresh the connection status.');
  return { authorizationGranted: false, pluginInstallation: 'unknown' };
}

export async function latestChatGptRevoke(actor: StaffOperationActor) {
  const { rows: [row] } = await db.execute(sql`select id,state from chatgpt_revoke_submissions
    where organization_id=${actor.organizationId} and actor_user_id=${actor.userId} order by created_at desc,id limit 1`);
  return row?.id ? { submissionId: String(row.id), state: String(row.state) } : null;
}
