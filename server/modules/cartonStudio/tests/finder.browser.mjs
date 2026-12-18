import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers";

export async function checkFinder({
  page,
  dir,
  shot,
  click,
  button,
  input,
  calls,
  origin,
}) {
  await page.setViewportSize({ width: 1680, height: 1110 });
  await page.goto(origin + "/carton-studio");
  await button("Find a Box").waitFor();
  assert.ok(!calls.some((u) => /\/(Finder|finder.worker)-/.test(u)));
  const start = calls.length;
  const writes = [];
  const observe = (r) => {
    if (r.url().includes("/carton-studio/") && r.method() !== "GET")
      writes.push(r.method());
  };
  page.on("request", observe);
  await click("Find a Box");
  const fill = async (k, v) => input(k).fill(String(v));
  await fill("Length (in)", 36);
  await fill("Width (in)", 8);
  await fill("Total pieces", 9100);
  await fill("Pieces per carton", 100);
  await fill("Thickness (in)", 0.25);
  await fill("Stack height (in)", 8.25);
  await fill("Sample pieces", 100);
  await click("mm");
  assert.equal(await input("Length (mm)").inputValue(), "914.4");
  await click("in");
  assert.ok(!calls.some((u) => u.includes("/product-material?")));
  await shot("finder-input");
  assert.ok(!calls.some((u) => u.includes("finder.worker-")));
  await page.route("**/finder.worker-*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue().catch(() => {});
  });
  await click("Find boxes");
  await click("Cancel search");
  await button("Find boxes").waitFor();
  await page.unroute("**/finder.worker-*.js");
  const search = async () => {
    await click("Find boxes");
    await page.getByText("Box recommendations", { exact: true }).waitFor();
  };
  await search();
  const card = page.locator(".bf-card").first();
  assert.match(await card.innerText(), /36.25 × 8.25 × 8.5/);
  assert.deepEqual(await card.locator(".bf-counts b").allTextContents(), [
    "100",
    "91",
    "46",
    "$230.00",
  ]);
  assert.ok(calls.some((u) => u.includes("finder.worker-")));
  assert.ok(
    !calls
      .slice(start)
      .some((u) => /carton-studio\/(orders|targets|links)/.test(u)),
  );
  assert.deepEqual(writes, []);
  await card.locator(".cs-ship summary").click();
  assert.match(await card.locator(".cs-ship").innerText(), /Billable unknown/);
  await shot("finder-oppboga");
  await button("Open in designer").first().click();
  await button("Compare").waitFor();
  await input("Export format").selectOption("json");
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    click("Export design"),
  ]);
  await dl.saveAs(dir + "/finder.json");
  const { design: d, metrics: m } = JSON.parse(
    await readFile(dir + "/finder.json", "utf8"),
  );
  assert.deepEqual(
    [
      d.length,
      d.width,
      d.height,
      d.quantity,
      d.pieces,
      d.style,
      m.sheets,
      m.cartons,
      m.total,
    ],
    [36.25, 8.25, 8.5, 9100, 100, "0201", 46, 91, 230],
  );
  assert.ok(d.optimization);
  const panel = page.locator(".cs-ship-manual");
  await panel.locator("summary").click();
  await fill("Product lb/pc", 0.4);
  await fill("Supplies lb/box", 0.25);
  await fill("Board lb/sheet", 4);
  assert.match(await panel.innerText(), /Billable 4/);
  await shot("manual-shipping");
  await fill("Outside L", 37);
  await fill("Outside W", 9);
  await fill("Outside H", 10);
  await fill("Packed lb", 42);
  await panel.locator(".green").waitFor();
  await fill("Packed lb", 51);
  await panel.locator(".red").waitFor();
  await panel.locator("summary").click();
  await input("Design name").fill("Calculated Oppboga");
  await click("Save");
  await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
  assert.match(await panel.innerText(), /Scale 51 lb/);
  await shot("finder-designer");
  await click("Find a Box");
  await card.waitFor();
  await fill("Length (in)", 24);
  await fill("Width (in)", 36);
  await fill("Thickness (in)", 0.1875);
  await fill("Total pieces", 100);
  for (const k of ["Stack height (in)", "Sample pieces", "Pieces per carton"])
    await fill(k, "");
  await search();
  await page.getByText("FEFCO 0300", { exact: true }).first().waitFor();
  await page.getByText(/Excluded designs/).click();
  await shot("finder-trays");
  await page.getByText("Costs & packed weight", { exact: true }).click();
  await fill("Weight / piece (lb)", 0.25);
  await fill("Profile sheet (lb)", 4);
  await fill("Assembly ($/hr)", 24);
  await fill("Machine ($/hr)", 80);
  await fill("Supplies ($)", 0.75);
  await fill("Supplies (lb)", 0.1);
  await search();
  await page.getByText("Lowest estimated cost", { exact: true }).waitFor();
  await card.locator(".bf-action summary").click();
  assert.doesNotMatch(await card.innerText(), /Unknown/);
  await shot("finder-cost");
  await fill("Sheet X (in)", 80);
  assert.equal(await input("Price / sheet ($)").inputValue(), "");
  await fill("Sheet X (in)", 96);
  await fill("Price / sheet ($)", 5);
  await fill("Length (in)", 100);
  await fill("Width (in)", 50);
  await click("Find boxes");
  await page.getByText("No feasible pack found").waitFor();
  await shot("finder-impossible");
  await click("Import order line");
  await fill("Order number or customer", 12345);
  await click("Search orders");
  await click("#12345 · Example Sign Co.");
  await click(/Oppboga signs/);
  assert.equal(await input("Length (in)").inputValue(), "36");
  assert.equal(await input("Total pieces").inputValue(), "9100");
  await page.getByText(/Inventory · 4 mm/).waitFor();
  assert.ok(
    Math.abs(Number(await input("Thickness (in)").inputValue()) - 4 / 25.4) <
      1e-9,
  );
  assert.equal(await input("Weight / piece (lb)").inputValue(), "0.5");
  await fill("Weight / piece (lb)", 0.4);
  await fill("Length (in)", 35);
  assert.equal(await input("Weight / piece (lb)").inputValue(), "0.4");
  await fill("Length (in)", 36);
  await fill("Weight / piece (lb)", "");
  await page.getByText("Clearance & packing limits", { exact: true }).click();
  await fill("Packed limit (lb)", 40);
  await fill("Pieces per carton", 50);
  await search();
  await card.locator(".cs-ship summary").click();
  await shot("product-inventory");
  assert.equal(calls.filter((u) => u.includes("/product-material?")).length, 1);
  assert.equal(calls.filter((u) => u.includes("/compare-ups")).length, 0);
  await page.reload();
  await click("Find a Box");
  await input("Product SKU").fill("kemi");
  await click("Use inventory");
  await page.getByText(/Inventory · 4 mm/).waitFor();
  await click("Clear product");
  await fill("Length (in)", 8.5);
  await fill("Width (in)", 5.5);
  await fill("Total pieces", 120);
  await fill("Thickness (in)", 0.125);

  await page.getByText("Clearance & packing limits", { exact: true }).click();
  await page.getByRole("combobox", { name: /Max stacks/ }).selectOption("2");
  await search();
  assert.equal(
    await page.locator(".bf-list").first().locator("article").count(),
    2,
  );
  await shot("finder-booklets");
  if (await page.getByText(/More options/).count())
    await page.getByText(/More options/).click();
  await page.getByText("FEFCO 0427", { exact: true }).first().waitFor();
  await page.getByText(/Styles & assembly/).click();
  await click("Clear styles");
  for (const code of ["0426", "0427"])
    await page.getByRole("checkbox", { name: new RegExp(code) }).check();
  await search();
  if (await page.getByText(/More options/).count())
    await page.getByText(/More options/).click();
  await page.getByText("FEFCO 0427", { exact: true }).first().waitFor();
  await shot("finder-mailers");
  assert.equal(writes.length, 1);
  page.off("request", observe);
  await page.setViewportSize({ width: 1040, height: 760 });
  await shot("finder-narrow");
  assert.ok(
    await page
      .locator(".bf-root")
      .evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
  );
  await checkPacking({ page, dir, shot, click, input, button, origin });
}

