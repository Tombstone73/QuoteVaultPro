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
    await page.goto(previewOrigin + "/" + kind + "/21224", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Recalculate wrap footage" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("checkbox", { name: /1\. Wrap 1/ })).toBeChecked();
    await expect(dialog.getByLabel("Usable print width (in)")).toHaveValue("50");
    await expect(dialog.getByLabel("Physical width (in)")).toHaveValue("54");
    await dialog.getByRole("button", { name: "Calculate nest" }).click();
    await expect(dialog.getByText("23 of 23")).toBeVisible();
    await expect(dialog.getByText(/147\.27 in/)).toBeVisible();
    await expect(dialog.getByRole("img", { name: /To-scale layout/ })).toHaveCount(2);
    await dialog.getByRole("checkbox", { name: /1\. Wrap 1/ }).uncheck();
    await dialog.getByRole("button", { name: "Calculate nest" }).click();
    await expect(dialog.getByText("21 of 21")).toBeVisible();
    await expect(dialog.getByRole("checkbox", { name: /1\. Wrap 1/ })).toBeVisible();
    await page.close();
    console.log("Verified " + kind + " line section, assumptions, two diagrams, selection and recalculation.");
  }
  const wrapPage = await browser.newPage({ viewport: { width: 1150, height: 900 }, serviceWorkers: "block" });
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
  await expect(wrap.getByText("3.1, 6.1, 11.1 exceed the usable width", { exact: false })).toBeVisible();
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
  await expect(wrap.getByText("Tile 1 exceeds the usable width including overlap.")).toBeVisible();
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
