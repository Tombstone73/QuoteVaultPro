import { eq } from 'drizzle-orm';
import { organizations } from '@shared/schema';
import { checkOrderIdentifiers, orderIdentifierPolicyFromSettings, type OrderIdentifierIssue, type OrderIdentifierPolicy } from '@shared/orderIntakePolicy';
import { db } from '../../db';
import { StaffOperationError, type StaffOperationTransaction } from '../../operations';

export class OrderIdentifierRequiredError extends StaffOperationError {
  readonly code: OrderIdentifierIssue['code'];

  constructor(issue: OrderIdentifierIssue) {
    super(400, issue.message);
    this.code = issue.code;
  }
}

export async function loadOrderIdentifierPolicy(organizationId: string, executor: Pick<StaffOperationTransaction, 'select'> = db) {
  const [org] = await executor.select({ settings: organizations.settings }).from(organizations)
    .where(eq(organizations.id, organizationId)).limit(1);
  return orderIdentifierPolicyFromSettings(org?.settings);
}

export function requireOrderIdentifiers(policy: OrderIdentifierPolicy, input: Parameters<typeof checkOrderIdentifiers>[1]) {
  const { issue, ...values } = checkOrderIdentifiers(policy, input);
  if (issue) throw new OrderIdentifierRequiredError(issue);
  return values;
}