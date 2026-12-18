import { sql, type SQL } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import {
  designSchema,
  folderStyles,
  folderCodes,
  sameStructure,
  type Design,
  type Row,
  type Saved,
  type Snapshot,
} from "@shared/cartonStudio/shared";
const engine = () => import("@shared/cartonStudio/nesting");
import { one, rows, fail, type Context } from "./context";
import { reviewedProfile } from "./integrations";

const folderKeywords = JSON.stringify(
  Object.fromEntries(
    folderCodes.map((code) => {
      const style = folderStyles[code];
      return [code, ["FEFCO", code, style.family, style.name].join(" ")];
    }),
  ),
);
export type Filter = {
  minimum?: boolean;
  limit?: number;
  offset?: number;
  archived?: boolean;
  favorite?: boolean;
  q?: string;
  style?: string;
  material?: string;
  customer?: string;
  job?: string;
  status?: string;
  length?: number;
  width?: number;
  height?: number;
};
function query(
  c: Context,
  filter: Filter = {},
  id?: string,
  revision?: number,
  history = false,
) {
  const conditions: SQL[] = [sql`d.organization_id=${c.org}`];
  if (id) conditions.push(sql`d.id=${id}`);
  else conditions.push(sql`d.archived=${filter.archived ?? false}`);
  if (!history)
    conditions.push(
      revision ? sql`r.revision=${revision}` : sql`r.revision=d.revision`,
    );
  const f = filter;
  if (f.favorite) conditions.push(sql`f.user_id is not null`);
  if (f.style) conditions.push(sql`p->>'style'=${f.style}`);
  if (f.material) conditions.push(sql`p#>>'{material,name}'=${f.material}`);
  for (const axis of ["length", "width", "height"] as const)
    if (f[axis] != null)
      conditions.push(
        sql`(p->>${axis}::text)::numeric ${f.minimum ? sql`>=` : sql`=`} ${f[axis]}`,
      );
  for (const field of ["customer", "job"] as const)
    if (f[field])
      conditions.push(sql`(p->>${field}::text ilike ${"%" + f[field] + "%"} or exists(
 select 1 from carton_design_links l left join orders o on o.id=l.order_id and o.organization_id=l.organization_id
 left join customers cu on cu.id=coalesce(l.customer_id,o.customer_id) and cu.organization_id=l.organization_id
 where l.organization_id=d.organization_id and l.design_id=d.id and ${field === "customer" ? sql`cu.company_name` : sql`o.order_number`} ilike ${"%" + f[field] + "%"}))`);
  if (f.status) {
    const states: Record<string, SQL> = {
      Approved: sql`p->>'approved'='true'`,
      "Not approved": sql`p->>'approved'='false'`,
      "Physically tested": sql`p->>'tested'='true'`,
    };
    conditions.push(
      Object.hasOwn(states, f.status)
        ? states[f.status]
        : sql`p->>'stage'=${f.status} and p->>'approved'='false' and p->>'tested'='false'`,
    );
  }
  const number = sql`'CS-'||lpad(d.number::text,greatest(5,length(d.number::text)),'0')`;
  for (const part of (f.q ?? "")
    .replace(/(\d)\s*[x×]\s*(?=\d)/gi, "$1 ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 10)) {
    conditions.push(
      sql`concat_ws(' ',${number},p->>'name',p->>'job',p->>'customer',p->>'style',case p->>'style' when '0300' then 'Trays FEFCO 0300 Base and lid' when 'CJ-D' then 'Center Joint with dust flaps' when 'CJ-N' then 'Center Joint without dust flaps' else ${folderKeywords}::jsonb->>(p->>'style') end,p->>'tags',p->>'description',p#>>'{material,name}',p#>>'{material,sku}',p->>'length',p->>'width',p->>'height') ilike ${"%" + part + "%"}`,
    );
  }
  return sql`select d.id,${number} as number,d.archived,d.created_at as "createdAt",coalesce(nullif(trim(concat_ws(' ',a.first_name,a.last_name)),''),a.email,a.id) as "createdBy",
 r.modified_at as "modifiedAt",coalesce(nullif(trim(concat_ws(' ',b.first_name,b.last_name)),''),b.email,b.id) as "modifiedBy",r.revision,r.thumbnail,p as design,r.snapshot->>'engineVersion' as "engineVersion",
 f.user_id is not null as favorite ${history ? sql`` : id ? sql`,r.snapshot` : sql`,count(*) over()::int as total`}
 from carton_designs d join carton_design_revisions r on (r.organization_id,r.design_id)=(d.organization_id,d.id)
 cross join lateral (select r.snapshot->'design' as p) payload
 join users a on a.id=d.created_by join users b on b.id=r.modified_by
 left join carton_favorites f on f.organization_id=d.organization_id and f.design_id=d.id and f.user_id=${c.user}
 where ${sql.join(conditions, sql` and `)} order by ${history ? sql`r.revision desc` : sql`d.modified_at desc,d.id`}
 ${id ? sql`` : sql`limit ${f.limit ?? 60} offset ${f.offset ?? 0}`}`;
}
export async function list(c: Context, filter: Filter) {
  const result = await rows<Row & { total: number }>(c, query(c, filter));
  return {
    items: result.map(({ total: _total, ...item }) => item),
    total: result[0]?.total ?? 0,
  };
}
export function history(c: Context, id: string) {
  return rows<Row>(c, query(c, {}, id, undefined, true));
}
export function get(c: Context, id: string, rev?: number) {
  return one<Saved>(c, query(c, {}, id, rev));
}
export async function current(
  c: Context,
  id: string,
  rev: number,
  allowArchived = false,
) {
  const row = await get(c, id);
  if (row.revision !== rev)
    return fail(409, "A newer revision exists. Reopen or save a copy.");
  if (!allowArchived && row.archived)
    return fail(409, "Restore the archived design before editing.");
  return row;
}
export async function compute(d: Design, prior?: Snapshot) {
  const { manufacture, reprice } = await engine();
  try {
    if (prior && sameStructure(prior.design, d)) return reprice(prior, d);
    return manufacture(prior ? { ...d, tested: false, approved: false } : d);
  } catch (e) {
    return fail(422, (e as Error).message);
  }
}
export function reset(s: Snapshot, name = s.design.name): Snapshot {
  return {
    ...s,
    design: { ...s.design, name, approved: false, tested: false },
  };
}
export async function imported(raw: string) {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return fail(400, "Invalid JSON file");
  }
  const parsed = designSchema.safeParse((input as Snapshot)?.design);
  if (!parsed.success) return fail(400, "Invalid Carton Studio design");
  const snapshot = await compute(parsed.data);
  if (!isDeepStrictEqual(input, snapshot))
    return fail(
      422,
      "Unsupported version or inconsistent manufacturing snapshot.",
    );
  // Portable board snapshots carry no authority over the destination inventory.
  const {
    inventoryId: _inventory,
    costWarning: _warning,
    ...material
  } = snapshot.design.material;
  snapshot.design.material = material;
  return reset(snapshot);
}
export async function checked(c: Context, d: Design, prior?: Snapshot) {
  if (
    d.material.inventoryId &&
    (!prior ||
      !sameStructure(prior.design, d) ||
      d.cost !== prior.design.cost ||
      d.quantity !== prior.design.quantity ||
      d.pieces !== prior.design.pieces)
  ) {
    const verified = await reviewedProfile(c, d.material, d);
    if (
      d.cost !== verified.cost ||
      d.material.cost !== verified.cost ||
      verified.sku !== d.material.sku ||
      verified.supplier !== d.material.supplier
    )
      return fail(
        409,
        "Inventory changed. Refresh and reselect the current board before saving.",
      );
  }
  return compute(d, prior);
}
export async function duplicate(
  c: Context,
  i: { id: string; revision: number; name: string },
) {
  const s = reset((await get(c, i.id, i.revision)).snapshot, i.name);
  const material = await reviewedProfile(c, s.design.material, s.design);
  // Reuse immutable paths. Only commercial attributes change on a copy.
  const design: Design = {
    ...s.design,
    stage: "Draft",
    material,
    cost: material.inventoryId ? material.cost : s.design.cost,
  };
  return (await engine()).reprice({ ...s, design }, design);
}
// The caller holds the organization's transaction lock. Only this function advances the head.
export async function append(c: Context, s: Snapshot, previous?: Saved) {
  const revision = previous ? previous.revision + 1 : 1;
  let id = previous?.id;
  if (previous) {
    await one(
      c,
      sql`update carton_designs set revision=${revision},modified_at=now() where organization_id=${c.org} and id=${id} and revision=${previous.revision} and not archived returning id`,
    );
  } else {
    const { n } = await one<{ n: number }>(
      c,
      sql`insert into carton_settings(organization_id,next_number) values(${c.org},2) on conflict(organization_id) do update set next_number=carton_settings.next_number+1 returning next_number-1 n`,
    );
    id = (
      await one<{ id: string }>(
        c,
        sql`insert into carton_designs(organization_id,number,created_by) values(${c.org},${n},${c.user}) returning id`,
      )
    ).id;
  }
  const thumb =
    previous && s.blank === previous.snapshot.blank
      ? previous.thumbnail
      : "data:image/svg+xml;base64," +
        Buffer.from(
          (await import("@shared/cartonStudio/exporters"))
            .svg(s.blank)
            .replaceAll(
              'stroke-width=".045"',
              'stroke-width="' +
                Math.max(s.blank.width, s.blank.height) / 170 +
                '"',
            ),
        ).toString("base64");
  await c.db
    .execute(sql`insert into carton_design_revisions(organization_id,design_id,revision,snapshot,thumbnail,modified_by)
 values(${c.org},${id},${revision},${JSON.stringify(s)},${thumb},${c.user})`);
  return get(c, id!);
}
export async function mark(
  c: Context,
  i: { id: string; revision?: number; archived?: boolean; favorite?: boolean },
) {
  if (i.favorite !== undefined) {
    await get(c, i.id);
    await c.db.execute(
      i.favorite
        ? sql`insert into carton_favorites values(${c.org},${c.user},${i.id}) on conflict do nothing`
        : sql`delete from carton_favorites where organization_id=${c.org} and design_id=${i.id} and user_id=${c.user}`,
    );
  } else {
    await current(c, i.id, i.revision!, true);
    await c.db.execute(
      sql`update carton_designs set archived=${i.archived} where organization_id=${c.org} and id=${i.id}`,
    );
  }
  return get(c, i.id);
}
