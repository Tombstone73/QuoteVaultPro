import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { globalVariables, insertGlobalVariableSchema } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor as Actor, type StaffOperationTransaction as Tx } from './index';
import { isNumberingName, numberingOperations as numbers, settingsManager } from './catalogSettings';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';

const fields = insertGlobalVariableSchema.strict().extend({ value: z.union([z.string(), z.number().finite()]) });
const drafts = settingsCapture<{ action: 'create'|'edit'|'delete'; id?: string; fields: Partial<z.output<typeof fields>> }>();
type Draft = ReturnType<typeof drafts.resolve>;
const unavailable = () => new StaffOperationError(404, 'Global variable not found');
const managed = () => Object.assign(new StaffOperationError(403, 'The shared Job Number sequence is managed by the system allocator.'), { code: 'SHARED_JOB_NUMBER_SEQUENCE_MANAGED' });
export function captureVariable(a: Actor, action: Draft['action'], id: string | undefined, body: unknown) {
  const input = action === 'delete' ? {} : (action === 'create' ? fields : fields.partial()).parse(body);
  if (input.name === 'next_job_number') throw managed();
  return drafts.capture(a, { action, id, fields: input });
}
const native = new WeakMap<object, unknown>();
export const variableFormResult = (output: object) => native.get(output) ?? output;

async function state(a: Actor, draft: Draft, tx?: Tx) {
  const where = and(eq(globalVariables.organizationId, a.organizationId), draft.action === 'create' ? eq(globalVariables.name, draft.fields.name!) : eq(globalVariables.id, draft.id!));
  const q = (tx ?? db).select().from(globalVariables).where(where).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (draft.action === 'create' && row) throw new StaffOperationError(409, 'Global variable already exists');
  if (draft.action !== 'create' && !row) throw unavailable();
  if (row?.name === 'next_job_number') throw managed();
  const name = row?.name ?? draft.fields.name!;
  if (row && draft.fields.name !== undefined && draft.fields.name !== row.name && (isNumberingName(row.name) || isNumberingName(draft.fields.name))) throw new StaffOperationError(400, 'Cannot rename a managed numbering variable');
  return { row, where, numbering: isNumberingName(name) };
}
function numberChange(d: Draft) {
  if (d.action === 'create') return { op: numbers.create, input: numbers.create.input.parse({ name: d.fields.name, value: d.fields.value, isActive: d.fields.isActive }) } as const;
  if (d.action === 'delete') return { op: numbers.remove, input: { id: d.id! } } as const;
  if (d.fields.value !== undefined || d.fields.isActive !== undefined) return { op: numbers.update, input: numbers.update.input.parse({ id: d.id, value: d.fields.value, isActive: d.fields.isActive }) } as const;
  return null;
}
export const capturedVariable = defineStaffProtected({ id:'catalog.apply_variable_form', version:'1', description:'Apply the administrator-captured create, edit or deletion of a global variable, including private values and numbering metadata.',
  transports:[{method:'POST',path:'/api/global-variables'}, {method:'PATCH',path:'/api/global-variables/:id'}, {method:'DELETE',path:'/api/global-variables/:id'}], input:capturedSettingsInput,
  available:settingsManager, authorize:()=>{}, authorizeReceipt:settingsReceiptOwner, effects:['Apply the exact captured variable form to the selected organization record'],
  async preview(a,i,tx) {
    const d = drafts.resolve(a,i.handle), {row,numbering} = await state(a,d,tx);
    const n = numbering ? numberChange(d) : null;
    if (n) await n.op.preview(a,n.input as never,tx);
    if (!numbering && d.action !== 'delete') (d.action === 'create' ? insertGlobalVariableSchema.strict() : insertGlobalVariableSchema.partial().strict()).parse(d.fields);
    return { summary:`${d.action} captured global variable`, revision:privateRevision([i.handle,row ?? null]), details:{ action:d.action, targetId:row?.id ?? null, fields:Object.keys(d.fields).sort(), ownerId:a.userId, organizationId:a.organizationId } };
  },
  async execute(a,i,tx) {
    const d = drafts.resolve(a,i.handle,true), {row,where,numbering} = await state(a,d,tx);
    try {
      let result: unknown;
      if (numbering) {
        const n = numberChange(d);
        result = n ? await n.op.execute(a,n.input as never,tx) : row;
        if (d.action !== 'delete' && (d.fields.description !== undefined || d.fields.category !== undefined)) {
          const id = (result as { id:string }).id;
          [result] = await tx.update(globalVariables).set({ description:d.fields.description, category:d.action === 'create' ? d.fields.category || 'numbering' : d.fields.category, updatedAt:new Date() }).where(and(eq(globalVariables.organizationId,a.organizationId),eq(globalVariables.id,id))).returning();
        }
      } else if (d.action === 'delete') {
        await tx.delete(globalVariables).where(where); result = { message:'Global variable deleted successfully' };
      } else if (d.action === 'create') {
        [result] = await tx.insert(globalVariables).values({ ...insertGlobalVariableSchema.strict().parse(d.fields),organizationId:a.organizationId }).returning();
      } else {
        [result] = await tx.update(globalVariables).set({ ...insertGlobalVariableSchema.partial().strict().parse(d.fields),updatedAt:new Date() }).where(where).returning();
      }
      const safe = { success:true, action:d.action, id:row?.id ?? (result as {id:string}).id };
      native.set(safe,result); return safe;
    } catch (e) { if (e instanceof StaffOperationError) throw e; throw new StaffOperationError(400,'Could not apply captured global variable settings.'); }
  },
});
