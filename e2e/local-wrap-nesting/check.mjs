import { chromium, expect } from "@playwright/test";
import { previewOrigin, startWrapPreview } from "./server.mjs";

const server = await startWrapPreview();
let browser;
try {
  browser = await chromium.launch({ ...(process.env.WRAP_TEST_CHROMIUM
    ? { executablePath: process.env.WRAP_TEST_CHROMIUM } : { channel: "chrome" }), headless: true, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  for (const kind of ["quotes", "orders"]) {
    const page = await browser.newPage({ viewport: { width: kind === "quotes" ? 1300 : 580, height: 900 }, serviceWorkers: "block" });
    await page.route("**/*", route => new URL(route.request().url()).origin === previewOrigin ? route.continue() : route.abort());
    await page.goto(previewOrigin + "/" + kind + "/21224", { waitUntil: "domcontentloaded", timeout: 90_000 });
    await page.getByRole("button", { name: "Recalculate wrap footage" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("checkbox", { name: /1\. Wrap 1/ })).toBeChecked();
    await expect(dialog.getByLabel("Usable print width (in)")).toHaveValue("50");
    await expect(dialog.getByLabel("Physical width (in)")).toHaveValue("54");
    await dialog.getByRole("button", { name: "Calculate nest" }).click();
    await expect(dialog.getByText("23 of 23")).toBeVisible();
    await expect(dialog.getByText(/147\.27 in/)).toBeVisible();
    await expect(dialog.getByRole("img", { name: /To-scale layout/ })).toHaveCount(2);
    await expect(dialog.getByRole("region", { name: /Scroll panel/ })).toHaveCount(0);
    await dialog.getByRole("checkbox", { name: /1\. Wrap 1/ }).uncheck();
    await dialog.getByRole("button", { name: "Calculate nest" }).click();
    await expect(dialog.getByText("21 of 21")).toBeVisible();
    await expect(dialog.getByRole("checkbox", { name: /1\. Wrap 1/ })).toBeVisible();
    await page.close();
    console.log("Verified " + kind + " line section, assumptions, two diagrams, selection and recalculation.");
  }
  const wrapPage = await browser.newPage({ viewport: { width: 580, height: 900 }, serviceWorkers: "block" });
  await wrapPage.route("**/*", route => new URL(route.request().url()).origin === previewOrigin ? route.continue() : route.abort());
  await wrapPage.goto(previewOrigin + "/orders/oversized");
  await wrapPage.getByRole("button", { name: "Recalculate wrap footage" }).click();
  const wrap = wrapPage.getByRole("dialog");
  await wrap.getByLabel("Lead allowance per panel (in)").fill("0");
  await wrap.getByLabel("Trail allowance per panel (in)").fill("0");
  await wrap.getByLabel("Billing increment (in)").fill("12");
  await wrap.getByLabel("Round billable footage").selectOption("run");
  const calculate = wrap.getByRole("button", { name: "Calculate nest" });
  await calculate.click();
  await expect(wrap.getByText("9 of 12")).toBeVisible();
  const skippedTiling = wrap.getByRole("list", { name: "Skipped copies" });
  await expect(skippedTiling.getByRole("listitem")).toHaveCount(3);
  await expect(skippedTiling).toContainText("3.1 · 73 × 59 in on 50 in usable media.");
  await expect(wrap.getByText("Incomplete nest", { exact: true })).toHaveCount(2);
  const before = await wrap.getByText("Occupied artwork length (partial)", { exact: true }).locator("..").locator("dd").innerText();
  expect(before).toBe("68.083 ft (817 in)");

  for (const line of [3, 6, 11]) {
    await wrap.getByRole("button", { name: "Tile to fit line " + line }).click();
    const editor = wrap.getByRole("group", { name: "Tile line " + line });
    await expect(calculate).toBeDisabled();
    await editor.getByLabel("Seam overlap (in)").fill(line === 11 ? "20" : "1");
    if (line === 11) await expect(editor.getByRole("row", { name: /3 \(last\)/ })).toBeVisible();
  }
  const firstTileWidth = wrap.getByRole("group", { name: "Tile line 3" }).getByLabel("Tile 1 finished width (in)");
  await firstTileWidth.fill("50");
  await expect(wrap.getByText(/Tile 1 exceeds the usable width including overlap/)).toBeVisible();
  await expect(calculate).toBeDisabled();
  await firstTileWidth.fill("40");
  await expect(wrap.getByRole("group", { name: "Tile line 3" }).getByRole("cell", { name: "41", exact: true })).toBeVisible();
  await calculate.click();
  await expect(wrap.getByText("12 of 12")).toBeVisible();
  await expect(wrap.getByText("Printed tiles placed").locator("..").locator("dd")).toHaveText("7");
  const after = await wrap.getByText("Occupied artwork length", { exact: true }).locator("..").locator("dd").innerText();
  const layout = wrap.getByRole("img", { name: /To-scale layout/ });
  const firstTile = layout.locator("g").filter({ has: wrapPage.locator("title", { hasText: /^3\.1 T1\/2$/ }) }).locator("rect");
  await expect(firstTile).toHaveAttribute("width", "41");
  const withinRoll = async () => layout.locator("rect").evaluateAll(rects => rects.every(rect =>
    Number(rect.getAttribute("x")) + Number(rect.getAttribute("width")) <= 50.000001));
  expect(await withinRoll()).toBe(true);

  const line3 = wrap.getByRole("group", { name: "Tile line 3" });
  await line3.getByLabel("Seam overlap (in)").fill("0");
  await firstTileWidth.fill("50");
  await expect(wrap.getByText("12 of 12")).toHaveCount(0);
  await calculate.click();
  await expect(wrap.getByText("12 of 12")).toBeVisible();
  await expect(firstTile).toHaveAttribute("width", "50");
  expect(await withinRoll()).toBe(true);
  const sharesRoll = await layout.evaluateAll(panels => panels.some(panel => {
    const byLabel = label => Array.from(panel.querySelectorAll("g")).find(piece => piece.querySelector("title")?.textContent === label)?.querySelector("rect");
    const tile = byLabel("3.1 T2/2");
    const intact = byLabel("12.1");
    if (!tile || !intact) return false;
    const bounds = rect => ["x", "y", "width", "height"].map(attr => Number(rect.getAttribute(attr)));
    const [x, y, w, h] = bounds(tile);
    const [ix, iy, iw, ih] = bounds(intact);
    return w === 23 && iw === 26 && Math.max(x - ix - iw, ix - x - w) >= 0.25 &&
      Math.max(y, iy) < Math.min(y + h, iy + ih);
  }));
  expect(sharesRoll).toBe(true);
  const edited = await wrap.getByText("Occupied artwork length", { exact: true }).locator("..").locator("dd").innerText();
  expect(edited).not.toBe(after);
  console.log("Verified the order tiling workflow. Occupied footage " + before + " partial, " + after + " tiled, " + edited +
    " after a butt seam edit. The 23 in tile shares roll width with the intact 26 in piece.");
  await wrapPage.close();


  const rotationPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await rotationPage.route("**/*", route => new URL(route.request().url()).origin === previewOrigin ? route.continue() : route.abort());
  await rotationPage.goto(previewOrigin + "/orders/rotation");
  await rotationPage.getByRole("button", { name: "Recalculate wrap footage" }).click();
  const rotationDialog = rotationPage.getByRole("dialog");
  const rotationLine = number => rotationDialog.getByRole("checkbox", { name: new RegExp("^" + number + "\\. Wrap ") });
  const rotationToggle = rotationDialog.getByLabel("Allow 90° rotation for lines using their default");
  const rotationChoice = number => rotationDialog.getByRole("combobox", { name: "Rotation for line " + number });
  const defaultRotation = number => rotationChoice(number).getByRole("option", { name: /^Use default/ });
  const rotationNest = rotationDialog.getByRole("button", { name: "Calculate nest" });
  const skippedRotation = rotationDialog.getByRole("list", { name: "Skipped copies" });

  await rotationLine(7).uncheck();
  await rotationLine(8).uncheck();
  await rotationLine(9).uncheck();
  await expect(rotationToggle).not.toBeChecked();
  await expect(defaultRotation(4)).toHaveText("Use default · rotation off");
  await expect(rotationChoice(9)).toBeDisabled();
  await rotationNest.click();
  await expect(rotationDialog.getByText("5 of 6")).toBeVisible();
  await expect(rotationDialog.getByText("23.292 ft (279.5 in)")).toBeVisible();
  await expect(skippedRotation).toContainText("4.1 · 55 × 16 in on 50 in usable media. Rotation is off for this line.");
  await expect(rotationDialog.getByRole("button", { name: "Tile to fit line 4" })).toBeVisible();

  await rotationChoice(4).selectOption({ label: "Allow 90° rotation" });
  await expect(rotationToggle).not.toBeChecked();
  await expect(rotationDialog.getByRole("button", { name: "Tile to fit line 4" })).toHaveCount(0);
  await rotationNest.click();
  await expect(rotationDialog.getByText("6 of 6")).toBeVisible();
  await expect(rotationDialog.getByText("27.875 ft (334.5 in)")).toBeVisible();
  await expect(skippedRotation).toHaveCount(0);
  await rotationDialog.getByText("Inspect pieces (6)", { exact: true }).press("Enter");
  await expect(rotationDialog.getByRole("button", { name: "Line 4, copy 1 · 16 × 55 in · rotated 90°" })).toBeVisible();

  await rotationToggle.check();
  await rotationLine(9).check();
  await rotationChoice(4).selectOption({ label: "Keep roll direction" });
  await expect(defaultRotation(4)).toHaveText("Use default · rotation allowed");
  await expect(rotationDialog.getByRole("button", { name: "Tile to fit line 4" })).toBeVisible();
  await rotationNest.click();
  await expect(rotationDialog.getByText("6 of 7")).toBeVisible();
  await expect(skippedRotation).toContainText("4.1 · 55 × 16 in on 50 in usable media. This line is set to Keep roll direction.");
  await rotationDialog.getByText("Inspect pieces (6)", { exact: true }).press("Enter");
  await expect(rotationDialog.getByRole("button", { name: "Line 9, copy 1 · 18 × 55 in · rotated 90°" })).toBeVisible();

  await rotationChoice(4).selectOption("default");
  await expect(rotationDialog.getByRole("button", { name: "Tile to fit line 4" })).toHaveCount(0);
  await rotationNest.click();
  await expect(rotationDialog.getByText("7 of 7")).toBeVisible();
  await expect(skippedRotation).toHaveCount(0);

  for (const line of [1, 2, 3, 4, 5, 6, 9]) await rotationLine(line).uncheck();
  await rotationLine(7).check();
  await rotationLine(8).check();
  await rotationNest.click();
  await expect(skippedRotation).toContainText("7.1 · 55 × 16 in on 50 in usable media. The saved line preference keeps the artwork orientation by default.");
  await expect(defaultRotation(7)).toHaveText("Use default · rotation off");
  await expect(skippedRotation).toContainText("8.1 · 55 × 55 in on 50 in usable media. Neither orientation fits");
  await expect(rotationDialog.getByRole("button", { name: "Tile to fit line 8" })).toBeVisible();
  await rotationChoice(7).selectOption("allow");
  await rotationNest.click();
  await expect(rotationDialog.getByText("1 of 2")).toBeVisible();
  await expect(skippedRotation.getByRole("listitem")).toHaveCount(1);
  await expect(skippedRotation).toContainText("8.1");

  await rotationDialog.press("Escape");
  await rotationPage.getByRole("button", { name: "Recalculate wrap footage" }).click();
  await expect(rotationChoice(7)).toHaveValue("default");
  await expect(rotationToggle).not.toBeChecked();
  console.log("Six-copy fixture: rotation off 5/6, 279.5 in; per-line Allow 6/6, 334.5 in, no tiles. Keep fixed line 4 while line 9 turned; Use default restored 7/7. Saved preferences returned after reopening.");
  await rotationPage.close();

  const bulkPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await bulkPage.route("**/*", route => new URL(route.request().url()).origin === previewOrigin ? route.continue() : route.abort());
  await bulkPage.goto(previewOrigin + "/orders/oversized");
  await bulkPage.getByRole("button", { name: "Recalculate wrap footage" }).click();
  const bulk = bulkPage.getByRole("dialog");
  const shared = bulk.getByRole("group", { name: "Shared tiling" });
  const sharedOverlap = shared.getByLabel("Seam overlap (in)");
  const tileAll = shared.getByRole("button", { name: "Tile all oversized" });
  const nest = bulk.getByRole("button", { name: "Calculate nest" });
  const editor = number => bulk.getByRole("group", { name: "Tile line " + number });
  const overlap = number => editor(number).getByLabel("Seam overlap (in)");
  const seam = number => editor(number).getByLabel("Tile 1 finished width (in)");
  const readTotal = label => bulk.getByText(label, { exact: true }).locator("..").locator("dd");

  await bulk.getByLabel("Between pieces (in)").fill("0");
  await bulk.getByLabel("Lead allowance per panel (in)").fill("1");
  await bulk.getByLabel("Trail allowance per panel (in)").fill("2");
  await bulk.getByLabel("Billing increment (in)").fill("12");
  await bulk.getByLabel("Round billable footage").selectOption("run");
  await expect(bulk.getByLabel("Allow 90° rotation for lines using their default")).not.toBeChecked();
  await expect(tileAll).toBeDisabled();
  await expect(shared.getByText("3 selected oversized lines")).toBeVisible();
  await sharedOverlap.fill("1");
  await tileAll.click();
  for (const line of [3, 6, 11]) {
    await expect(overlap(line)).toHaveValue("1");
    await expect(editor(line).getByText("Uses shared overlap")).toBeVisible();
  }
  await nest.click();
  await expect(bulk.getByText("12 of 12")).toBeVisible();
  await expect(readTotal("Printed tiles placed")).toHaveText("6");
  await expect(readTotal("Occupied artwork length")).toHaveText("100.417 ft (1,205 in)");
  await expect(readTotal("Production footage")).toHaveText("100.667 ft");
  await expect(readTotal("Billable footage")).toHaveText("101 ft");
  await expect(bulk.getByText(/Panel 1 · 1,205 in occupied.*15 printed pieces/)).toBeVisible();

  const diagram = bulk.getByRole("img", { name: /To-scale layout/ });
  const roll = bulk.getByRole("region", { name: "Scroll panel 1 layout" });
  await expect(diagram).toHaveCount(1);
  async function readRoll() {
    return diagram.evaluate(panel => {
      const horizontal = panel.getAttribute("aria-label").endsWith("left to right");
      const availableWidth = panel.parentElement.clientWidth;
      const { width, height } = panel.getBoundingClientRect();
      return {
        horizontal, availableWidth, width, height,
        pieces: [...panel.querySelectorAll("g")].map(group => {
          const [x,y,w,h] = ["x", "y", "width", "height"].map(attr => Number(group.querySelector("rect").getAttribute(attr)));
          return { label: group.querySelector("title").textContent, bounds: horizontal ? [50-y-h,x,h,w] : [x,y,w,h] };
        }),
      };
    });
  }
  const desktop = await readRoll();
  const inspectList = bulk.getByText("Inspect pieces (15)", { exact: true });
  for (const viewportWidth of [1440, 320]) {
    const horizontal = viewportWidth === 1440;
    await bulkPage.setViewportSize({ width: viewportWidth, height: 900 });
    await expect(diagram).toHaveAccessibleName(new RegExp(horizontal ? "left to right" : "downward"));
    await expect(bulk.getByText(horizontal ? "Roll direction → (left to right)" : "Roll direction ↓ (downward)")).toBeVisible();
    await roll.scrollIntoViewIfNeeded();
    const drawing = await readRoll();
    expect(drawing.width).toBeGreaterThan(245);
    expect(drawing.width).toBeCloseTo(drawing.availableWidth, 0);
    const scaledHeight = drawing.width * (horizontal ? 50 / 1208 : 1208 / 50);
    expect(Math.abs(drawing.height - scaledHeight)).toBeLessThan(0.1);
    expect(drawing.pieces).toEqual(desktop.pieces);
    await expect(readTotal("Occupied artwork length")).toHaveText("100.417 ft (1,205 in)");
    await expect(readTotal("Production footage")).toHaveText("100.667 ft");
    await expect(readTotal("Billable footage")).toHaveText("101 ft");
    await expect(diagram.locator("text").filter({ hasText: /^3\.1 T1\/2$/ })).toHaveCount(1);
    await expect(diagram.locator("text").filter({ hasText: /^3\.1 T2\/2$/ })).toHaveCount(1);
    await inspectList.press("Enter");
    const pieceButtons = bulk.getByRole("button", { name: /^Line \d+, copy/ });
    for (const button of [pieceButtons.first(), pieceButtons.last()]) {
      await button.press("Enter");
      await expect(button).toHaveAttribute("aria-pressed", "true");
      expect(await roll.evaluate((region, isHorizontal) => {
        const piece = region.querySelector('rect[stroke-width="2"]')?.getBoundingClientRect();
        const pane = region.getBoundingClientRect();
        if (!piece || pane.left < 0 || pane.right > window.innerWidth) return false;
        return isHorizontal ? piece.left < pane.right && piece.right > pane.left
          : piece.top < pane.bottom && piece.bottom > pane.top;
      }, horizontal)).toBe(true);
    }
    if (horizontal) await bulk.getByRole("button", { name: "Show whole roll" }).click();
    await inspectList.press("Enter");
    console.log("One 50 × 1,208 in panel at " + viewportWidth + " px viewport: " +
      drawing.width.toFixed(1) + "/" + drawing.availableWidth + " CSS px, " + (horizontal ? "horizontal" : "vertical") +
      ", 1,205 in occupied, " + drawing.pieces.length + " pieces. Inspected first and last pieces with the keyboard.");
  }
  await bulk.getByText("Inspect pieces (15)", { exact: true }).press("Enter");
  const inspection = bulk.getByRole("button", { name: /Line 3, copy 1, tile 2 of 2/ });
  await inspection.press("Enter");
  await expect(inspection).toHaveAttribute("aria-pressed", "true");
  expect(await roll.evaluate(region => {
    const tile = [...region.querySelectorAll("g")].find(group => group.querySelector("title")?.textContent === "3.1 T2/2");
    const piece = tile.querySelector("rect").getBoundingClientRect();
    const pane = region.getBoundingClientRect();
    return piece.top < pane.bottom && piece.bottom > pane.top;
  })).toBe(true);

  await bulk.getByLabel("Maximum panel length (in)").fill("70");
  await expect(shared.getByText("2 selected oversized lines")).toBeVisible();
  await expect(bulk.getByText("Exceeds the maximum panel length after allowances in every allowed orientation.").first()).toBeVisible();
  await expect(editor(11)).toHaveCount(0);
  await bulk.getByLabel("Maximum panel length (in)").fill("");
  await editor(11).getByRole("button", { name: "Remove tiling" }).click();
  await bulk.getByRole("checkbox", { name: /^11\. Wrap 11/ }).uncheck();
  await expect(shared.getByText("2 selected oversized lines")).toBeVisible();
  await sharedOverlap.fill("0");
  await tileAll.click();
  await expect(overlap(6)).toHaveValue("0");
  await expect(editor(11)).toHaveCount(0);
  await bulk.getByRole("checkbox", { name: /^11\. Wrap 11/ }).check();
  await expect(bulk.getByRole("button", { name: "Tile to fit line 11" })).toBeVisible();
  await tileAll.click();
  await expect(overlap(11)).toHaveValue("0");

  await editor(3).getByRole("button", { name: "Keep this overlap" }).click();
  await expect(editor(3).getByRole("button", { name: "Use shared overlap" })).toBeVisible();
  await seam(3).fill("50");
  await bulk.getByRole("combobox", { name: "Rotation for line 3" }).selectOption("allow");
  await expect(seam(3)).toHaveValue("50");
  await sharedOverlap.fill("2");
  await expect(bulk.getByText("12 of 12")).toHaveCount(0);
  await expect(overlap(3)).toHaveValue("0");
  await expect(seam(3)).toHaveValue("50");
  await expect(overlap(6)).toHaveValue("2");
  await expect(overlap(11)).toHaveValue("2");
  await seam(6).fill("48");
  await sharedOverlap.fill("3");
  await tileAll.click();
  await expect(overlap(3)).toHaveValue("0");
  await expect(seam(3)).toHaveValue("50");
  await expect(seam(6)).toHaveValue("48");
  await expect(editor(6).getByRole("alert")).toContainText("51 in printed; 50 in usable");
  await expect(nest).toBeDisabled();
  await editor(6).getByRole("button", { name: "Reset suggested widths" }).click();
  await editor(3).getByRole("button", { name: "Use shared overlap" }).click();
  await expect(overlap(3)).toHaveValue("3");
  await expect(seam(3)).toHaveValue("50");
  await expect(editor(3).getByRole("alert")).toContainText("53 in printed; 50 in usable");
  await editor(3).getByRole("button", { name: "Reset suggested widths" }).click();
  await nest.click();
  await expect(bulk.getByText("12 of 12")).toBeVisible();
  await bulkPage.close();

  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.route("**/*", route => new URL(route.request().url()).origin === previewOrigin ? route.continue() : route.abort());
  await page.goto(previewOrigin + "/");
  await page.getByRole("button", { name: "Add instruction" }).click();
  await page.getByLabel("Title").fill("PSV stock");
  await page.getByLabel("Instruction", { exact: true }).fill("Choose stock based on finished size.");
  await page.getByRole("button", { name: "Save instruction" }).click();
  await expect(page.getByText("Updated by preview@example.invalid", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Edit PSV stock" }).click();
  await page.getByRole("switch", { name: "Active" }).click();
  await page.getByRole("button", { name: "Save instruction" }).click();
  await expect(page.getByText("Disabled", { exact: true })).toBeVisible();
  console.log("Verified Settings card add, audit display and disable.");
} finally {
  await browser?.close();
  await server.close();
}