export async function checkPacking({
  page,
  dir,
  shot,
  click,
  input,
  button,
  origin,
}) {
  await page.setViewportSize({ width: 1600, height: 1080 });
  await page.goto(origin + "/carton-studio");
  await click("Find a Box");
  const fill = async (key, v) => input(key).fill(String(v));
  const mode = page.getByRole("combobox", { name: /Packing configuration/ });
  const allow = page.getByRole("checkbox", { name: /Customer permits/ });
  const compare = input("Compare with ship flat");
  const comparison = page.locator(".bf-compare");
  const perform = async () => {
    await click("Find boxes");
    await page.getByText("Box recommendations", { exact: true }).waitFor();
  };
  assert.equal(await mode.inputValue(), "flat");
  assert.equal(await allow.count(), 0);
  await fill("Length (in)", 60);
  await fill("Width (in)", 42);
  await fill("Total pieces", 60);
  await fill("Product SKU", "4mmCoro");
  await click("Use inventory");
  await page.getByText(/Inventory · 4 mm/).waitFor();
  const weight = input("Weight / piece (lb)");
  assert.equal(Number(await weight.inputValue()), 2.81640625);
  await mode.selectOption("length");
  assert.equal(await compare.count(), 0);
  await click("Find boxes");
  await page.getByText(/Confirm customer permission/).waitFor();
  assert.equal(await page.locator(".bf-card").count(), 0);
  await allow.check();
  await compare.check();
  await click("mm");
  await page.getByText(/Theoretical · 8 mm/).waitFor();
  await page.getByText(/Packed · 762 × 1066.8 mm/).waitFor();
  assert.ok(Math.abs(Number(await weight.inputValue()) - 2.81640625) < 1e-9);
  await click("in");
  await page.getByText("Clearance & packing limits", { exact: true }).click();
  await fill("Packed limit (lb)", 48);
  await page.getByText("Costs & packed weight", { exact: true }).click();
  await fill("Profile sheet (lb)", 4);
  await fill("Supplies (lb)", 0.25);
  await perform();
  const table = await comparison.innerText();
  for (const text of [
    "60 × 42 in",
    "30 × 42 in",
    "Second side > 30",
    "4 handling",
    "5 large",
    "240 lb",
    "450 lb",
  ])
    assert.ok(table.includes(text), text + " absent in " + table);
  await click("Flat plans");
  await page
    .locator(".bf-card")
    .first()
    .locator("summary")
    .getByText("Large Package", { exact: true })
    .waitFor();
  await click("Folded plans");
  await page
    .locator(".bf-card")
    .first()
    .locator("summary")
    .getByText("Additional Handling", { exact: true })
    .waitFor();
  await mode.scrollIntoViewIfNeeded();
  await shot("packing-comparison");
  await fill("Pieces per carton", 28);
  await click("Find boxes");
  await page.getByText("No feasible pack found", { exact: true }).waitFor();
  await page.getByText(/78.86 lb of product alone/).waitFor();
  await shot("packing-rejected");
  await fill("Pieces per carton", 10);
  await fill("Stack height (in)", 3.4);
  await fill("Sample pieces", 10);
  await fill("Bulge / stack (in)", 0.125);
  await perform();
  assert.equal(Number(await weight.inputValue()), 2.81640625);
  await button("Open in designer").first().click();
  const note = page.locator(".cs-pack-note");
  assert.match(
    await note.innerText(),
    /Fold length in half.*60 × 42 in.*30 × 42 in.*3.4 in/,
  );
  await input("Design name").fill("Illustrative folded Coroplast");
  await button("Compare").waitFor();
  await click("Save");
  await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
  await input("Export format").selectOption("json");
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    click("Export design"),
  ]);
  await file.saveAs(dir + "/packing.json");
  const { design } = JSON.parse(await readFile(dir + "/packing.json", "utf8"));
  assert.equal(design.height, 3.775);
  assert.equal(design.packing.pieceWeight, 2.81640625);
  assert.equal(design.packing.configuration.confirmed, true);
  assert.equal(design.packing.configuration.mode, "length");
  await shot("packing-designer");
  await click("Find a Box");
  await mode.selectOption("width");
  assert.equal(await allow.isChecked(), false);
  assert.equal(await input("Stack height (in)").inputValue(), "");
  await page.getByText(/Packed · 60 × 21 in/).waitFor();
  await mode.selectOption("custom");
  await fill("Packed length (in)", 31);
  await fill("Packed width (in)", 42);
  await fill("Packed thickness (in)", 0.38);
  await allow.check();
  await perform();
  await fill("Length (in)", 59);
  assert.equal(await allow.isChecked(), false);
  assert.equal(await page.locator(".bf-card").count(), 0);
  await mode.selectOption("flat");
  assert.equal(await input("Packed length (in)").count(), 0);
}
