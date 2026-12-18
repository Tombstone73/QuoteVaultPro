import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db";
import {
  StaffOperationError,
  type StaffOperationActor as Actor,
  type StaffOperationTransaction as Tx,
} from "../../operations";
export type { Actor, Tx };
export type Database = Tx | typeof db;
export const fail = (status: number, message: string): never => {
  throw new StaffOperationError(status, message);
};
export const admin = (a: Actor) =>
  ["owner", "admin"].includes(a.organizationRole ?? "");
export const canWrite = (a: Actor) =>
  admin(a) || ["manager", "employee"].includes(a.organizationRole ?? "");
export const staff = (a: Actor) =>
  Boolean(
    a.userId &&
    a.organizationId &&
    (canWrite(a) || a.organizationRole === "member"),
  );
export const role = (a: Actor) =>
  admin(a) ? "admin" : canWrite(a) ? "operator" : "viewer";
export type Context = { a: Actor; org: string; user: string; db: Database };
export const context = (a: Actor, database: Database = db): Context => ({
  a,
  org: a.organizationId,
  user: a.userId,
  db: database,
});
export async function rows<T>(c: Context, query: SQL): Promise<T[]> {
  return (await c.db.execute(query)).rows as T[];
}
export async function one<T>(c: Context, query: SQL): Promise<T> {
  return (await rows<T>(c, query))[0] ?? fail(404, "Record not found");
}
export async function enabled(c: Context) {
  return (
    (
      await rows<{ enabled: boolean }>(
        c,
        sql`select enabled from carton_settings where organization_id=${c.org}`,
      )
    )[0]?.enabled ?? true
  );
}
export async function lock(c: Context) {
  await c.db.execute(
    sql`select pg_advisory_xact_lock(hashtext('carton-studio'),hashtext(${c.org}))`,
  );
}
