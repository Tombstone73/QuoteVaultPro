import {
  verify,
  decode,
} from "../../../../shared/cartonStudio/tests/tray0300/verify.mjs";
import { serialize } from "../../../../shared/cartonStudio/exporters.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function checkTrays({ page, dir, button, click, input, shot }) {
  const save = async (revision) => {
    await click("Save");
    await page
      .locator(".cad-state")
      .getByText(new RegExp("Rev " + revision))
      .waitFor();
  };
  const download = async (file, format, action) => {
    await input("Export format").selectOption(format);
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      click("Export " + action),
    ]);
    const path = dir + "/" + file + "." + format;
    await dl.saveAs(path);
    return readFile(path, "utf8");
  };
  for (const [prefix, title, size] of [
    ["", "0300 Wide", [24, 18, 3]],
    ["deep-", "0300 Deep", [12, 9, 5]],
  ]) {
    await click(/Trays/);
    await button(/0300/).waitFor();
    if (!prefix) await shot("0300-styles");
    await click(/0300/);
    await page.locator(".cad-page").waitFor();
    await input("Design name").fill(title);
    await page.getByRole("combobox", { name: /Board material/ }).selectOption({
      label: "Kemi/Milk White B-flute",
    });
    await input("Units").selectOption("mm");
    for (const [i, key] of ["Length", "Width", "Base height"].entries()) {
      await input(key).fill(String(Number((size[i] * 25.4).toFixed(3))));
      await input(key).press("Tab");
    }
    assert.ok(await input("Lid height").isDisabled());
    assert.equal(
      Number(await input("Lid height").inputValue()),
      Number((size[2] * 25.4).toFixed(4)),
    );
    await input("Units").selectOption("in");
    await page.getByText("Sheet & order", { exact: true }).click();
    await input("Order pieces").fill(prefix ? "4" : "3");
    await input("Preserve remnant").check();
    await page
      .getByRole("combobox", { name: /Sheet plan/ })
      .selectOption(prefix ? "Mixed" : "Separate");
    await page.getByText("Sheet & order", { exact: true }).click();
    await save(1);
    await click("Design Library");
    await click("Open " + title);
    await page.locator(".cad-state").getByText(/Rev 1/).waitFor();
    const design = JSON.parse(await download(prefix + "set", "json", "design"));
    assert.equal(design.plan.sets, prefix ? 4 : 3);
    assert.equal(design.metrics.sheets, prefix ? 1 : 2);
    for (const key of ["base", "lid"]) {
      await click(key === "base" ? "Base" : "Lid");
      assert.equal(
        (await page.locator(".cad-page path").first().getAttribute("d")).match(
          /C/g,
        )?.length,
        4,
      );
      await shot(prefix + key);
      for (const format of ["pdf", "svg", "dxf"])
        verify(prefix + key, format, await download(prefix + key, format, key));
    }
    for (const [mode, label] of prefix
      ? [["sheet", "Sheet"]]
      : [
          ["sheet", "Base sheet"],
          ["lidSheet", "Lid sheet"],
        ]) {
      await click(label);
      await shot(prefix + mode);
      for (const format of ["pdf", "svg", "dxf"]) {
        const raw = await download(prefix + mode, format, label.toLowerCase());
        assert.equal(raw, serialize(design, mode, format));
        assert.equal(decode(format, raw).paths.length, prefix ? 320 : 120);
      }
    }
    await click("Lid");
    await input("Match base height").uncheck();
    await input("Lid height").fill("2");
    await save(2);
    const override = JSON.parse(
      await download(prefix + "override", "json", "design"),
    );
    assert.deepEqual(override.components.base, design.components.base);
    assert.equal(override.components.lid.wall, 2.1875);
    assert.equal(override.design.tested, false);
    await shot(prefix + "override");
    await click("All categories");
    await button(/Start new FEFCO 0300/).waitFor();
  }
  console.log("0300 browser downloads complete");
}
