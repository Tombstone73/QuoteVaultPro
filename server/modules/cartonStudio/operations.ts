import { z } from "zod";
import { sql } from "drizzle-orm";
import {
  defineStaffProtected,
  defineStaffRead,
  type StaffOperationTransport,
} from "../../operations";
import {
  fingerprint,
  tenantProjectionEvidence,
  nativeReplayEvidence,
} from "../../operations/readEvidence";
import {
  defaults,
  designSchema,
  styleSchema,
  modes,
  materialSchema,
  settingsSchema,
  type Saved,
  type Snapshot,
} from "@shared/cartonStudio/shared";
import { stats, largestEdgeStrip } from "@shared/cartonStudio/measures";
import { estimate } from "@shared/cartonStudio/optimizer/score";

import {
  type Actor,
  type Context,
  type Tx,
  type Database,
  context,
  lock,
  enabled,
  staff,
  admin,
  role,
  canWrite,
  fail,
  one,
} from "./context";
// Only registration, access policy and dispatch projections are needed by the host.
const library = () => import("./library");
const integrations = () => import("./integrations");

export const base = "/api/mini-apps/carton-studio";
const id = z.string().uuid(),
  ref = z.string().min(1).max(160),
  revision = z.number().int().positive().max(2147483647);
const empty = z.object({}).strict(),
  key = empty.extend({ id }),
  head = key.extend({ revision }),
  search = empty.extend({ q: z.string().trim().max(300).optional() });
