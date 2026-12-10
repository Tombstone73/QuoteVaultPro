import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { chromium, expect } from "@playwright/test";

const [port, shipment, alternate] = process.argv.slice(2);
if (!/^\d{4,5}$/.test(port) || ![shipment, alternate].every(id => /^[a-f0-9-]{36}$/.test(id))) {
  throw new Error("A disposable test backend port and two synthetic shipment IDs are required.");
}
const root = path.resolve(import.meta.dirname, "../..");
const vite = await createServer({
  root, configFile: false, envFile: false,
  plugins: [react(), { name: "synthetic-ups-workspace", configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith("/fulfillment/shipments/")) return next();
      res.setHeader("Content-Type", "text/html");
      res.end(await server.transformIndexHtml(req.url,
        '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="/e2e/local-ups-rates/fixture.tsx"></script></body></html>'));
    });
  } }],
  resolve: { alias: { "@": path.join(root, "client/src"), "@shared": path.join(root, "shared"), "@assets": path.join(root, "attached_assets") } },
  define: { "import.meta.env.VITE_API_BASE_URL": JSON.stringify(""), "import.meta.env.VITE_OBJECTS_BASE_URL": JSON.stringify("") },
  server: { host: "127.0.0.1", port: 4197, strictPort: true, proxy: { "/api": "http://127.0.0.1:" + port } },
});
const origin = "http://127.0.0.1:4197";
let browser;
const contextPosts = [];
try {
  await vite.listen();
  browser = await chromium.launch({ channel: "chrome", args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, serviceWorkers: "block" });
  await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  page.on("pageerror", error => console.error("Browser error:", error.message));
  page.on("request", req => {
    if (req.method() === "POST" && /\/turns$/.test(new URL(req.url()).pathname)) contextPosts.push(req.postDataJSON().context);
  });
  const ask = async text => {
    await page.getByPlaceholder("Ask about this workspace").fill(text);
    await page.getByRole("button", { name: "Send message" }).click();
  };
  await page.goto(origin + "/fulfillment/shipments/" + shipment + "?alternate=" + alternate);
  const rates = page.getByRole("button", { name: "Get UPS Rates", exact: true });
  await expect(rates).toBeEnabled({ timeout: 30000 });
  const manual = page.getByRole("region", { name: "Manual package tracking" });
  await manual.getByRole("combobox").selectOption("UPS");
  await expect(manual.getByRole("textbox")).toHaveValue("");
  await expect(rates).toBeDisabled();
  await expect(rates).toHaveAccessibleDescription(/without a tracking number/);
  await ask("Why can’t I get rates for this half shipment?");
  await expect(page.getByText("Discard manual tracking edits to get rates for the saved 3,000-unit box.", { exact: true })).toBeVisible({ timeout: 15000 });

  await page.getByRole("link", { name: "Alternate shipment" }).click({ modifiers: ["Control"] });
  await expect(page.getByRole("tab", { name: /SH-20950-02/ })).toHaveAttribute("aria-selected", "true");
  await expect(rates).toBeEnabled();
  await expect(page.getByText("Items packed: 500", { exact: true })).toBeVisible();
  await ask("Are rates ready on this shipment?");
  await expect(page.getByText("The active shipment has 500 allocated units and no rate blockers.", { exact: true })).toBeVisible({ timeout: 15000 });

  await page.getByRole("tab", { name: /SH-20950-01/ }).click();
  await expect(rates).toBeDisabled();
  await page.getByRole("button", { name: "Discard manual tracking edits" }).click();
  await expect(rates).toBeEnabled();
  await expect(manual.getByRole("combobox")).toHaveValue("");
  await expect(page.getByText("Items packed: 3000", { exact: true })).toBeVisible();
  await ask("Get a UPS estimate for the 3,000 units in this box.");
  await expect(page.getByRole("button", { name: /GO: Request UPS rates for 3,000 allocated units/ })).toBeVisible({ timeout: 20000 });
  const confirmation = page.waitForResponse(response => response.request().method() === "POST" && /\/confirmations?$/.test(new URL(response.url()).pathname));
  await page.getByRole("button", { name: /GO: Request UPS rates for 3,000 allocated units/ }).click();
  const confirmed = await confirmation;
  const receipt = await confirmed.json();
  expect(confirmed.ok(), JSON.stringify(receipt.error ?? receipt.data?.result)).toBe(true);
  expect(receipt.data?.result?.status, JSON.stringify(receipt.data?.result)).toBe("succeeded");
  await ask("What did UPS quote for that box?");
  await expect(page.getByText("UPS Ground estimated USD 18.75 for the saved box.", { exact: true })).toBeVisible({ timeout: 15000 });
  if (contextPosts.length !== 4 || contextPosts[0].shipmentRateAction?.shipmentId !== shipment ||
    contextPosts[1].shipmentRateAction?.shipmentId !== alternate ||
    contextPosts[1].shipmentRateAction?.blockers.length !== 0 ||
    contextPosts[2].shipmentRateAction?.unsavedShipmentEdits) throw new Error("Incorrect active-page context on ordinary chat Send.");
  console.log("Chrome verified the live draft panel, manual edit discard, separate tabs and ordinary chat through estimate GO.");
} catch (error) {
  console.error("Synthetic shipment context on failure:", JSON.stringify({ shipment, alternate, contextPosts }));
  throw error;
} finally {
  await browser?.close();
  await vite.close();
}
