import { z } from 'zod';

// Only nested business documents may use open-ended JSON. The surrounding
// operation envelope remains strict and supplies all authority from its actor.
const bounded = new WeakSet<z.ZodTypeAny>();
const reserved = new Set(['proto', 'prototype', 'constructor', 'tojson', 'organizationid', 'orgid', 'tenantid', 'userid', 'actoruserid', 'actorid', 'owneruserid', 'organizationrole', 'orgrole', 'actororgrole', 'permissions', 'grants', 'isadmin', 'isowner']);

function validDocument(root: unknown): boolean {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  const seen = new WeakSet<object>();
  let nodes = 0, bytes = 0;
  // Keep native requests up to the existing HTTP JSON ceiling; the smaller
  // human-review card limit is checked separately, never by truncating data.
  const maxBytes = 3 * 1024 * 1024;
  function visit(value: unknown, depth: number): boolean {
    if (++nodes > 100000 || depth > 32 || bytes > maxBytes) return false;
    if (typeof value === 'string') { bytes += Buffer.byteLength(value); return bytes <= maxBytes; }
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return true;
    if (typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (!array && proto !== null && (Object.getPrototypeOf(proto) !== null || !Object.hasOwn(proto, 'hasOwnProperty'))) return false;
    if (array && value.length > 100000 - nodes) return false;
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) return false;
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || reserved.has(key.replace(/[^a-z0-9]/gi, '').toLowerCase())) return false;
      if (array && !/^(0|[1-9][0-9]*)$/.test(key)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      bytes += Buffer.byteLength(key) + 3;
      if (!descriptor.enumerable || !('value' in descriptor) || !visit(descriptor.value, depth + 1)) return false;
    }
    return true;
  }
  return visit(root, 0);
}

export function boundedStaffDocument<S extends z.ZodTypeAny>(schema: S, normalize?: (input: Record<string,unknown>) => Record<string,unknown>) {
  if (!(schema instanceof z.ZodRecord) && !(schema instanceof z.ZodObject && schema._def.unknownKeys === 'strict')) {
    throw new Error('A bounded document requires a native record or strict object schema');
  }
  const guarded = z.preprocess<S>((raw, ctx) => {
    if (!validDocument(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid or oversized JSON document, or reserved authority key.', fatal: true });
      return z.NEVER;
    }
    return normalize ? normalize(raw as Record<string,unknown>) : raw;
  }, schema);
  bounded.add(guarded);
  return guarded;
}
export const isBoundedStaffDocument = (schema: z.ZodTypeAny) => bounded.has(schema);
