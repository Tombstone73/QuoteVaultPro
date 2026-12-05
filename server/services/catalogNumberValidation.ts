import { DOCUMENT_NUMBER_PREFIX_VARIABLES, POSTGRES_INTEGER_MAX, sanitizeDocumentNumberPrefix } from '@shared/documentNumbering';
import { StaffOperationError } from '../operations';

export class GlobalVariableValidationError extends StaffOperationError {
  constructor(readonly code: string, message: string, readonly field = 'value') { super(400, message); }
}
export function normalizeStartingNumberValue(value: unknown) {
  const v = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!/^\d{1,16}$/.test(v) || Number(v) < 1 || Number(v) > POSTGRES_INTEGER_MAX) throw new GlobalVariableValidationError('INVALID_STARTING_NUMBER', 'Starting number must be a positive whole number within the supported range.');
  return v;
}
const sequences = ['next_quote_number','next_order_number','next_invoice_number','next_purchase_order_number','next_job_number'];
export function normalizeGlobalVariableValueForRequest(name: string, value: unknown) {
  if (sequences.includes(name)) return normalizeStartingNumberValue(value);
  if (typeof value !== 'string') throw new GlobalVariableValidationError('INVALID_GLOBAL_VARIABLE_VALUE', 'Global variable value must be a string.');
  if (Object.values(DOCUMENT_NUMBER_PREFIX_VARIABLES).includes(name)) {
    try { return sanitizeDocumentNumberPrefix(value); } catch { throw new GlobalVariableValidationError('INVALID_DOCUMENT_NUMBER_PREFIX', 'Invalid document number prefix'); }
  }
  return value;
}
type Maximum = (organizationId: string) => Promise<number | null>;
export async function assertStartingNumberDoesNotMoveBackward(input: { organizationId: string; variableName: string; value: string; getMaxQuoteNumber: Maximum; getMaxOrderNumber: Maximum; getMaxInvoiceNumber: Maximum; getMaxPurchaseOrderNumber: Maximum }) {
  const fn = ({ next_quote_number: input.getMaxQuoteNumber, next_order_number: input.getMaxOrderNumber, next_invoice_number: input.getMaxInvoiceNumber, next_purchase_order_number: input.getMaxPurchaseOrderNumber } as Record<string,Maximum>)[input.variableName];
  if (fn) assertAboveMaximum(input.value, await fn(input.organizationId));
}
export function assertAboveMaximum(value: string, max: unknown) {
  if (max != null && Number(value) <= Number(max)) throw new GlobalVariableValidationError('STARTING_NUMBER_BELOW_EXISTING_DOCUMENTS', 'Starting number must exceed the highest issued document number.');
}
