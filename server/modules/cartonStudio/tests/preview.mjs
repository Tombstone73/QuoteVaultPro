import { fixture } from "./fixture.mjs";
import express from "express";
import { resolve } from "node:path";
export async function openFixture() {
  const { app, user, dispose, pool } = await fixture();
  await pool.query(`insert into materials(id,organization_id,name,sku,type,material_form,inventory_unit,cost_per_unit,width,height,thickness,thickness_unit,weight_value,weight_unit,weight_basis,weight_oz_per_basis)
      values('fold-stock','alpha','Illustrative 4 mm Coroplast','4mmCoro','sheet','sheet','sheet',5,48,96,4,'mm',5.15,'lb','sheet',82.4)`);
  const org = {
    id: "alpha",
    name: "Titan Graphics",
    slug: "titan-test",
    role: "admin",
    isDefault: true,
  };
  const order = {
    id: "order",
    organizationId: "alpha",
    orderNumber: "12345",
    displayNumber: "12345",
    status: "new",
    state: "open",
    customerId: "customer",
    customer: { id: "customer", companyName: "Example Sign Co." },
    lineItems: [
      {
        id: "line",
        description: "Oppboga signs",
        quantity: 9100,
        orderId: "order",
        width: 36,
        height: 8,
        unitPrice: 0,
        totalPrice: 0,
        status: "new",
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    total: 0,
    subtotal: 0,
  };
  app.get("/api/auth/session", (_, res) =>
    res.json({
      authenticated: true,
      user: {
        ...user,
        organizationId: org.id,
        orgRole: "admin",
        lastActiveOrgId: org.id,
      },
      mustChangePassword: false,
    }),
  );
  app.get("/api/system/environment", (_, res) =>
    res.json({
      success: true,
      data: {
        appRuntime: "local",
        apiRuntime: "local",
        databaseRuntime: "local",
        databaseLabel: "Local",
        buildFingerprint: {},
      },
    }),
  );
  app.get("/api/me/orgs", (_, res) =>
    res.json({ success: true, data: { orgs: [org], lastActiveOrgId: org.id } }),
  );
  app.get("/api/orders/order", (_, res) =>
    res.json({ success: true, data: order, ...order }),
  );
  app.get("/api/orders/order/line-items", (_, res) =>
    res.json({ success: true, data: order.lineItems }),
  );
  app.get("/api/customers/customer", (_, res) =>
    res.json({ success: true, data: order.customer }),
  );
  app.use("/api/mini-apps/carton-studio", (_, res) => res.sendStatus(404));
  app.use("/api", (_, res) =>
    res.json({ success: true, data: [], items: [], count: 0 }),
  );
  app.use(express.static("dist/public"));
  app.use((_, res) => res.sendFile(resolve("dist/public/index.html")));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((done, reject) => {
    server.once("listening", done);
    server.once("error", reject);
  });
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    close: async () => {
      server.close();
      await dispose();
    },
  };
}
