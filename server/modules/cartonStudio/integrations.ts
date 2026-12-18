import { sql } from "drizzle-orm";
import {
  calculateNormalizedMaterialCost,
  normalizeMaterialPurchaseUnit,
} from "@shared/materialVendorCost";
import { normalizeMaterialUnit } from "@shared/materialUnits";
import {
  initialMaterials,
  rounded,
  type Material,
} from "@shared/cartonStudio/shared";
import { fail, rows, one, type Context } from "./context";

type Stock = {
  id: string;
  name: string;
  sku: string;
  supplier: string;
  width: number | null;
  height: number | null;
  inventoryUnit: string;
  materialForm: string;
  vendorCostUnit: string | null;
  vendorCostPerUnit: string | null;
  inventoryUnitsPerPurchaseUnit: string | null;
  costPerUnit: string;
};
export function sheetCost(s: Stock) {
  const unit = normalizeMaterialUnit(s.inventoryUnit);
  const purchase = normalizeMaterialPurchaseUnit(s.vendorCostUnit);
  const quantity = s.inventoryUnitsPerPurchaseUnit;
  const factor =
    unit === "sheet" || unit === "each"
      ? 1
      : unit === "square_foot" && s.width && s.height
        ? (s.width * s.height) / 144
        : 0;
  if (!factor || factor <= 0) return null;
  if (s.vendorCostPerUnit != null && Number(s.vendorCostPerUnit) > 0) {
    if (!quantity && purchase !== unit) {
      if (purchase === "sheet" && unit === "square_foot")
        return Number(s.vendorCostPerUnit);
      if (purchase === "square_foot" && unit === "sheet" && s.width && s.height)
        return rounded(
          (Number(s.vendorCostPerUnit) * s.width * s.height) / 144,
        );
      return null;
    }
    const normalized = calculateNormalizedMaterialCost(s);
    return normalized === null ? null : rounded(normalized * factor);
  }
  return Number(s.costPerUnit) > 0
    ? rounded(Number(s.costPerUnit) * factor)
    : null;
}
export async function inventory(c: Context, q = "", ids?: string[]) {
  if (ids && !ids.length) return [];
  const found = await rows<Stock>(
    c,
    sql`select id,name,sku,coalesce(preferred_vendor_name,'') supplier,width::float8,height::float8,
 inventory_unit as "inventoryUnit",material_form as "materialForm",vendor_cost_unit as "vendorCostUnit",vendor_cost_per_unit as "vendorCostPerUnit",
 inventory_units_per_purchase_unit as "inventoryUnitsPerPurchaseUnit",cost_per_unit as "costPerUnit" from materials
 where organization_id=${c.org} and is_active and coalesce(material_form,type)='sheet'
 ${
   ids
     ? sql`and id in (${sql.join(
         ids.map((id) => sql`${id}`),
         sql`,`,
       )})`
     : sql`and (name ilike ${"%" + q + "%"} or sku ilike ${"%" + q + "%"})`
 } order by name,id ${ids ? sql`` : sql`limit 60`}`,
  );
  return found.map((s) => {
    const cost = sheetCost(s);
    return {
      id: s.id,
      name: s.name,
      sku: s.sku,
      supplier: s.supplier,
      cost,
      width: s.width,
      height: s.height,
      ...(cost == null
        ? {
            costWarning:
              "Verify purchase conversion in Inventory before linking.",
          }
        : {}),
    };
  });
}
function presets() {
  return initialMaterials().map((m, i) => ({
    ...m,
    id: "41a939c4-e995-4af9-911c-00000000000" + i,
  }));
}
export async function profiles(c: Context) {
  const custom = await rows<{ profile: Material; material_id: string | null }>(
    c,
    sql`select profile,material_id from carton_material_profiles where organization_id=${c.org} order by profile->>'name'`,
  );
  const stock = await inventory(
    c,
    "",
    custom.flatMap((r) => (r.material_id ? [r.material_id] : [])),
  );
  const all = new Map<string, Material>(presets().map((m) => [m.id, m]));
  for (const { profile: m, material_id } of custom) {
    const linked = stock.find((s) => s.id === material_id);
    if (material_id && linked && linked.cost !== null)
      all.set(m.id, {
        ...m,
        inventoryId: material_id,
        sku: linked.sku,
        supplier: linked.supplier,
        cost: linked.cost,
      });
    else if (material_id || m.inventoryId)
      all.set(m.id, {
        ...m,
        active: false,
        costWarning:
          "Inventory stock unavailable or missing conversion. Relink this profile.",
      });
    else all.set(m.id, m);
  }
  return Array.from(all.values());
}
export async function reviewedProfile(
  c: Context,
  m: Material,
  sheet: Pick<Material, "sheetWidth" | "sheetHeight"> = m,
) {
  const { costWarning: _warning, ...profile } = m;
  if (!m.inventoryId) return profile;
  const [linked] = await inventory(c, "", [m.inventoryId]);
  if (!linked || linked.cost == null)
    return fail(409, "Select active sheet stock with a valid cost conversion.");
  if (
    linked.width &&
    linked.height &&
    (Math.max(sheet.sheetWidth, sheet.sheetHeight) >
      Math.max(linked.width, linked.height) + 0.001 ||
      Math.min(sheet.sheetWidth, sheet.sheetHeight) >
        Math.min(linked.width, linked.height) + 0.001)
  )
    return fail(
      422,
      "Sheet exceeds the linked inventory size. Select larger stock or reduce the sheet.",
    );
  return {
    ...profile,
    cost: linked.cost,
    sku: linked.sku,
    supplier: linked.supplier,
  };
}
export async function saveProfile(c: Context, m: Material, id?: string) {
  const profile = await reviewedProfile(c, {
    ...m,
    id: id ?? crypto.randomUUID(),
  });
  if (
    id &&
    !presets().some((m) => m.id === id) &&
    !(
      await rows(
        c,
        sql`select id from carton_material_profiles where organization_id=${c.org} and id=${id}`,
      )
    ).length
  )
    return fail(404, "Profile not found");
  await c.db
    .execute(sql`insert into carton_material_profiles (organization_id,id,profile,material_id) values (${c.org},${profile.id},${JSON.stringify(profile)},${profile.inventoryId ?? null})
 on conflict(organization_id,id) do update set profile=excluded.profile,material_id=excluded.material_id`);
  return profile;
}
export async function targets(
  c: Context,
  kind: "order" | "customer",
  q: string,
) {
  const text = "%" + q + "%";
  return rows<{ id: string; label: string }>(
    c,
    kind === "order"
      ? sql`select o.id,concat('#',o.order_number,' · ',cu.company_name) as label from orders o
 left join customers cu on cu.id=o.customer_id and cu.organization_id=o.organization_id
 where o.organization_id=${c.org} and (o.order_number ilike ${text} or cu.company_name ilike ${text}) order by o.created_at desc limit 30`
      : sql`select id,company_name as label from customers where organization_id=${c.org} and company_name ilike ${text} order by company_name limit 30`,
  );
}
export async function links(
  c: Context,
  filter: { designId?: string; orderId?: string; id?: string },
) {
  return rows<{
    id: string;
    designId: string;
    revision: number;
    orderId: string | null;
    customerId: string | null;
    name: string;
  }>(
    c,
    sql`
 select l.id,l.design_id as "designId",l.revision,l.order_id as "orderId",coalesce(l.customer_id,o.customer_id) as "customerId",
 o.order_number as "orderNumber",coalesce(cu.company_name,'') as customer,
 'CS-'||lpad(d.number::text,greatest(5,length(d.number::text)),'0') as number,r.snapshot#>>'{design,name}' as name
 from carton_design_links l join carton_designs d on (d.organization_id,d.id)=(l.organization_id,l.design_id)
 join carton_design_revisions r on (r.organization_id,r.design_id,r.revision)=(l.organization_id,l.design_id,l.revision)
 left join orders o on o.id=l.order_id and o.organization_id=l.organization_id
 left join customers cu on cu.id=coalesce(l.customer_id,o.customer_id) and cu.organization_id=l.organization_id
 where l.organization_id=${c.org} and ${filter.id ? sql`l.id=${filter.id}` : filter.orderId ? sql`l.order_id=${filter.orderId}` : sql`l.design_id=${filter.designId}`} order by l.created_at desc`,
  );
}
export async function order(c: Context, id: string) {
  const head = await one<Record<string, unknown>>(
    c,
    sql`select o.id,o.order_number as number,o.customer_id as "customerId",coalesce(cu.company_name,'') as customer
 from orders o left join customers cu on cu.id=o.customer_id and cu.organization_id=o.organization_id where o.organization_id=${c.org} and o.id=${id}`,
  );
  const lines = await rows(
    c,
    sql`select l.id,l.description,l.width::float8,l.height::float8,l.quantity,m.id as "materialId",m.name as "materialName" from order_line_items l join orders o on l.order_id=o.id
 left join materials m on m.id=l.material_id and m.organization_id=o.organization_id and m.is_active
 where o.organization_id=${c.org} and o.id=${id} and l.status not in ('canceled','cancelled') order by l.id`,
  );
  return { ...head, lines, links: await links(c, { orderId: id }) };
}
export type Association = {
  designId: string;
  revision: number;
  orderId?: string;
  customerId?: string;
};
export async function target(c: Context, i: Association) {
  return one<{ id: string; label: string }>(
    c,
    i.orderId
      ? sql`select id,order_number as label from orders where organization_id=${c.org} and id=${i.orderId}`
      : sql`select id,company_name as label from customers where organization_id=${c.org} and id=${i.customerId}`,
  );
}
export async function link(c: Context, i: Association) {
  await target(c, i);
  const { id } = await one<{ id: string }>(
    c,
    sql`insert into carton_design_links(organization_id,design_id,revision,order_id,customer_id,created_by)
 select organization_id,design_id,revision,${i.orderId ?? null},${i.customerId ?? null},${c.user} from carton_design_revisions
 where organization_id=${c.org} and design_id=${i.designId} and revision=${i.revision} returning id`,
  );
  return (await links(c, { id }))[0];
}
