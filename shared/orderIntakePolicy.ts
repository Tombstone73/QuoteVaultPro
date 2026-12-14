import { normalizeOrderJobLabel, ORDER_JOB_LABEL_REQUIRED, ORDER_JOB_LABEL_REQUIRED_MESSAGE } from './orderJobLabel';

export const ORDER_IDENTIFIER_POLICIES = ['label_or_po', 'label_required', 'po_required'] as const;
export type OrderIdentifierPolicy = typeof ORDER_IDENTIFIER_POLICIES[number];
export const DEFAULT_ORDER_IDENTIFIER_POLICY: OrderIdentifierPolicy = 'label_or_po';

export const ORDER_IDENTIFIER_POLICY_LABELS: Record<OrderIdentifierPolicy, string> = {
  label_or_po: 'Job Label or customer PO',
  label_required: 'Job Label required',
  po_required: 'Customer PO required',
};

const identifierIssues = {
  label_or_po: { field: 'label', code: 'ORDER_IDENTIFIER_REQUIRED', message: 'Enter a Job Label or customer PO.' },
  label_required: { field: 'label', code: ORDER_JOB_LABEL_REQUIRED, message: ORDER_JOB_LABEL_REQUIRED_MESSAGE },
  po_required: { field: 'poNumber', code: 'ORDER_CUSTOMER_PO_REQUIRED', message: 'Customer PO is required.' },
} as const;

export function normalizeOrderIdentifierPolicy(value: unknown): OrderIdentifierPolicy {
  return value === 'label_required' || value === 'po_required' ? value : DEFAULT_ORDER_IDENTIFIER_POLICY;
}

export function orderIdentifierPolicyFromSettings(settings: unknown): OrderIdentifierPolicy {
  const value = settings as { preferences?: { orders?: { identifierPolicy?: unknown } } } | null;
  return normalizeOrderIdentifierPolicy(value?.preferences?.orders?.identifierPolicy);
}

export function checkOrderIdentifiers(
  policy: OrderIdentifierPolicy,
  values?: { label?: unknown; poNumber?: unknown } | null,
) {
  const label = normalizeOrderJobLabel(values?.label);
  const poNumber = typeof values?.poNumber === 'string' ? values.poNumber.trim() || null : null;
  const valid = policy === 'label_required' ? Boolean(label)
    : policy === 'po_required' ? Boolean(poNumber)
      : Boolean(label || poNumber);
  return { label, poNumber, issue: valid ? null : identifierIssues[policy] };
}

export type OrderIdentifierIssue = NonNullable<ReturnType<typeof checkOrderIdentifiers>['issue']>;