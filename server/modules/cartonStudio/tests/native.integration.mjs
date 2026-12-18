import { verify } from "../../../../shared/cartonStudio/tests/tray0300/verify.mjs";
import { checkBlank } from "../../../../shared/cartonStudio/tests/centerJoint/verify.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { fixture } from "./fixture.mjs";
import {
  newDesign,
  defaults,
  folderCodes,
} from "../../../../shared/cartonStudio/shared.ts";
import { readFile } from "node:fs/promises";
import { manufacture } from "../../../../shared/cartonStudio/nesting.ts";

test("native Carton Studio migration, HTTP and staff registry", async (t) => {
  const { app, pool, db, registry, dispose } = await fixture();
  t.after(dispose);
  const base = "/api/mini-apps/carton-studio/";
  const call = async (
    path,
    method = "get",
    body,
    expected = 200,
    role = "admin",
    org = "alpha",
  ) => {
    const client = request(app);
    const res = await client[method](base + path)
      .set("x-fixture-role", role)
      .set("x-fixture-org", org)
      .send(body);
    assert.equal(
      res.status,
      expected,
      method + " " + path + " returned " + res.status + " " + res.body.error,
    );
    return res.body.data;
  };
  const actor = {
    organizationId: "alpha",
    userId: "operator",
    organizationRole: "admin",
    permissions: ["assistant.internal_staff"],
  };
  await call("access", "get", undefined, 401, "anonymous");
  await call("materials", "get", undefined, 403, "portal");
  const { packagesFor } = await import("../rates.ts");
  const entry = { outside: [8.1, 24, 2], full: 35.2, last: 7.1, cartons: 3 };
  const rated = packagesFor(entry);
  assert.deepEqual(
    rated.map((p) => p.weightLbs),
    [36, 36, 8],
  );
  assert.deepEqual(
    [rated[0].lengthIn, rated[0].widthIn, rated[0].heightIn],
    [24, 9, 2],
  );
  assert.throws(() => packagesFor({ ...entry, full: 150.1 }));
  await call(
    "compare-ups",
    "post",
    { shipmentId: "none", options: [entry] },
    404,
    "member",
  );
  const boards = await call("materials");
  assert.equal(boards.length, 4);
  const design = {
    ...newDesign("0201", boards[0], defaults),
    name: "Oppboga",
    approved: true,
    tested: true,
  };
  const ops = await registry.modelCatalog(actor);
  assert.ok(ops.filter((o) => o.id.startsWith("cartonStudio.")).length >= 25);
  const { createCleanCapabilityGateway } =
    await import("../../../services/assistant/cleanCapabilityGateway.ts");
  const gateway = createCleanCapabilityGateway({
    vision: false,
    staffOperations: registry,
  });
  const dispatch = await gateway.execute({
    toolName: "application.dispatch",
    arguments: { operation: "cartonStudio.search", arguments: {} },
    context: { scope: actor, actor, permissions: actor.permissions },
  });
  assert.equal(dispatch.status, "succeeded");
  const calc = await registry.read("cartonStudio.calculate", actor, { design });
  assert.equal(calc.metrics.total, 230);
  assert.equal((await call("designs")).total, 0);
  await call("designs", "post", { design }, 404, "member");
  await call("materials", "post", boards[0], 404, "employee");
  await call("designs", "post", { design, organizationId: "beta" }, 400);
  const preview = await registry.preview("cartonStudio.create", actor, {
    design,
  });
  assert.ok(preview.revision);
  assert.equal((await call("designs")).total, 0);
  const saved = await call("designs", "post", { design }, 200, "employee");
  const path = "designs/" + saved.id;
  await call(path, "get", undefined, 404, "admin", "beta");
  await call(path, "put", { revision: 1, design }, 404, "admin", "beta");
  await call("orders/outside", "get", undefined, 404);
  assert.equal((await call("designs?q=Oppboga&archived=false")).total, 1);
  assert.equal((await call("compatible?length=36&width=8&height=8")).total, 1);
  assert.equal((await call("compatible?length=37&width=8&height=8")).total, 0);
  const pin = { designId: saved.id, revision: 1, orderId: "order" };
  await call("links", "post", { ...pin, orderId: "outside" }, 404);
  await call("links", "post", pin, 404, "member");
  await call(
    "links",
    "post",
    { designId: saved.id, revision: 1, customerId: "other" },
    404,
  );
  const link = await call("links", "post", pin);
  assert.equal((await call("orders/order")).links[0].id, link.id);
  assert.equal((await call("designs?customer=Sign&job=12345")).total, 1);
  const proposal = await registry.preview("cartonStudio.saveRevision", actor, {
    id: saved.id,
    revision: 1,
    design: { ...design, height: 9 },
  });
  assert.ok(proposal.revision);
  const results = await Promise.all(
    [9, 10].map((height) =>
      request(app)
        .put(base + path)
        .send({ revision: 1, design: { ...design, height } }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const next = await call(path);
  assert.equal(next.design.approved, false);
  assert.equal(next.design.tested, false);
  assert.equal((await call(path + "/history/1")).design.approved, true);
  assert.equal((await call("orders/order")).links[0].revision, 1);
  const file = await call("export", "post", {
    id: saved.id,
    revision: 1,
    mode: "sheet",
    format: "dxf",
  });
  assert.equal(
    file.content,
    await readFile("shared/cartonStudio/tests/fixtures/B-sheet.dxf", "utf8"),
  );
  await call("links/" + link.id, "delete", undefined, 404, "member");
  await call("links/" + link.id, "delete", undefined, 404, "admin", "beta");
  await call("links/" + link.id, "delete");
  assert.equal((await call("orders/order")).links.length, 0);
  assert.equal((await pool.query("select * from order_audit_log")).rowCount, 2);
  assert.equal(
    (await pool.query("select * from orders where status<>'new'")).rowCount,
    0,
  );
  const restored = await call(path + "/restore", "post", {
    revision: 2,
    source: 1,
  });
  assert.equal(restored.revision, 3);
  assert.equal(restored.design.approved, false);
  assert.deepEqual(restored.snapshot.sheet, saved.snapshot.sheet);
  await assert.rejects(
    pool.query("delete from carton_design_revisions"),
    /immutable/,
  );
  await call(path + "/favorite", "patch", { favorite: true });
  assert.equal((await call("designs?favorite=true")).total, 1);
  await call(path, "patch", { revision: 3, archived: true });
  assert.equal((await call("designs?archived=true")).total, 1);
  await call(path, "patch", { revision: 3, archived: false });
  await call("product-material?id=outside", "get", undefined, 404);
  await call("product-material?sku=KEMI", "get", undefined, 403, "portal");
  const spec = await call("product-material?sku=kemi");
  assert.equal(spec.thicknessIn, 4 / 25.4);
  assert.equal(spec.lb, 8);
  assert.equal(spec.basis, "sheet");
  assert.ok(!("cost" in spec));
  assert.deepEqual(spec, await call("product-material?id=stock"));
  const incomplete = await call("product-material?id=unknown");
  assert.equal(incomplete.lb, null);
  assert.equal(incomplete.thicknessIn, null);
  await call("product-material", "get", undefined, 400);
  await call("product-material?sku=%25", "get", undefined, 404);
  await call("compare-ups", "post", { shipmentId: "order", options: [] }, 400);
  const inventory = await call("inventory");
  assert.equal(inventory.length, 2);
  assert.equal(inventory.find((i) => i.id === "unknown").cost, null);
  const profile = {
    ...boards[0],
    inventoryId: "stock",
    assembly: { "0427": 42 },
  };
  await call("materials", "post", { ...profile, inventoryId: "outside" }, 409);
  const board = await call("materials", "post", profile);
  assert.equal(
    (await call("materials")).find((m) => m.id === board.id).assembly["0427"],
    42,
  );
  assert.equal(board.cost, 5);
  const stockDesign = newDesign("0201", board, defaults);
  const second = await call("designs", "post", { design: stockDesign });
  await pool.query(
    "update materials set vendor_cost_per_unit=150 where id='stock'",
  );
  assert.equal(
    (await call("materials")).find((m) => m.id === board.id).cost,
    6,
  );
  assert.equal((await call("designs/" + second.id)).design.material.cost, 5);
  await call("designs", "post", { design: stockDesign }, 409);
  await call(
    "designs/" + second.id,
    "put",
    { revision: 1, design: { ...stockDesign, quantity: 1000 } },
    409,
  );
  const copy = await call("designs/" + second.id + "/duplicate", "post", {
    revision: 1,
    name: "New estimate",
  });
  assert.equal(copy.design.cost, 6);
  assert.equal(copy.snapshot.metrics.total, 276);
  assert.equal(second.snapshot.metrics.total, 230);
  await call(
    "designs",
    "post",
    { design: { ...copy.design, sheetWidth: 110 } },
    422,
  );
  assert.equal(
    Number(
      (
        await pool.query(
          "select stock_quantity from materials where id='stock'",
        )
      ).rows[0].stock_quantity,
    ),
    150,
  );
  const imported = await call("import", "post", manufacture(design));
  assert.equal(imported.design.approved, false);
  await call("import", "post", { ...saved.snapshot, sheet: null }, 422);
  await call("access", "put", { enabled: false }, 404, "employee");
  await call("access", "put", { enabled: false });
  assert.equal((await call("access")).enabled, false);
  await call("materials", "get", undefined, 404);
  await call("designs", "post", { design }, 404);
  assert.equal(
    (await call("access", "get", undefined, 200, "admin", "beta")).enabled,
    true,
  );
  assert.equal(
    (await registry.modelCatalog(actor)).some(
      (o) => o.id === "cartonStudio.search",
    ),
    false,
  );
  await db.transaction((tx) =>
    registry.execute("cartonStudio.setEnabled", actor, { enabled: true }, tx),
  );
  assert.equal((await call(path)).revision, 3);
  const activeBoard = await call("materials", "post", {
    ...board,
    jointProfiles: {
      "CJ-D": {
        ...newDesign("CJ-D", board, defaults).centerJoint,
        endReturn: 1.75,
      },
      "CJ-N": {
        ...newDesign("CJ-N", board, defaults).centerJoint,
        endReturn: 1.5,
      },
    },
  });
  assert.equal(activeBoard.inventoryId, "stock");
  for (const style of ["CJ-D", "CJ-N"]) {
    const name = style === "CJ-D" ? "with" : "without";
    const draft = {
      ...newDesign(style, activeBoard, defaults),
      name: "Center Joint trial",
      approved: true,
      tested: true,
    };
    assert.equal(draft.centerJoint.endReturn, style === "CJ-D" ? 1.75 : 1.5);
    const design = {
      ...draft,
      centerJoint: { ...draft.centerJoint, endReturn: 2 },
    };
    const preview = await registry.read("cartonStudio.preview", actor, {
      design,
    });
    assert.equal(preview.category, "Center Joint");
    const proposal = await registry.preview("cartonStudio.create", actor, {
      design,
    });
    assert.ok(proposal.revision);
    await call("designs", "post", { design }, 404, "member");
    const item = await call("designs", "post", { design });
    const url = "designs/" + item.id;
    assert.equal((await call("designs?style=" + style)).total, 1);
    await call(url, "get", undefined, 404, "admin", "beta");
    const pinned = await call("links", "post", {
      designId: item.id,
      revision: 1,
      orderId: "order",
    });
    const next = await call(url, "put", { design: draft, revision: 1 });
    assert.equal(next.design.approved, false);
    assert.equal(next.design.tested, false);
    await call(url, "patch", { revision: 2, archived: true });
    const old = await call(url + "/history/1");
    assert.equal(old.snapshot.design.centerJoint.endReturn, 2);
    assert.ok(old.archived && old.design.approved);
    assert.equal(
      (await call("orders/order")).links.find((r) => r.id === pinned.id)
        .revision,
      1,
    );
    const { content } = await call("export", "post", {
      id: item.id,
      revision: 1,
      format: "dxf",
      mode: "blank",
    });
    checkBlank(name, "dxf", content);
    const copy = await call("import", "post", old.snapshot);
    assert.deepEqual(copy.snapshot.blank, old.snapshot.blank);
    assert.equal(copy.design.approved, false);
    await call(url, "patch", { revision: 2, archived: false });
    const restoredJoint = await call(url + "/restore", "post", {
      revision: 2,
      source: 1,
    });
    assert.deepEqual(restoredJoint.snapshot.blank, old.snapshot.blank);
    assert.equal(restoredJoint.revision, 3);
    assert.equal(restoredJoint.design.approved, false);
  }
  const trayBoard = await call("materials", "post", {
    ...activeBoard,
    tray0300: newDesign("0300", activeBoard, defaults).tray.profile,
  });
  const draft = {
    ...newDesign("0300", trayBoard, defaults),
    name: "0300 trial",
    preserveRemnant: true,
    quantity: 3,
  };
  const previewTray = await registry.read("cartonStudio.preview", actor, {
    design: draft,
  });
  assert.equal(previewTray.category, "Trays");
  assert.equal(previewTray.plan.sets, 3);
  assert.equal(previewTray.remnant.height, 23.625);
  assert.equal(previewTray.lidRemnant.height, 23.0625);
  assert.ok(
    (await registry.preview("cartonStudio.create", actor, { design: draft }))
      .revision,
  );
  await call("designs", "post", { design: draft }, 404, "member");
  const savedTray = await call("designs", "post", { design: draft });
  const trayUrl = "designs/" + savedTray.id;
  await call(trayUrl, "get", undefined, 404, "admin", "beta");
  assert.equal(savedTray.design.tested, false);
  assert.equal(savedTray.design.material.inventoryId, "stock");
  const trayLink = await call("links", "post", {
    designId: savedTray.id,
    revision: 1,
    orderId: "order",
  });
  const tested = await call(trayUrl, "put", {
    design: { ...draft, tested: true, quantity: 5 },
    revision: 1,
  });
  assert.equal(tested.design.tested, true);
  assert.equal(tested.snapshot.plan.sets, 6);
  assert.deepEqual(tested.snapshot.components, savedTray.snapshot.components);
  const edited = await call(trayUrl, "put", {
    design: { ...tested.design, tray: { ...draft.tray, lidHeight: 2 } },
    revision: 2,
  });
  assert.equal(edited.design.tested, false);
  const historical = await call(trayUrl + "/history/2");
  assert.equal(historical.design.tested, true);
  assert.deepEqual(
    historical.snapshot.components,
    savedTray.snapshot.components,
  );
  assert.deepEqual(
    edited.snapshot.components.base,
    historical.snapshot.components.base,
  );
  assert.notDeepEqual(
    edited.snapshot.components.lid,
    historical.snapshot.components.lid,
  );
  assert.equal(
    (await call("orders/order")).links.find((r) => r.id === trayLink.id)
      .revision,
    1,
  );
  for (const mode of ["base", "lid", "sheet", "lidSheet"]) {
    const { content } = await call("export", "post", {
      id: savedTray.id,
      revision: 2,
      format: "svg",
      mode,
    });
    if (mode === "base" || mode === "lid") verify(mode, "svg", content);
    else assert.equal(content.match(/<path/g).length, 12);
  }
  const importedTray = await call("import", "post", historical.snapshot);
  assert.equal(importedTray.design.tested, false);
  assert.deepEqual(
    importedTray.snapshot.components,
    historical.snapshot.components,
  );
  historical.snapshot.components.lid.cubics[0][3] += 0.02;
  await call("import", "post", historical.snapshot, 422);
  assert.equal(
    Number(
      (
        await pool.query(
          "select stock_quantity from materials where id='stock'",
        )
      ).rows[0].stock_quantity,
    ),
    150,
  );

  const importedLine = (await call("orders/order")).lines[0];
  assert.equal(importedLine.materialId, "stock");
  assert.equal(importedLine.materialName, "Kemi Milk White 48 × 96");
  await pool.query(
    "update order_line_items set material_id='outside' where id='line'",
  );
  const hiddenLine = (await call("orders/order")).lines[0];
  assert.equal(hiddenLine.materialName, null);
  assert.equal(hiddenLine.materialId, null);
  const opt = {
    ...newDesign("CJ-N", boards[0], defaults),
    quantity: 100,
    optimization: { strategy: "Balanced", deep: true },
  };
  const beforeCount = (await call("designs")).total;
  const quote = await registry.read("cartonStudio.calculate", actor, {
    design: opt,
  });
  assert.equal(quote.metrics.yield, 15);
  assert.equal(quote.production.sheets, 7);
  await registry.preview("cartonStudio.create", actor, { design: opt });
  assert.equal((await call("designs")).total, beforeCount);
  const layout = await call("designs", "post", { design: opt });
  const savedUrl = "designs/" + layout.id;
  assert.deepEqual(layout.snapshot, manufacture(opt));
  const revised = await call(savedUrl, "put", {
    design: { ...opt, quantity: 120 },
    revision: 1,
  });
  assert.equal(revised.snapshot.metrics.cartons, 120);
  const previous = await call(savedUrl + "/history/1");
  assert.deepEqual(previous.snapshot, layout.snapshot);
  const importedOptimized = await call("import", "post", previous.snapshot);
  assert.deepEqual(importedOptimized.snapshot.sheet, layout.snapshot.sheet);
  previous.snapshot.sheet.lines[0][2] += 0.1;
  await call("import", "post", previous.snapshot, 422);
  const packing = {
    length: 20,
    width: 6,
    thickness: 0.04,
    measured: 0.9,
    sample: 10,
    pieceWeight: 0.125,
    configuration: { mode: "length", confirmed: true, extraHeight: 0.125 },
    rows: 1,
    columns: 1,
    turned: false,
  };
  const folded = {
    ...newDesign("0201", boards[0], defaults),
    name: "Folded test",
    pieces: 10,
    quantity: 21,
    packing,
  };
  await call(
    "designs",
    "post",
    {
      design: {
        ...folded,
        packing: {
          ...packing,
          configuration: { mode: "length", confirmed: false },
        },
      },
    },
    400,
  );
  const createdFold = await call("designs", "post", { design: folded });
  const foldPath = "designs/" + createdFold.id;
  const changedPack = { ...packing, measured: 1.1 };
  await call(foldPath, "put", {
    revision: 1,
    design: { ...folded, packing: changedPack },
  });
  assert.deepEqual((await call(foldPath)).snapshot.design.packing, changedPack);
  const oldFold = (await call(foldPath + "/history/1")).snapshot;
  assert.deepEqual(oldFold.design.packing, packing);
  assert.deepEqual(
    (await call("import", "post", oldFold)).snapshot.design.packing,
    packing,
  );
  for (const style of folderCodes) {
    const d = newDesign(style, boards[0], defaults);
    const calc = await registry.read("cartonStudio.calculate", actor, {
      design: d,
    });
    assert.ok(calc.structure.netArea > 0);
    const first = await call("designs", "post", { design: d });
    assert.deepEqual(first.snapshot, manufacture(d));
    await call("designs/" + first.id, "put", {
      revision: 1,
      design: { ...d, length: d.length + 1 },
    });
    const old = await call("designs/" + first.id + "/history/1");
    assert.deepEqual(first.snapshot, old.snapshot);
    assert.deepEqual(
      (await call("import", "post", old.snapshot)).snapshot.blank,
      old.snapshot.blank,
    );
    assert.ok(
      (await call("designs?style=" + style)).items.some(
        (item) => item.id === first.id,
      ),
    );
  }
  assert.ok(
    (await call("designs?q=air-cell")).items.some(
      (item) => item.design.style === "0403",
    ),
  );
});
