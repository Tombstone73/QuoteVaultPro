import { getWorkerIntervalOverride } from '../workers/workerGates';

export const EXCEPTIONAL_RECOVERY_INTERVAL_MS = 4 * 60 * 60 * 1000;

export function getInvoiceEmailRecoveryIntervalMs(): number {
  return Math.max(5 * 60_000, getWorkerIntervalOverride(
    'BULK_INVOICE_EMAIL_RECOVERY',
    EXCEPTIONAL_RECOVERY_INTERVAL_MS,
    EXCEPTIONAL_RECOVERY_INTERVAL_MS,
  ));
}

export function getStripePaymentRecoveryIntervalMs(): number {
  return getWorkerIntervalOverride(
    'PAYMENT_RECONCILIATION',
    EXCEPTIONAL_RECOVERY_INTERVAL_MS,
    EXCEPTIONAL_RECOVERY_INTERVAL_MS,
  );
}
