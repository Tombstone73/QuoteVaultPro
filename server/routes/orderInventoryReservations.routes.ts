import type { Express, Request, RequestHandler, Response } from 'express';
import { getInventoryReservationsGate } from '@shared/inventoryPolicy';
import { db } from '../db';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import {
  deleteManualInventoryReservation,
  loadInventoryPolicyForOrg,
  manualReservations,
  reservationOrderExists,
  reserveManualInventory,
} from '../operations/orderInventoryReservations';

export async function requireInventoryReservationsNotOff(req: Request, res: Response) {
  const organizationId = req.organizationId || (req.headers['x-organization-id'] as string | undefined);
  if (!organizationId) {
    res.status(500).json({ message: 'Missing organization context' });
    return null;
  }

  const policy = await loadInventoryPolicyForOrg(organizationId);
  const gate = getInventoryReservationsGate(policy);
  if (!gate.allowed) {
    res.status(gate.status).json(gate.body);
    return null;
  }

  return organizationId;
}

export function registerManualInventoryReservationRoutes(app: Express, {
  isAuthenticated, tenantContext, isAdminOrOwner,
}: {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
  isAdminOrOwner: RequestHandler;
}) {
  const operations = staffOperationsFor(app);

  operations.register(manualReservations);
  app.get('/api/orders/:orderId/manual-reservations', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const organizationId = await requireInventoryReservationsNotOff(req, res);
      if (!organizationId) return;

      const orderId = String(req.params.orderId);
      if (!await reservationOrderExists(organizationId, orderId)) return res.status(404).json({ message: 'Order not found' });

      const data = await operations.read(manualReservations.id, staffActorFromRequest(req), { orderId });
      res.json({ success: true, data });
    } catch (error) {
      const err = error as { message?: string } | null;
      res.status(500).json({ message: err?.message ?? 'Failed to load manual reservations' });
    }
  });

  operations.register(reserveManualInventory);
  app.post('/api/orders/:orderId/manual-reservations', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      if (!await requireInventoryReservationsNotOff(req, res)) return;

      const data = await db.transaction(tx => operations.execute(reserveManualInventory.id, staffActorFromRequest(req), {
        ...req.body, orderId: req.params.orderId,
      }, tx));
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      const err = error as { message?: string } | null;
      res.status(500).json({ message: err?.message ?? 'Failed to create manual reservation' });
    }
  });

  operations.register(deleteManualInventoryReservation);
  app.delete('/api/orders/:orderId/manual-reservations/:reservationId', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const organizationId = await requireInventoryReservationsNotOff(req, res);
      if (!organizationId) return;

      const orderId = String(req.params.orderId);
      const reservationId = String(req.params.reservationId);
      if (!await reservationOrderExists(organizationId, orderId)) return res.status(404).json({ message: 'Order not found' });

      const deletedCount = await db.transaction(tx => operations.execute(deleteManualInventoryReservation.id, staffActorFromRequest(req), {
        orderId, reservationId,
      }, tx));
      if (deletedCount === 0) return res.status(404).json({ message: 'Manual reservation not found' });

      res.json({ success: true, deletedCount });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      const err = error as { message?: string } | null;
      res.status(500).json({ message: err?.message ?? 'Failed to delete manual reservation' });
    }
  });
}
