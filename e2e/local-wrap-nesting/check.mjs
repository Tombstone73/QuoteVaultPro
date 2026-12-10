import { chromium, expect } from "@playwright/test";
import { previewOrigin, startWrapPreview } from "./server.mjs";

const server = await startWrapPreview();
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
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