const measurement = z.coerce.number().positive().max(200).optional();
const filter = search.extend({
  offset: z.coerce.number().int().min(0).max(1000000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  archived: z.boolean().optional(),
  favorite: z.boolean().optional(),
  style: styleSchema.optional(),
  status: z.string().max(40).optional(),
  material: ref.optional(),
  customer: z.string().max(300).optional(),
  job: z.string().max(300).optional(),
  length: measurement,
  width: measurement,
  height: measurement,
});
const designInput = empty.extend({ design: designSchema });
function partInfo(part: NonNullable<Snapshot["components"]>["base"]) {
  const { width, height, wall, area, spanX, spanY } = part;
  return {
    width,
    height,
    wall,
    area,
    spanX,
    spanY,
    cut: stats(part, "Cut"),
    crease: stats(part, "Crease"),
  };
}
function summary(s: Snapshot) {
  const page = s.sheet ?? s.blank;
  return {
    name: s.design.name,
    category: s.category,
    style: s.design.style,
    structure: s.structure,
    metrics: s.metrics,
    production: estimate(s),
    ...(s.components
      ? {
          plan: s.plan,
          base: partInfo(s.components.base),
          lid: partInfo(s.components.lid),
          ...(s.lidSheet
            ? {
                ...(s.design.preserveRemnant
                  ? { lidRemnant: largestEdgeStrip(s.lidSheet) }
                  : {}),
                lidSheetCut: stats(s.lidSheet, "Cut"),
                lidSheetCrease: stats(s.lidSheet, "Crease"),
              }
            : {}),
        }
      : {}),
    warning: s.warning,
    blank: { width: s.blank.width, height: s.blank.height },
    cut: stats(page, "Cut"),
    crease: stats(page, "Crease"),
    ...(s.sheet && s.design.preserveRemnant
      ? { remnant: largestEdgeStrip(s.sheet) }
      : {}),
  };
}
const compact = (result: unknown) => {
  if (Array.isArray(result)) return result.map(compactRow);
  if (typeof result === "object" && result !== null) {
    if ("items" in result && Array.isArray(result.items))
      return { ...result, items: result.items.map(compactRow) };
    if ("snapshot" in result)
      return {
        ...compactRow(result as Saved),
        manufacturing: summary((result as Saved).snapshot),
      };
  }
  return result;
};
function compactRow(row: Record<string, unknown>) {
  const { thumbnail: _thumbnail, snapshot: _snapshot, ...details } = row;
  return details;
}
type Schema = z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown>;
export function cartonOperations(database: Database) {
  const ctx = (a: Actor, tx?: Tx) => context(a, tx ?? database);
  // Shared policy functions are memoized by the live registry per enumeration.
  const visible = (guard: typeof staff) => async (a: Actor, tx?: Tx) => {
    if (!guard(a)) return false;
    try {
      return await enabled(ctx(a, tx));
    } catch (e) {
      if ((e as { cause?: { code: string } })?.cause?.code === "42P01")
        return false;
      throw e;
    }
  };
  const reader = visible(staff),
    writer = visible(canWrite),
    manager = visible(admin);
  const route = (method: StaffOperationTransport["method"], path: string) => [
    { method, path: base + path },
  ];
  function read<S extends Schema>(
    name: string,
    description: string,
    path: string,
    input: S,
    work: (c: Context, i: z.output<S>) => Promise<unknown>,
    method: "POST" | "GET" = "GET",
  ) {
    const op = "cartonStudio." + name;
    const recheck = async (a: Actor, raw: unknown) =>
      compact(await work(ctx(a), input.parse(raw)));
    return defineStaffRead({
      id: op,
      description,
      input,
      transports: route(method, path),
      available: name === "access" ? staff : reader,
      authorize: () => {},
      read: (a, i) => work(ctx(a), i),
      projectForDispatch: (_a, result) => compact(result),
      ...(name === "calculate" && { mcpRead: { project: (data: unknown) => ({
        ...(data as ReturnType<typeof summary>),
        units: { length: "inches", time: "seconds", remnantArea: "square inches", cost: "same currency as the supplied costs" },
      }) } }),
      evidence: ["calculate", "preview"].includes(name)
        ? tenantProjectionEvidence()
        : nativeReplayEvidence(op, recheck),
    });
  }
  function write<S extends Schema>(
    name: string,
    description: string,
    method: StaffOperationTransport["method"],
    path: string,
    input: S,
    inspect: (c: Context, i: z.output<S>) => Promise<unknown>,
    apply: (c: Context, i: z.output<S>) => Promise<unknown>,
    privileged = false,
  ) {
    return defineStaffProtected({
      id: "cartonStudio." + name,
      version: "1",
      description,
      input,
      effects: [description],
      transports: route(method, path),
      available: name === "setEnabled" ? admin : privileged ? manager : writer,
      authorize: async (a, _i, tx) => {
        if (tx) {
          const c = ctx(a, tx);
          await lock(c);
          if (name !== "setEnabled" && !(await enabled(c)))
            fail(403, "Carton Studio is disabled.");
        }
      },
      preview: async (a, i, tx) => {
        const before = await inspect(ctx(a, tx), i);
        const details = {
          before,
          changes:
            name === "import"
              ? { source: "Portable design", digest: fingerprint(i) }
              : i,
        };
        return {
          summary: description,
          details,
          revision: fingerprint(details),
        };
      },
      execute: async (a, i, tx) => {
        const c = ctx(a, tx);
        const result = await apply(c, i);
        const r = (result ?? {}) as Record<string, unknown>;
        const audit = {
          revision: r.revision,
          designId: r.designId,
          orderId: r.orderId,
          customerId: r.customerId,
          archived: r.archived,
          enabled: r.enabled,
          approved: (r.design as Saved["design"])?.approved,
          tested: (r.design as Saved["design"])?.tested,
        };
        await tx.execute(sql`insert into audit_logs(organization_id,user_id,action_type,entity_type,entity_id,description,new_values)
      values(${c.org},${c.user},${"cartonStudio." + name},'carton_studio',${String(r.id ?? i.id ?? c.org)},${description},${JSON.stringify(audit)})`);
        if (audit.orderId)
          await tx.execute(sql`insert into order_audit_log(order_id,user_id,action_type,note,metadata)
 values(${String(audit.orderId)},${c.user},${"cartonStudio." + name},${description},${JSON.stringify(audit)})`);
        return a.confirmedReview ? compact(result) : result;
      },
    });
  }
  const rateBox = z
    .object({
      outside: z.array(z.number().positive().max(240)).length(3),
      full: z.number().positive(),
      last: z.number().positive(),
      cartons: z.number().int().min(1).max(20),
    })
    .strict();
  const rates = defineStaffProtected({
    id: "cartonStudio.compareUps",
    version: "1",
    description:
      "Compare negotiated US UPS rates for up to three shortlisted packaging plans using an existing company-paid UPS draft. Confirm before transmitting.",
    effects: [
      "Send draft addresses and proposed package dimensions and weights to UPS for estimates only",
    ],
    transports: route("POST", "/compare-ups"),
    input: empty.extend({
      shipmentId: ref,
      options: z.array(rateBox).min(1).max(3),
    }),
    available: writer,
    authorize: async (a, _i, tx) => {
      if (!(await writer(a, tx))) fail(403, "Operator access required.");
    },
    preview: async (a, i, tx) => {
      const before = await (
        await import("./rates")
      ).previewRates(ctx(a, tx), i.shipmentId);
      const details = { before, options: i.options };
      return {
        summary:
          "Request UPS estimates for " +
          i.options.length +
          " packaging options. No purchase or draft changes.",
        details,
        revision: fingerprint(details),
      };
    },
    execute: async (a, i, tx) =>
      (await import("./rates")).compareRates(ctx(a, tx), i),
  });
  const settings = async (c: Context) =>
    (
      await one<{ settings: unknown }>(
        c,
        sql`select (select settings from carton_settings where organization_id=${c.org}) as settings`,
      )
    ).settings ?? defaults;
  const inspectHead = async (c: Context, i: { id: string; revision: number }) =>
    compact(await (await library()).current(c, i.id, i.revision, true));
  return [
    read(
      "access",
      "Read Carton Studio availability for the active organization.",
      "/access",
      empty,
      async (c) => {
        const info = await one<{
          name: string;
          organization: string;
          enabled: boolean;
        }>(
          c,
          sql`select o.name organization,coalesce(nullif(trim(concat_ws(' ',u.first_name,u.last_name)),''),u.email,u.id) as name,coalesce(s.enabled,true) enabled from organizations o join users u on u.id=${c.user} left join carton_settings s on s.organization_id=o.id where o.id=${c.org}`,
        );
        return {
          enabled: info.enabled,
          user: {
            name: info.name,
            organization: info.organization,
            id: c.user,
            orgId: c.org,
            role: role(c.a),
          },
        };
      },
    ),
    write(
      "setEnabled",
      "Enable or disable Carton Studio for this organization.",
      "PUT",
      "/access",
      empty.extend({ enabled: z.boolean() }),
      enabled,
      async (c, i) => {
        await c.db.execute(
          sql`insert into carton_settings(organization_id,enabled) values(${c.org},${i.enabled}) on conflict(organization_id) do update set enabled=excluded.enabled`,
        );
        return i;
      },
      true,
    ),
    read(
      "settings",
      "Read packaging machine and unit defaults.",
      "/settings",
      empty,
      settings,
    ),
    write(
      "updateSettings",
      "Update packaging defaults for new designs.",
      "PUT",
      "/settings",
      settingsSchema,
      settings,
      async (c, i) => {
        await c.db.execute(
          sql`insert into carton_settings(organization_id,settings) values(${c.org},${JSON.stringify(i)}) on conflict(organization_id) do update set settings=excluded.settings`,
        );
        return i;
      },
      true,
    ),
    read(
      "profiles",
      "Read packaging material profiles and current sheet costs.",
      "/materials",
      empty,
      async (c) => (await integrations()).profiles(c),
    ),
    rates,
    read(
      "productMaterial",
      "Look up one active product material by exact SKU or ID for packing.",
      "/product-material",
      empty
        .extend({
          id: ref.optional(),
          sku: z.string().trim().min(1).max(100).optional(),
        })
        .refine((i) => !!i.id !== !!i.sku, "Supply one SKU or material ID."),
      async (c, i) => (await import("./product")).product(c, i),
    ),
    read(
      "inventory",
      "Find sheet inventory for packaging profiles.",
      "/inventory",
      search,
      async (c, i) => (await integrations()).inventory(c, i.q),
    ),
    write(
      "createProfile",
      "Create a packaging profile without changing inventory.",
      "POST",
      "/materials",
      materialSchema,
      async (c, i) => (await integrations()).reviewedProfile(c, i),
      async (c, i) => (await integrations()).saveProfile(c, i),
      true,
    ),
    write(
      "updateProfile",
      "Edit a packaging profile for future estimates.",
      "PUT",
      "/materials/:id",
      key.extend({ profile: materialSchema }),
      async (c, i) => ({
        before:
          (await (await integrations()).profiles(c)).find(
            (p) => p.id === i.id,
          ) ?? fail(404, "Profile not found"),
        after: await (await integrations()).reviewedProfile(c, i.profile),
      }),
      async (c, i) => (await integrations()).saveProfile(c, i.profile, i.id),
      true,
    ),
    read(
      "search",
      "Search carton designs by name, material, internal dimensions in inches, customer, job, status and favorites.",
      "/designs",
      filter,
      async (c, i) => (await library()).list(c, i),
    ),
    read(
      "compatible",
      "Find cartons meeting minimum internal length, width and height including clearance in inches.",
      "/compatible",
      empty.extend({
        length: z.coerce.number().positive(),
        width: z.coerce.number().positive(),
        height: z.coerce.number().positive(),
      }),
      async (c, i) => (await library()).list(c, { ...i, minimum: true }),
    ),
    read(
      "design",
      "Read current packaging design and manufacturing requirements.",
      "/designs/:id",
      key,
      async (c, i) => (await library()).get(c, i.id),
    ),
    read(
      "history",
      "List immutable packaging revisions.",
      "/designs/:id/history",
      key,
      async (c, i) => (await library()).history(c, i.id),
    ),
    read(
      "revision",
      "Read an exact saved packaging revision.",
      "/designs/:id/history/:rev",
      head,
      async (c, i) => (await library()).get(c, i.id, i.revision),
    ),
    read(
      "calculate",
      "Calculate carton yield, distances, cost and sheets without saving.",
      "/calculate",
      designInput,
      async (_c, i) => summary(await (await library()).compute(i.design)),
      "POST",
    ),
    read(
      "preview",
      "Preview carton geometry without saving or consuming stock.",
      "/preview",
      designInput,
      async (_c, i) => {
        const s = await (await library()).compute(i.design);
        return {
          ...summary(s),
          blank: s.blank,
          sheet: s.sheet,
          ...(s.components
            ? { components: s.components, lidSheet: s.lidSheet }
            : {}),
        };
      },
      "POST",
    ),
    read(
      "export",
      "Generate DXF, SVG, PDF or portable JSON for a saved carton revision.",
      "/export",
      head.extend({
        mode: z.enum(modes),
        format: z.enum(["dxf", "svg", "pdf", "json"]),
      }),
      async (c, i) => {
        const { snapshot } = await (await library()).get(c, i.id, i.revision);
        try {
          return {
            format: i.format,
            content: (await import("@shared/cartonStudio/exporters")).serialize(
              snapshot,
              i.mode,
              i.format,
            ),
          };
        } catch {
          return fail(
            422,
            "Cannot export this page. Check the sheet size or choose a blank.",
          );
        }
      },
      "POST",
    ),
    write(
      "create",
      "Create a carton design with its manufacturing snapshot.",
      "POST",
      "/designs",
      designInput,
      async (c, i) => summary(await (await library()).checked(c, i.design)),
      async (c, i) => {
        const lib = await library();
        return lib.append(c, await lib.checked(c, i.design));
      },
    ),
    write(
      "saveRevision",
      "Save a new immutable carton revision. Structural changes clear approval and testing.",
      "PUT",
      "/designs/:id",
      head.extend({ design: designSchema }),
      async (c, i) => {
        const lib = await library();
        const current = await lib.current(c, i.id, i.revision);
        return {
          current: compact(current),
          proposed: summary(await lib.checked(c, i.design, current.snapshot)),
        };
      },
      async (c, i) => {
        const lib = await library();
        const current = await lib.current(c, i.id, i.revision);
        return lib.append(
          c,
          await lib.checked(c, i.design, current.snapshot),
          current,
        );
      },
    ),
    write(
      "duplicate",
      "Duplicate a carton revision as an unapproved draft.",
      "POST",
      "/designs/:id/duplicate",
      head.extend({ name: z.string().trim().min(1).max(160) }),
      async (c, i) => summary(await (await library()).duplicate(c, i)),
      async (c, i) => {
        const lib = await library();
        return lib.append(c, await lib.duplicate(c, i));
      },
    ),
    write(
      "archiveOrRestore",
      "Archive or restore a packaging design.",
      "PATCH",
      "/designs/:id",
      head.extend({ archived: z.boolean() }),
      inspectHead,
      async (c, i) => (await library()).mark(c, i),
    ),
    write(
      "favorite",
      "Change your packaging design favorites.",
      "PATCH",
      "/designs/:id/favorite",
      key.extend({ favorite: z.boolean() }),
      async (c, i) => compact(await (await library()).get(c, i.id)),
      async (c, i) => (await library()).mark(c, i),
    ),
    write(
      "restoreRevision",
      "Restore stored geometry as a new revision requiring fresh testing and approval.",
      "POST",
      "/designs/:id/restore",
      head.extend({ source: revision }),
      async (c, i) => ({
        head: await inspectHead(c, i),
        source: compact(await (await library()).get(c, i.id, i.source)),
      }),
      async (c, i) => {
        const lib = await library();
        const current = await lib.current(c, i.id, i.revision);
        return lib.append(
          c,
          lib.reset((await lib.get(c, i.id, i.source)).snapshot),
          current,
        );
      },
    ),
    write(
      "import",
      "Import a verified portable carton snapshot as an unapproved design.",
      "POST",
      "/import",
      empty.extend({ json: z.string().min(1).max(2800299) }),
      async (_c, i) => summary(await (await library()).imported(i.json)),
      async (c, i) => {
        const lib = await library();
        return lib.append(c, await lib.imported(i.json));
      },
    ),
    read(
      "targets",
      "Search for order or customer packaging links.",
      "/targets",
      search.extend({ kind: z.enum(["order", "customer"]) }),
      async (c, i) => (await integrations()).targets(c, i.kind, i.q ?? ""),
    ),
    read(
      "orderPackaging",
      "Read packaging links and product size suggestions for an order.",
      "/orders/:orderId",
      empty.extend({ orderId: ref }),
      async (c, i) => (await integrations()).order(c, i.orderId),
    ),
    read(
      "links",
      "List orders and customers associated with a carton.",
      "/links",
      empty.extend({ designId: id }),
      async (c, i) => (await integrations()).links(c, i),
    ),
    write(
      "associate",
      "Pin an immutable carton revision to an order or customer. No billing or stock changes.",
      "POST",
      "/links",
      empty
        .extend({
          designId: id,
          revision,
          orderId: ref.optional(),
          customerId: ref.optional(),
        })
        .refine((i) => !!i.orderId !== !!i.customerId),
      async (c, i) => ({
        target: await (await integrations()).target(c, i),
        design: compact(await (await library()).get(c, i.designId, i.revision)),
      }),
      async (c, i) => (await integrations()).link(c, i),
    ),
    write(
      "unlink",
      "Remove an order or customer packaging association.",
      "DELETE",
      "/links/:id",
      key,
      async (c, i) =>
        (await (await integrations()).links(c, i))[0] ??
        fail(404, "Link not found"),
      async (c, i) => {
        const before =
          (await (await integrations()).links(c, i))[0] ??
          fail(404, "Link not found");
        await c.db.execute(
          sql`delete from carton_design_links where organization_id=${c.org} and id=${i.id}`,
        );
        return before;
      },
    ),
  ];
}
