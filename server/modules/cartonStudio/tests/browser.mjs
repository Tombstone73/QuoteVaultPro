import { checkFinder } from "./finder.browser.mjs";
import { checkFolders } from "./folders.browser.mjs";
import { checkTrays } from "./tray.browser.mjs";
import { checkBlank } from "../../../../shared/cartonStudio/tests/centerJoint/verify.mjs";
import { serialize } from "../../../../shared/cartonStudio/exporters.ts";
/* global window, document, innerHeight, innerWidth */
import { setTimeout } from "node:timers";
import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { openFixture } from "./preview.mjs";

const dir = process.env.CARTON_SCREENSHOTS || "test-results/carton-studio";
await mkdir(dir, { recursive: true });
const { origin, close } = await openFixture();
try {
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || "chrome",
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1366, height: 768 },
    });
    await page.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    page.setDefaultTimeout(45000);
    const errors = [];
    page.on("pageerror", (e) => {
      console.warn(e.message);
      errors.push(e.message);
    });
    page.on("response", (r) => {
      if (r.status() >= 400) console.warn(r.url(), r.status());
    });
    const button = (name) =>
      page.getByRole("button", { name, exact: typeof name === "string" });
    const click = (name) => button(name).click();
    const input = (name) => page.getByLabel(name, { exact: true });
    const shot = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: dir + "/" + name + ".png",
        animations: "disabled",
      });
      console.log(name);
    };
    try {
      const calls = [];
      page.on("request", (r) => calls.push(r.url()));
      await page.goto(origin + "/orders/order");
      await page.getByText("Packaging", { exact: true }).first().waitFor();
      assert.ok(
        !calls.some(
          (url) =>
            url.includes("/api/mini-apps/carton-studio/") ||
            url.includes("nesting.worker-"),
        ),
      );
      const scripts = await Promise.all(
        calls
          .filter(
            (url) => url.startsWith(origin + "/assets/") && url.endsWith(".js"),
          )
          .map((url) =>
            readFile("dist/public" + new URL(url).pathname, "utf8"),
          ),
      );
      assert.ok(
        !scripts.some(
          (code) =>
            code.includes("tray-0300/1.0.0") ||
            code.includes("No bounded exterior.") ||
            code.includes("Double-cover wrap") ||
            code.includes("Find a Box") ||
            code.includes("UPS US Daily 2026") ||
            code.includes("Provisional folded dimensions") ||
            code.includes("Compare negotiated UPS rates") ||
            code.includes("Provisional 04-series fit"),
        ),
      );
      console.log("isolated order route", scripts.length, "scripts");
      await page.goto(origin + "/carton-studio");
      await button(/Standard Boxes/).waitFor();
      assert.ok(!calls.some((url) => url.includes("nesting.worker-")));
      assert.ok(!calls.some((url) => url.endsWith("/carton-studio/materials")));
      await click(/^Easel Backs/);
      await click(/^Single wing/);
      await input("Hinge height").fill("13.5");
      const singleDownload = page.waitForEvent("download");
      await click("SVG");
      const single = await singleDownload;
      assert.equal(single.suggestedFilename(), "Easel-single-13.5in-10deg.svg");
      assert.match(await readFile(await single.path(), "utf8"), /width="5\.25in" height="13\.5in"/);
      await click("Easel backs");
      await click(/^Double wing/);
      await input("Right wing width").fill("5");
      const doubleDownload = page.waitForEvent("download");
      await click("PDF");
      const double = await doubleDownload;
      assert.equal(double.suggestedFilename(), "Easel-double-12in-10deg.pdf");
      assert.match(await readFile(await double.path(), "latin1"), /MediaBox \[0 0 1224 864\]/);
      await page.goto(origin + "/carton-studio");
      await click(/^Center Joint/);
      await click(/Without dust flaps/);
      await page.getByText("Sheet & order", { exact: true }).click();
      await input("Order pieces").fill("100");
      await page.getByText("Sheet & order", { exact: true }).click();
      await button("Compare").waitFor();
      await page.route("**/nesting.worker-*.js", async (route) => {
        await new Promise((r) => setTimeout(r, 500));
        await route.continue().catch(() => {});
      });
      await click("Optimize");
      await click("Cancel search");
      await page.getByText(/Search canceled/).waitFor();
      await page.unroute("**/nesting.worker-*.js");
      await click("Optimize");
      await click("Compare");
      await page.getByText("Compare sheet layouts").waitFor();
      await shot("comparison");
      await click("Use original grid");
      await input("Design name").fill("Benchmark returns");
      await page.getByText("10 up", { exact: true }).waitFor();
      await click("Compare");
      await click("Use recommendation");
      await page.getByText("15 up", { exact: true }).waitFor();
      await shot("interlock");
      await input("Export format").selectOption("dxf");
      const [dl] = await Promise.all([
        page.waitForEvent("download"),
        click("Export sheet"),
      ]);
      await dl.saveAs(dir + "/interlock.dxf");
      assert.ok(calls.some((url) => url.includes("nesting.worker-")));
      assert.ok(
        !calls.some(
          (url) =>
            url.includes("/api/mini-apps/carton-studio/designs") &&
            !url.includes("?"),
        ),
      );
      assert.equal(
        await page.evaluate(
          () =>
            Object.keys(window.localStorage).filter((k) =>
              k.includes("carton.draft."),
            ).length,
        ),
        0,
      );
      await click("Save");
      await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
      await click("Design Library");
      await click("Open Benchmark returns");
      await input("Export format").selectOption("dxf");
      const [reopened] = await Promise.all([
        page.waitForEvent("download"),
        click("Export sheet"),
      ]);
      assert.deepEqual(
        await readFile(await reopened.path()),
        await readFile(dir + "/interlock.dxf"),
      );
      await page.getByText("15 up", { exact: true }).waitFor();
      await click("Optimize");
      await click("Compare");
      await click("Use recommendation");
      await click("Save");
      await page.locator(".cad-state").getByText(/Rev 2/).waitFor();
      await click("All categories");
      await checkTrays({ page, dir, button, click, input, shot });
      const nav = page.getByText("Mini Apps", { exact: true }).first();
      await nav.scrollIntoViewIfNeeded();
      await shot("navigation");
      await page
        .getByText("Dashboard", { exact: true })
        .first()
        .scrollIntoViewIfNeeded();
      await shot("categories");
      await click(/Standard Boxes/);
      await button(/0201/).waitFor();
      await shot("styles");
      await click(/0201/);
      const name = "Oppboga 100 Pack";
      await input("Design name").fill(name);
      for (const [key, n] of [
        ["Length", "36.25"],
        ["Width", "8.25"],
        ["Height", "8.5"],
      ])
        await input(key).fill(n);
      await click("Blank");
      await page.locator(".cad-page").waitFor();
      await shot("designer");
      await click("Sheet");
      const save = async (rev) => {
        await click("Save");
        await page
          .locator(".cad-state")
          .getByText(new RegExp("Rev " + rev))
          .waitFor();
      };
      await page.getByText("Sheet & order", { exact: true }).click();
      const remnant = page.getByRole("checkbox", { name: "Preserve remnant" });
      await remnant.check();
      await page.getByText(/Top strip.*13[.]875/).waitFor();
      await shot("remnant");
      await save(1);
      await click("Design Library");
      await button("Open " + name)
        .first()
        .waitFor();
      await shot("library");
      await click("List view");
      await click("Grid view");
      await button("Open " + name)
        .first()
        .click();
      await page.getByText("Sheet & order", { exact: true }).click();
      assert.ok(await remnant.isChecked());
      await remnant.uncheck();
      await page.getByText("Sheet & order", { exact: true }).click();
      await input("Design name").fill(name + " · revised");
      await save(2);
      await click("History");
      await page.getByText("Revision history", { exact: true }).waitFor();
      await shot("history");
      await page.keyboard.press("Escape");
      for (const [width, height] of [
        [1366, 768],
        [1920, 1080],
        [3840, 1080],
        [5120, 1440],
      ]) {
        await page.setViewportSize({ width, height });
        await page.waitForFunction(() => {
          const stage = document
              .querySelector(".cs-stage")
              .getBoundingClientRect(),
            art = document.querySelector(".cad-page").getBoundingClientRect();
          return (
            art.width > 200 &&
            art.top >= stage.top - 1 &&
            art.left >= stage.left - 1 &&
            art.bottom <= stage.bottom + 1 &&
            art.right <= stage.right + 1 &&
            stage.bottom <= innerHeight + 1 &&
            stage.right <= innerWidth + 1
          );
        });
        await shot("nested-" + width);
      }
      await page.setViewportSize({ width: 1920, height: 1080 });
      await click("Focus mode");
      await shot("focus");
      await page.keyboard.press("Escape");
      for (const mode of ["Blank", "Sheet"]) {
        await click(mode);
        for (const format of ["pdf", "dxf", "svg"]) {
          await input("Export format").selectOption(format);
          const [dl] = await Promise.all([
            page.waitForEvent("download"),
            click("Export " + mode.toLowerCase()),
          ]);
          const file = "B-" + mode.toLowerCase() + "." + format;
          assert.ok(
            (await readFile(await dl.path())).equals(
              await readFile("shared/cartonStudio/tests/fixtures/" + file),
            ),
            file,
          );
          console.log("verified", file);
        }
      }
      await click("Material Profiles");
      await shot("materials");
      await page.goto(origin + "/orders/order");
      await page.getByText("Packaging", { exact: true }).first().click();
      await click("Link existing design");
      await input("Packaging design").selectOption({ index: 1 });
      await input("Packaging revision").selectOption("1");
      await click("Link revision 1");
      const linked = page.getByText(/Rev 1 · Open and export/).first();
      await linked.waitFor();
      await linked.scrollIntoViewIfNeeded();
      await shot("association");
      await linked.click();
      await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
      await page.locator(".cad-page").waitFor();
      assert.ok(await button("Export sheet").isEnabled());
      assert.equal(await button("Optimize").count(), 0);
      await shot("pinned");
      await page.goto(origin + "/carton-studio");
      await click("Settings");
      await click(/Disable Carton Studio for/);
      await button(/Enable Carton Studio for/).waitFor();
      await page.goto(origin + "/orders/order");
      await page.getByText("Packaging", { exact: true }).first().click();
      await page
        .getByText(/disabled/i)
        .first()
        .waitFor();
      assert.equal(await button("Link existing design").count(), 0);
      await page.goto(origin + "/carton-studio");
      await click(/Enable Carton Studio for/);
      await button(/Standard Boxes/).waitFor();
      await shot("center-categories");
      for (const [id, title] of [
        ["with", "With dust flaps"],
        ["without", "Without dust flaps"],
      ]) {
        await click(/^Center Joint/);
        await button(new RegExp(title)).waitFor();
        if (id === "with") await shot("center-styles");
        await click(new RegExp(title));
        await page.locator(".cad-page").waitFor();
        assert.equal(await input("Glue tab").count(), 0);
        const designName = "Center Joint · " + title;
        await input("Design name").fill(designName);
        await input("Units").selectOption("mm");
        for (const [label, n] of Object.entries(
          id === "with"
            ? { Length: 508, Width: 469.9, Height: 25.4 }
            : { Length: 215.9, Width: 158.75, Height: 57.15 },
        )) {
          await input(label).fill(String(n));
          await input(label).press("Tab");
        }
        await click("Blank");
        await shot(id + "-mm");
        await input("Units").selectOption("in");
        await page.getByText("Advanced settings", { exact: true }).click();
        await input("End return").fill("100");
        await page.getByText(/End returns overlap/).waitFor();
        assert.ok(await button("Save").isDisabled());
        await input("End return").fill("2");
        await page.locator(".cad-page").waitFor();
        await shot(id + "-allowances");
        await page.getByText("Advanced settings", { exact: true }).click();
        await save(1);
        await click("Design Library");
        await click("Open " + designName);
        await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
        await click("Blank");
        await shot(id + "-reopened");
        for (const format of ["pdf", "svg", "dxf", "json"]) {
          await input("Export format").selectOption(format);
          const [dl] = await Promise.all([
            page.waitForEvent("download"),
            click(format === "json" ? "Export design" : "Export blank"),
          ]);
          const file = dir + "/" + id + "." + format;
          await dl.saveAs(file);
          checkBlank(id, format, await readFile(file, "utf8"));
          console.log("verified", file);
        }
        await click("Sheet");
        await input("Export format").selectOption("dxf");
        await shot(id + "-sheet");
        const [sheet] = await Promise.all([
          page.waitForEvent("download"),
          click("Export sheet"),
        ]);
        await sheet.saveAs(dir + "/" + id + "-sheet.dxf");
        assert.equal(
          await readFile(dir + "/" + id + "-sheet.dxf", "utf8"),
          serialize(
            JSON.parse(await readFile(dir + "/" + id + ".json", "utf8")),
            "sheet",
            "dxf",
          ),
        );
        await click("All categories");
      }
      await click("Design Library");
      await button("Open Center Joint · Without dust flaps").waitFor();
      await shot("center-library");
      await click("Material Profiles");
      await button("Edit").first().click();
      const details = page.locator(".cj-profile");
      await details.first().locator("summary").click();
      await page
        .locator("dialog")
        .getByLabel("End return", { exact: true })
        .first()
        .fill("1.75");
      await shot("center-profiles");
      await click("Save material");
      await page.locator("dialog").waitFor({ state: "hidden" });
      await page.reload();
      await button(/^Center Joint/).waitFor();
      await click(/^Center Joint/);
      await click(/With dust flaps/);
      await page.getByText("Advanced settings", { exact: true }).click();
      assert.equal(await input("End return").inputValue(), "1.75");
      await input("Box style").selectOption("CJ-N");
      assert.equal(await input("End return").inputValue(), "2");

      // Import only the selected values. Loading a saved line never creates a link.
      const materialsURL = origin + "/api/mini-apps/carton-studio/materials";
      const available = (await (await page.request.get(materialsURL)).json())
        .data;
      const profile = await page.request.post(materialsURL, {
        data: {
          ...available[0],
          name: "Fixture B board",
          inventoryId: "stock",
        },
      });
      assert.ok(profile.ok());
      await page.goto(origin + "/carton-studio?orderId=order");
      await click(/Standard Boxes/);
      await click(/0201/);
      await page
        .getByRole("combobox", { name: /Use saved order line/ })
        .selectOption("line");
      await click(/Apply board/);
      await page
        .getByRole("spinbutton", { name: "Pieces per carton", exact: true })
        .fill("100");
      await input("Measured stack height (in)").fill("8.25");
      await input("Total extra per dimension (in)").fill("0.25");
      await click("Apply size and quantity");
      assert.equal(await input("Length").inputValue(), "36.25");
      assert.equal(await input("Width").inputValue(), "8.25");
      assert.equal(await input("Height").inputValue(), "8.5");
      await button("Compare").waitFor();
      await shot("order-import");
      await page.goto(origin + "/carton-studio");
      await checkFolders({ page, dir, shot, click, input, button });
      await checkFinder({
        page,
        dir,
        shot,
        click,
        button,
        input,
        calls,
        origin,
      });
      assert.deepEqual(errors, []);
    } catch (e) {
      console.error(
        page.url(),
        (await page.locator("body").innerText()).slice(-1500),
      );
      await shot("debug");
      throw e;
    }
  } finally {
    await browser.close();
  }
} finally {
  await close();
}
