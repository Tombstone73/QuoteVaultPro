import { z } from 'zod';
import { insertCustomerSchema, updateCustomerSchema } from '@shared/schema';
import { boundedStaffDocument } from './boundedStaffDocument';

// Use the native field set. Represent dates as JSON in a saved review, and
// distinguish the customer's linked account from the authenticated actor.
const date = z.string().datetime({ offset: true }).nullable().optional();
const wire = {
  linkedAccountId: insertCustomerSchema.shape.userId,
  taxRateOverride: z.coerce.number().min(0).max(0.30).nullable().optional(),
  qbFieldOverrides: boundedStaffDocument(z.record(z.boolean())).nullable().optional(),
  syncedAt: date, mergedAt: date, creditLimitConfiguredAt: date,
};
export const createFields = insertCustomerSchema.omit({ userId:true, creditLimit:true, paymentTerms:true }).extend(wire);
export const editFields = updateCustomerSchema.omit({ userId:true, creditLimit:true, paymentTerms:true }).extend(wire).strict();

export function nativeFormFields<T extends z.output<typeof editFields>>(fields:T) {
  const {linkedAccountId,syncedAt,mergedAt,creditLimitConfiguredAt,...rest}=fields;
  return {...rest,...(linkedAccountId===undefined?{}:{userId:linkedAccountId}),
    ...(syncedAt===undefined?{}:{syncedAt:syncedAt===null?null:new Date(syncedAt)}),
    ...(mergedAt===undefined?{}:{mergedAt:mergedAt===null?null:new Date(mergedAt)}),
    ...(creditLimitConfiguredAt===undefined?{}:{creditLimitConfiguredAt:creditLimitConfiguredAt===null?null:new Date(creditLimitConfiguredAt)})};
}

export function wireFormFields(fields: Record<string,unknown>) {
  const {userId,...rest}=fields;
  return {...Object.fromEntries(Object.entries(rest).map(([key,value])=>[key,value instanceof Date?value.toISOString():value])),...(userId===undefined?{}:{linkedAccountId:userId})};
}
