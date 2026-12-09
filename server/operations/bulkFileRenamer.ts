import { z } from 'zod';
import { buildLocalRenamePlan } from '@shared/fileUploadNaming';
import { defineStaffRead, type StaffOperationActor } from './index';

const base = '/api/tools/bulk-file-renamer';
const empty = z.object({}).strict();
// Only leaf names cross this boundary, including in failed previews.
const namePart = (max: number) => z.string().min(1).max(max).regex(/^[^:/\\\x00-\x1f]+$/).refine(s => s !== '.' && s !== '..');
export const renamePlanInput = z.object({
  prefix: namePart(100),
  filenames: z.array(namePart(255)).min(1).max(500),
}).strict();

export function bulkFileRenamerOperations(isEnabled: (org: string) => Promise<boolean>) {
  const staff = (a: StaffOperationActor) => a.permissions.includes('assistant.internal_staff');
  const enabled = async (a: StaffOperationActor) => staff(a) && await isEnabled(a.organizationId);
  const authorize = () => {}; // Registry re-evaluates availability for every read.
  const status = defineStaffRead({ id: 'bulkFileRenamer.status', description: 'Check whether File Prefix Tools are enabled for this organization.',
    transports: [{ method: 'GET', path: `${base}/status` }], input: empty, available: staff, authorize,
    read: async a => ({ enabled: await isEnabled(a.organizationId) }) });
  const preview = defineStaffRead({ id: 'bulkFileRenamer.preview', description: 'Preview proposed Windows filenames from supplied base names only. Does not approve or rename files.',
    transports: [{ method: 'POST', path: `${base}/preview` }], input: renamePlanInput, available: enabled, authorize,
    read: (_a, { prefix, filenames }) => ({ prefix, entries: buildLocalRenamePlan(prefix, filenames) }) });
  const handoff = defineStaffRead({ id: 'bulkFileRenamer.handoff', description: 'Direct staff to the attended browser workflow for approving a plan and running the local helper.',
    transports: [{ method: 'GET', path: `${base}/helper` }], input: empty, available: enabled, authorize,
    read: () => ({ browserOnly: true, instruction: 'Open Tools > Bulk File Renamer. Select files, preview names and approve the plan there. Confirm matching local files in the Windows helper.' }) });
  return { status, preview, handoff };
}
