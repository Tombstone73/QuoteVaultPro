export const ORDER_JOB_LABEL_REQUIRED = 'ORDER_JOB_LABEL_REQUIRED';
export const ORDER_JOB_LABEL_REQUIRED_MESSAGE = 'Job Label is required.';

export function normalizeOrderJobLabel(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}
