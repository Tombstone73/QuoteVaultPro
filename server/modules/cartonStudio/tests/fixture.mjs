import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import express from "express";
import { requireSafeTestDatabaseUrl } from "../../../tests/helpers/safeTestDatabase.ts";

export async function fixture() {
  const connectionString = requireSafeTestDatabaseUrl({
    TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
  });
  if (new URL(connectionString).hostname !== "127.0.0.1")
    throw Error("Disposable loopback PostgreSQL required");
  process.env.DATABASE_URL = "postgresql://localhost:1/unreachable_test";
  process.env.SESSION_SECRET = randomUUID();
  const { registerCartonStudio } = await import("../routes.ts");
  const { staffOperationsFor } = await import("../../../operations/index.ts");
  const schema = "carton_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({
    connectionString,
    options: "-c search_path=" + schema,
  });
  await pool.query("create schema " + schema);
  const dispose = async () => {
    try {
      await pool.query("drop schema " + schema + " cascade");
    } finally {
      await pool.end();
    }
  };
  try {
    await pool.query(`create table organizations(id varchar primary key,name text);
 create table users(id varchar primary key,first_name text,last_name text,email text);
 create table materials(id varchar primary key,organization_id text,name text,sku text,type text,material_form text,inventory_unit text,vendor_cost_unit text,vendor_cost_per_unit numeric,inventory_units_per_purchase_unit numeric,cost_per_unit numeric,width numeric,height numeric,is_active boolean default true,preferred_vendor_name text,stock_quantity numeric);
 create table customers(id varchar primary key,organization_id text,company_name text);
 create table orders(id varchar primary key,organization_id text,order_number text,customer_id text,created_at timestamptz default now(),status text default 'new');
 create table order_line_items(id varchar primary key,order_id text,material_id text,description text,width numeric,height numeric,quantity integer,status text default 'new');
 create table audit_logs(organization_id text,user_id text,action_type text,entity_type text,entity_id text,description text,new_values jsonb);
 create table order_audit_log(order_id text,user_id text,action_type text,note text,metadata jsonb);
 insert into organizations values ('alpha','Titan Graphics'),('beta','Second shop');
 insert into users values ('operator','Studio','Operator','studio@example.invalid');
 insert into customers values('customer','alpha','Example Sign Co.'),('other','beta','Private customer');
 insert into orders (id,organization_id,order_number,customer_id) values ('order','alpha','12345','customer'),('outside','beta','99999','other');
 insert into order_line_items (id,order_id,description,width,height,quantity) values('line','order','Oppboga signs',36,8,9100);
 update order_line_items set material_id='stock' where id='line';
 insert into materials values('stock','alpha','Kemi Milk White 48 × 96','KEMI','sheet','sheet','sheet','case',125,25,5,48,96,true,'Vendor',150),
 ('outside','beta','Private','P','sheet','sheet','sheet','sheet',8,1,8,48,96,true,'Other',100),
 ('unknown','alpha','Incomplete pack','INC','sheet','sheet','sheet','pack',50,null,50,48,96,true,'Vendor',10);
 alter table materials add column thickness numeric,add column thickness_unit text,add column weight_value numeric,add column weight_unit text,add column weight_basis text,add column weight_oz_per_basis numeric;
 update materials set thickness=4,thickness_unit='mm',weight_value=8,weight_unit='lb',weight_basis='sheet',weight_oz_per_basis=128 where id='stock';
 update materials set thickness=80,thickness_unit='gauge',weight_value=1,weight_unit='oz',weight_basis='sqft',weight_oz_per_basis=18 where id='unknown';`);
    await pool.query(
      await readFile(
        new URL(
          "../../../db/migrations_v2/0305_carton_studio_release.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const app = express();
    app.use(express.json({ limit: 2800299 }));
    const user = {
      id: "operator",
      email: "studio@example.invalid",
      role: "admin",
      firstName: "Studio",
      lastName: "Operator",
      accountType: "STAFF",
    };
    const identity = (req, res, next) => {
      if (req.headers["x-fixture-role"] === "anonymous")
        return res.sendStatus(401);
      Object.assign(req, {
        organizationId: req.headers["x-fixture-org"] ?? "alpha",
        orgRole: req.headers["x-fixture-role"] ?? "admin",
        user:
          req.headers["x-fixture-role"] === "portal"
            ? { ...user, accountType: "PORTAL_CUSTOMER" }
            : user,
      });
      next();
    };
    const db = drizzle(pool);
    registerCartonStudio(
      app,
      {
        isAuthenticated: identity,
        tenantContext: (_req, _res, next) => next(),
      },
      db,
    );
    return { app, db, user, pool, registry: staffOperationsFor(app), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
