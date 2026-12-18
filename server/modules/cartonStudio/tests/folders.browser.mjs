import {
  folderCodes,
  folderStyles,
} from "../../../../shared/cartonStudio/shared.ts";
import { manufacture } from "../../../../shared/cartonStudio/nesting.ts";
import { serialize } from "../../../../shared/cartonStudio/exporters.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function checkFolders({ page, dir, shot, click, input, button }) {
  await page.setViewportSize({ width: 1680, height: 1110 });
  const groups = new Set();
  for (const code of folderCodes) {
    const group = folderStyles[code].family;
    await click(new RegExp("^" + group));
    await button(new RegExp(code)).waitFor();
    if (!groups.has(group)) {
      groups.add(group);
      await shot("family-" + code);
    }
    await click(new RegExp(code));
    await page.locator(".cad-page").waitFor();
    await click("Blank");
    if (code === "0427") {
      await input("Units").selectOption("mm");
      await input("Length").fill("330.2");
      await input("Length").press("Tab");
      await page.getByText("Advanced settings", { exact: true }).click();
      await page
        .getByRole("checkbox", { name: "Override lock tab width" })
        .check();
      await input("Lock tab width").fill("38.1");
      await input("Lock tab width").press("Tab");
    }
    await button("Compare").waitFor();
    await shot("blank-" + code);
    const download = async (format) => {
      await input("Export format").selectOption(format);
      const [dl] = await Promise.all([
        page.waitForEvent("download"),
        click(format === "json" ? "Export design" : "Export blank"),
      ]);
      const file = dir + "/" + code + "." + format;
      await dl.saveAs(file);
      return readFile(file, "utf8");
    };
    const snapshot = JSON.parse(await download("json"));
    assert.equal(snapshot.design.style, code);
    assert.ok(snapshot.sheet);
    const actual = manufacture(snapshot.design);
    assert.deepEqual(actual.blank, snapshot.blank);
    assert.deepEqual(actual.sheet, snapshot.sheet);
    for (const format of ["svg", "pdf", "dxf"])
      assert.equal(
        await download(format),
        serialize(snapshot, "blank", format),
      );
    if (code === "0427") {
      assert.equal(snapshot.design.length, 13);
      assert.equal(snapshot.design.folder.lockWidth, 1.5);
      await click("Sheet");
      await click("Optimize");
      await button("Compare").waitFor();
      await shot("sheet-0427");
      await input("Design name").fill("Sample locking mailer");
      await click("Save");
      await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
      await click("Design Library");
      await click("Open Sample locking mailer");
      await click("Blank");
      assert.equal(await download("svg"), serialize(snapshot, "blank", "svg"));
    }
    await click("All categories");
    await button(new RegExp("Start new FEFCO " + code)).waitFor();
  }
  await click(/Pin FEFCO 0427/);
  await page.reload();
  await button(/Unpin FEFCO 0427/).waitFor();
  await shot("family-quick");
  await click(/Start new FEFCO 0427/);
  await page.locator(".cad-page").waitFor();
  await click("All categories");
  await click("Material Profiles");
  const openProfile = async () => {
    await button("Edit").first().click();
    await page.getByText(/04 series · Folders and mailers/).click();
  };
  await openProfile();
  await page
    .getByRole("checkbox", { name: "Override board defaults for folders" })
    .check();
  await input("Fit clearance").fill("0.02");
  await click("Save material");
  await page.locator("dialog").waitFor({ state: "hidden" });
  await page.reload();
  await click("Material Profiles");
  await openProfile();
  assert.equal(await input("Fit clearance").inputValue(), "0.02");
  await shot("folder-allowances");
}
