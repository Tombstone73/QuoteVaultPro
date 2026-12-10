import { normalizeOrderJobLabel, ORDER_JOB_LABEL_REQUIRED, ORDER_JOB_LABEL_REQUIRED_MESSAGE } from '@shared/orderJobLabel';
import { StaffOperationError } from '../../operations';

export class OrderJobLabelRequiredError extends StaffOperationError {
  readonly code = ORDER_JOB_LABEL_REQUIRED;
  constructor() { super(400, ORDER_JOB_LABEL_REQUIRED_MESSAGE); }
}

export function requireOrderJobLabel(value: unknown): string {
  const label = normalizeOrderJobLabel(value);
  if (!label) throw new OrderJobLabelRequiredError();
  return label;
}
