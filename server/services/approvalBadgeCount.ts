import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { quotes } from '../../shared/schema';

/** Same tenant and status predicate as the full pending-approvals list. */
export async function countPendingApprovalQuotes(organizationId: string, runner: Pick<typeof db, 'select'> = db): Promise<number> {
  const [result] = await runner.select({ count: sql<number>`count(*)::int` }).from(quotes)
    .where(and(eq(quotes.organizationId, organizationId), eq(quotes.status, 'pending_approval')));
  return result?.count ?? 0;
}
