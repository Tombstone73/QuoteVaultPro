import { and, eq, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { lineItemProofApprovals, lineItemProofVersions, orderLineItems, orders, proofVersionLineItems } from '../../shared/schema';

/**
 * Count the same awaiting-send, revision-requested and no-active-proof rows
 * shown by listProofingQueue, without hydrating proof history or display data.
 * The queue's precedence is: approved ID, latest actionable proof, then latest
 * decision. A non-rejected decision (including no decision) with no actionable
 * proof belongs to the actionable badge bucket.
 */
export async function countProofingBadge(organizationId: string): Promise<number> {
  const actionableStatus = sql<string | null>`(
    select ${lineItemProofVersions.status}
    from ${lineItemProofVersions}
    inner join ${proofVersionLineItems}
      on ${proofVersionLineItems.proofVersionId} = ${lineItemProofVersions.id}
    where ${lineItemProofVersions.organizationId} = ${organizationId}
      and ${proofVersionLineItems.lineItemId} = ${orderLineItems.id}
      and ${lineItemProofVersions.status} in ('draft', 'awaiting_response')
    order by ${lineItemProofVersions.versionNumber} desc, ${lineItemProofVersions.createdAt} desc
    limit 1
  )`;
  const latestDecision = sql<string | null>`(
    select ${lineItemProofApprovals.decision}
    from ${lineItemProofApprovals}
    inner join ${proofVersionLineItems}
      on ${proofVersionLineItems.proofVersionId} = ${lineItemProofApprovals.proofVersionId}
    where ${lineItemProofApprovals.organizationId} = ${organizationId}
      and ${proofVersionLineItems.lineItemId} = ${orderLineItems.id}
    order by ${lineItemProofApprovals.respondedAt} desc, ${lineItemProofApprovals.createdAt} desc
    limit 1
  )`;
  const [result] = await db.select({ count: sql<number>`count(*)::int` })
    .from(orderLineItems)
    .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(
      eq(orders.organizationId, organizationId),
      notInArray(orders.state, ['closed', 'canceled', 'production_complete']),
      ne(orderLineItems.workflowState, 'no_production_required' as any),
      eq(orderLineItems.requiresProofApproval, true),
      isNull(orderLineItems.approvedProofVersionId),
      sql`coalesce(${actionableStatus} = 'draft', ${latestDecision} is distinct from 'rejected')`,
    ));
  return result?.count ?? 0;
}
