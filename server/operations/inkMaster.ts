import { z } from 'zod';
import { inkMasterPrinterInputSchema as printer, inkMasterSpecInputSchema as spec } from '@shared/inkMaster';
import { defineStaffProtected, defineStaffRead, type StaffOperationActor, type StaffOperationTransaction as Tx, type StaffOperationTransport } from './index';
import { fingerprint, listReadEvidence } from './readEvidence';
import * as store from '../services/inkMasterService';

const base = '/api/mini-apps/ink-master';
const transport = (method: StaffOperationTransport['method'], path: string) => [{ method, path: base + path }];
const available = (actor: StaffOperationActor) => Boolean(actor.organizationRole && actor.userId && actor.organizationId);
const empty = z.object({}).strict();
const target = z.object({ id: z.string().min(1).max(100) }).strict();
const nonempty = (patch: object) => Object.keys(patch).length > 0;

export function inkMasterOperations(service = store) {
  const printers = defineStaffRead({ id: 'inkMaster.printers', description: 'List Ink Master calculator printers, including inactive ones.', input: empty,
    evidence: listReadEvidence((a, ids) => service.listInkMasterPrinters(a.organizationId, undefined, ids)),
    available, authorize: () => {}, transports: transport('GET', '/printers'), read: a => service.listInkMasterPrinters(a.organizationId) });
  const specs = defineStaffRead({ id: 'inkMaster.specs', mcpRead: true, description: 'List saved ink usage specifications.', input: empty,
    evidence: listReadEvidence((a, ids) => service.listInkMasterSpecs(a.organizationId, undefined, ids)),
    available, authorize: () => {}, transports: transport('GET', '/specs'), read: a => service.listInkMasterSpecs(a.organizationId) });

  function write<S extends z.ZodType<Record<string, unknown>, z.ZodTypeDef, any>>(name: string, effect: string, input: S, transports: StaffOperationTransport[],
    state: (org: string, input: z.output<S>, tx?: Tx) => Promise<Record<string, unknown>>,
    apply: (org: string, input: z.output<S>, tx: Tx) => Promise<unknown>) {
    return defineStaffProtected({ id: `inkMaster.${name}`, description: effect, version: '1', effects: [effect], input, transports, available,
      authorize: async (a, _i, tx) => { if (tx) await service.lockInkMaster(a.organizationId, tx); },
      preview: async (a, i, tx) => { const details = { ...await state(a.organizationId, i, tx), changes: i };
        return { summary: effect, details, revision: fingerprint(details) }; },
      execute: (a, i, tx) => apply(a.organizationId, i, tx) });
  }
  const getPrinter = async (org: string, id: string, tx?: Tx) => {
    const [row] = await service.listInkMasterPrinters(org, tx, [id]);
    if (!row) throw new store.InkMasterError('Printer not found', 404);
    return row;
  };
  const activePrinter = async (org: string, id: string, tx?: Tx) => {
    const [row] = await service.listInkMasterPrinters(org, tx, [id]);
    if (!row?.isActive) throw new store.InkMasterError('Select an active printer in this organization', 409);
    return row;
  };
  const getSpec = async (org: string, id: string, tx?: Tx) => {
    const [row] = await service.listInkMasterSpecs(org, tx, [id]);
    if (!row) throw new store.InkMasterError('Saved spec not found', 404);
    return row;
  };
  const initialize = write('initialize', 'Initialize default calculator printers only if this organization has none.', empty, transport('POST', '/printers/initialize'),
    async (org, _, tx) => ({ create: (await service.listInkMasterPrinters(org, tx)).length ? [] : store.initialPrinters }),
    async (org, _, tx) => { if (!(await service.listInkMasterPrinters(org, tx)).length) {
      for (const printer of store.initialPrinters) await service.createInkMasterPrinter(org, printer, tx);
    } return service.listInkMasterPrinters(org, tx); });
  const createPrinter = write('createPrinter', 'Create an active calculator printer.', printer, transport('POST', '/printers'),
    async (org, i, tx) => { if ((await service.listInkMasterPrinters(org, tx)).some(p => p.name === i.name)) throw new store.InkMasterError('Printer name already exists', 409);
      return { isActive: true }; }, service.createInkMasterPrinter);
  const editPrinter = write('editPrinter', 'Update calculator printer settings.', target.extend({ patch: printer.partial().refine(nonempty) }), transport('PATCH', '/printers/:id'),
    async (org, i, tx) => ({ before: await getPrinter(org, i.id, tx) }), (org, i, tx) => service.updateInkMasterPrinter(org, i.id, i.patch, tx));
  const setActive = (active: boolean) => write(active ? 'activatePrinter' : 'deactivatePrinter', `${active ? 'Activate' : 'Deactivate'} a calculator printer without deleting saved specs.`, target,
    active ? transport('POST', '/printers/:id/activate') : transport('DELETE', '/printers/:id'), async (org, i, tx) => {
      const before = await getPrinter(org, i.id, tx);
      if (!active && before.isActive && !(await service.listInkMasterPrinters(org, tx)).some(p => p.id !== i.id && p.isActive)) throw new store.InkMasterError('The last active printer cannot be deleted', 409);
      return { before, isActive: active };
    }, (org, i, tx) => service.setInkMasterPrinterActive(org, i.id, active, tx));
  const createSpec = write('createSpec', 'Save an ink usage specification.', spec, transport('POST', '/specs'),
    async (org, i, tx) => ({ printer: await activePrinter(org, i.printerId, tx) }), service.createInkMasterSpec);
  const editSpec = write('editSpec', 'Update a saved ink usage specification.', target.extend({ patch: spec.partial().refine(nonempty) }), transport('PATCH', '/specs/:id'),
    async (org, i, tx) => ({ before: await getSpec(org, i.id, tx), ...(i.patch.printerId && { printer: await activePrinter(org, i.patch.printerId, tx) }) }),
    (org, i, tx) => service.updateInkMasterSpec(org, i.id, i.patch, tx));
  const deleteSpec = write('deleteSpec', 'Delete a saved ink usage specification.', target, transport('DELETE', '/specs/:id'),
    async (org, i, tx) => ({ before: await getSpec(org, i.id, tx) }), (org, i, tx) => service.deleteInkMasterSpec(org, i.id, tx));
  return { printers, specs, initialize, createPrinter, editPrinter, activatePrinter: setActive(true), deactivatePrinter: setActive(false), createSpec, editSpec, deleteSpec };
}
