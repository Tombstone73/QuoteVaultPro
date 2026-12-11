import { afterEach, describe, expect, test } from '@jest/globals';
import { InProcessOperationalEventPublisher, setOperationalEventPublisher, subscribeToOperationalEvents,
  withOperationalEventScope, type OperationalDependencyEvent } from '../services/operationalDependencyEvents';
import { stageInvoiceEmailLog, stageInvoiceTimestampChange, stageInvoiceTransition } from '../services/invoiceOperationalDependencies';
import { stageInboundQueueTransition } from '../services/inboundQueueOperationalDependencies';
import { stageQuoteApprovalTransition } from '../services/quoteApprovalOperationalDependencies';

afterEach(() => setOperationalEventPublisher(new InProcessOperationalEventPublisher()));

describe('invoice, inbound, and approval producers', () => {
  test('stages only changed selectors and consolidates one committed tenant event', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    const created = { status: 'billed', orderId: 'order-1', isHistorical: false, updatedAt: new Date('2026-01-01') };
    await withOperationalEventScope(async () => {
      stageInvoiceTransition({ organizationId: 'tenant-a', invoiceId: 'invoice-1', previous: null, next: created, origin: 'staff' });
      stageInvoiceTransition({ organizationId: 'tenant-a', invoiceId: 'invoice-1', previous: created,
        next: { ...created }, origin: 'staff' });
      stageInboundQueueTransition({ organizationId: 'tenant-a', recordId: 'inbound-1', previousStatus: 'received', nextStatus: 'processing', origin: 'worker' });
      stageInboundQueueTransition({ organizationId: 'tenant-a', recordId: 'inbound-1', previousStatus: 'waiting_on_customer', nextStatus: 'submitted', origin: 'worker' });
      stageQuoteApprovalTransition({ organizationId: 'tenant-a', quoteId: 'quote-1', previousStatus: 'draft', nextStatus: 'pending_approval', origin: 'staff' });
      expect(events).toHaveLength(0);
    }, { origin: 'staff' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: 'tenant-a',
      dependencies: ['inbound.queue', 'invoices.pendingSend', 'invoices.ready', 'invoices.unpaid', 'quotes.approvals'],
      entityIds: ['inbound-1', 'invoice-1', 'quote-1'] });
    unsubscribe();
  });

  test('notes and payment details only affect selectors that use their changed inputs', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    const before = { status: 'sent', orderId: 'order-1', updatedAt: new Date('2026-01-01'), isHistorical: false };
    await withOperationalEventScope(async () => {
      stageInvoiceTransition({ organizationId: 'tenant-a', invoiceId: 'invoice-1', previous: before,
        next: { ...before, updatedAt: new Date('2026-01-02') }, origin: 'staff' });
      stageQuoteApprovalTransition({ organizationId: 'tenant-a', quoteId: 'quote-1', previousStatus: 'draft', nextStatus: 'draft', origin: 'staff' });
      stageInboundQueueTransition({ organizationId: 'tenant-a', recordId: 'inbound-1', previousStatus: 'needs_review', nextStatus: 'processing', origin: 'staff' });
    });
    expect(events).toHaveLength(1);
    expect(events[0].dependencies).toEqual(['invoices.pendingSend']);
    unsubscribe();
  });

  test('email history and rollback respect the commit boundary', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    await expect(withOperationalEventScope(async () => {
      stageInvoiceEmailLog({ organizationId: 'tenant-a', invoiceId: 'invoice-1', type: 'invoice_send', status: 'sent', origin: 'system' });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(events).toHaveLength(0);
    await withOperationalEventScope(async () => {
      stageInvoiceEmailLog({ organizationId: 'tenant-a', invoiceId: 'invoice-1', type: 'reminder', status: 'sent', origin: 'system' });
      stageInvoiceEmailLog({ organizationId: 'tenant-a', invoiceId: 'invoice-1', type: 'invoice_send', status: 'failed', origin: 'system' });
    });
    expect(events[0].dependencies).toEqual(['invoices.pendingSend']);
    unsubscribe();
  });

  test('an idle accounting sweep and portal approval touch only their eligible dependency', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    await withOperationalEventScope(async () => {
      // No confirmed updated row means the worker does not stage a timestamp change.
      stageInvoiceTimestampChange({ organizationId: 'tenant-a', invoiceId: 'paid-invoice',
        status: 'paid', isHistorical: false, origin: 'worker' });
    }, { origin: 'worker' });
    expect(events).toHaveLength(0);
    await withOperationalEventScope(async () => {
      stageQuoteApprovalTransition({ organizationId: 'tenant-b', quoteId: 'quote-2',
        previousStatus: 'pending_approval', nextStatus: 'active', origin: 'portal' });
    }, { origin: 'portal' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: 'tenant-b', origin: 'portal',
      dependencies: ['quotes.approvals'], entityIds: ['quote-2'] });
    unsubscribe();
  });
});
