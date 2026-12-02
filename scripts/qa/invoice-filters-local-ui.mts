/** Run with node --import tsx scripts/qa/invoice-filters-local-ui.mts and local Chrome.
 * Boots the actual workspace UI on loopback. All API responses are synthetic.
 */
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";

const host = "127.0.0.1";
const port = 4189;
const origin = "http://" + host + ":" + port;
process.env.VITE_API_BASE_URL = origin;
const server = await createServer({ server: { middlewareMode: false, host, port, strictPort: true, hmr: false } });
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true }).catch(async error => {
  await server.close();
  throw error;
});
const customers = [
  { id: "acme", companyName: "Acme Signs" },
  { id: "beta", companyName: "Beta Press" },
  { id: "cedar", companyName: "Cedar Studio" },
];
const invoices = customers.map((customer, index) => ({
  id: "invoice-" + index, invoiceNumber: 5100 + index, displayNumber: "INV-" + (5100 + index),
  customerId: customer.id, customerName: customer.companyName, companyName: customer.companyName,
  status: "billed", total: "100.00", amountPaid: "0.00", balanceDue: "100.00",
  displayTotal: 100, displayPaid: 0, displayRemaining: 100,
  accountingApproval: index < 2 ? "approved" : "not_approved",
  sendStatus: index < 2 ? "never_sent" : "sent", jobStatus: "in_production",
  issueDate: "2026-12-01", reminderStatus: "not_due",
}));

async function checkFilters(theme: string) {
  const requests: Record<string, string>[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", error => console.error(error.message));
  await page.addInitScript(id => localStorage.setItem("themeId", id), theme);
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    let body: unknown = { success: true, data: [] };
    const p = url.searchParams;
    if (url.pathname === "/api/auth/session") body = { authenticated: true, user: { id: "staff", role: "admin", isAdmin: true, accountType: "STAFF", email: "staff@example.test" } };
    else if (url.pathname === "/api/me/orgs") body = { success: true, data: { orgs: [{ id: "org", name: "Fixture", slug: "test", role: "admin" }], lastActiveOrgId: "org" } };
    else if (url.pathname === "/api/organization/current") body = { id: "org", name: "Fixture", settings: { currency: "USD" } };
    else if (url.pathname === "/api/organization/preferences") body = { success: true, data: {} };
    else if (url.pathname === "/api/system/environment") body = { success: true, data: { appRuntime: "local", apiRuntime: "local", databaseRuntime: "unknown", databaseLabel: "Synthetic HTTP", canMutateSharedDevData: false, migrationRunsOnStartup: false, warningMessage: null, buildFingerprint: { gitSha: null, buildId: "local", environment: "local", operatorArchitectureVersion: "v1" } } };
    else if (url.pathname === "/api/operational-summary") body = { success: true, data: { invoices: { readyToFinalizeNeverSent: 0 } } };
    else if (url.pathname === "/api/customers") {
      const search = (p.get("search") || "").toLowerCase();
      body = { success: true, data: { customers: customers.filter(c => c.companyName.toLowerCase().includes(search)), pagination: { page: 1, totalPages: 1 } } };
    } else if (url.pathname.startsWith("/api/customers/")) body = customers.find(c => c.id === url.pathname.split("/").at(-1)) ?? {};
    else if (url.pathname === "/api/invoices") {
      requests.push(Object.fromEntries(p));
      const rows = invoices.filter(row => [
        ["accountingApproval", row.accountingApproval], ["sendStatus", row.sendStatus], ["status", row.status],
        ["jobStatus", row.jobStatus], ["customerIds", row.customerId], ["customerId", row.customerId],
      ].every(([key, value]) => !p.has(key) || p.get(key)?.split(",").includes(value)) &&
        !p.get("excludeCustomerIds")?.split(",").includes(row.customerId) &&
        (!p.has("issueDateFrom") || row.issueDate >= p.get("issueDateFrom")!) &&
        (!p.has("issueDateTo") || row.issueDate <= p.get("issueDateTo")!));
      body = { success: true, data: rows, summary: { totalInvoices: rows.length, totalOutstandingCents: rows.length * 10000, paidThisMonthCents: 0 }, pagination: {
        page: 1, pageSize: 25, totalCount: rows.length, totalPages: 1, hasNextPage: false,
      } };
    }
    await route.fulfill({ json: body });
  });

  const filters = page.getByRole("button", { name: /^Filters(?: \(\d+\))?$/ });
  const panel = page.getByRole("dialog", { name: "Column filters" });
  const include = page.getByRole("dialog", { name: "Include Customers" });
  const exclude = page.getByRole("dialog", { name: "Exclude Customers" });
  const includeSearch = include.getByPlaceholder("Search customers...");
  const excludeSearch = exclude.getByPlaceholder("Search customers...");
  const row = (number: number) => page.getByRole("row").filter({ hasText: "INV-" + number });
  const open = (name: string) => panel.getByRole("button", { name: name + " filter" });
  const choose = (name: string) => page.getByRole("checkbox", { name, exact: true });
  const customerPicker = (label: string) => panel.getByText(label, { exact: true }).locator("..").getByRole("button");
  const param = (key: string) => new URL(page.url()).searchParams.get(key);

  try {
    await page.goto(origin + "/invoices");
    await expect(filters).toBeVisible({ timeout: 30000 });
    assert.ok(await filters.evaluate(element => element.closest("[data-workspace-id]")), "Render inside the real staff workspace");
    const themeClass = theme === "command" ? "theme-command" : "dark";
    if (theme !== "light") await expect(page.locator("html")).toHaveClass(new RegExp(themeClass));
    else await expect(page.locator("html")).not.toHaveClass(/dark|theme-command/);
    await expect(row(5102)).toBeVisible();

    await filters.click();
    await open("Accounting Approval").click();
    await expect(panel).toBeVisible();
    await choose("Approved").click();
    await expect.poll(() => param("accountingApproval")).toBe("approved");
    await expect(row(5102)).toHaveCount(0);
    await expect(choose("Approved")).toBeChecked();
    await choose("Not Approved").click();
    await expect.poll(() => param("accountingApproval")).toBe("approved,not_approved");
    await expect(row(5102)).toBeVisible();
    await expect(panel).toBeVisible();

    await open("Send Status").click();
    await choose("Never Sent").click();
    await expect.poll(() => param("sendStatus")).toBe("never_sent");
    await expect(row(5102)).toHaveCount(0);
    await expect(panel).toBeVisible();

    await open("Invoice Status").click();
    await choose("Billed").click();
    await expect.poll(() => param("status")).toBe("billed");
    await expect(panel).toBeVisible();
    await open("Job Status").click();
    await choose("In Production").click();
    await expect.poll(() => param("jobStatus")).toBe("in_production");
    await expect(panel).toBeVisible();

    await customerPicker("Include Customers").click();
    await includeSearch.fill("Acme");
    await expect(include.getByRole("checkbox", { name: "Beta Press", exact: true })).toHaveCount(0);
    await include.getByRole("checkbox", { name: "Acme Signs", exact: true }).click();
    await expect.poll(() => param("customerIds")).toBe("acme");
    await expect(row(5101)).toHaveCount(0);
    await includeSearch.fill("Beta");
    await include.getByRole("checkbox", { name: "Beta Press", exact: true }).click();
    await expect.poll(() => param("customerIds")).toBe("acme,beta");
    await expect(row(5101)).toBeVisible();
    await expect(panel).toBeVisible();
    await expect(includeSearch).toBeVisible();
    await include.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.poll(() => param("customerIds")).toBe(null);
    await expect(includeSearch).toBeVisible();
    await include.getByRole("checkbox", { name: "Beta Press", exact: true }).click();

    await customerPicker("Exclude Customers").click();
    await expect(include).toHaveCount(0);
    await excludeSearch.fill("Beta");
    await exclude.getByRole("checkbox", { name: "Beta Press" }).click();
    await expect.poll(() => param("excludeCustomerIds")).toBe("beta");
    await expect(row(5101)).toHaveCount(0);
    await excludeSearch.fill("Cedar");
    await exclude.getByRole("checkbox", { name: "Cedar Studio" }).click();
    await expect.poll(() => param("excludeCustomerIds")).toBe("beta,cedar");
    await expect(panel).toBeVisible();
    await exclude.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.poll(() => param("excludeCustomerIds")).toBe(null);
    await expect(row(5101)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(excludeSearch).toHaveCount(0);
    await expect(customerPicker("Exclude Customers")).toBeFocused();
    await expect(panel).toBeVisible();

    // Excluding a selected customer removes that customer from Include.
    await customerPicker("Include Customers").click();
    await includeSearch.fill("Beta");
    await include.getByRole("checkbox", { name: "Beta Press", exact: true }).click();
    await expect.poll(() => param("customerIds")).toBe("beta");
    await page.keyboard.press("Escape");
    await expect(include).toHaveCount(0);

    const issueDate = panel.getByRole("combobox");
    await issueDate.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("option", { name: "Custom Range" })).toBeVisible();
    // Radix Select makes the backing panel aria-hidden while its listbox is active.
    await expect(page.getByText("Column filters", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(issueDate).toBeFocused();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Enter");
    await page.getByRole("option", { name: "Custom Range" }).click();
    await expect(issueDate).toHaveText("Custom Range");
    await panel.getByLabel("Issue date from").fill("2026-12-01");
    await expect.poll(() => param("issueDateFrom")).toBe("2026-12-01");
    await expect(panel).toBeVisible();
    await expect(row(5101)).toBeVisible();
    await expect.poll(() => requests.some(request => request.issueDateFrom === "2026-12-01" && request.customerIds === "beta")).toBe(true);

    await open("Accounting Approval").focus();
    await page.keyboard.press("Enter");
    const approvalOptions = page.getByRole("dialog", { name: "Accounting Approval" });
    await expect(approvalOptions).toHaveCSS("opacity", "1");
    await approvalOptions.getByRole("checkbox", { name: "Approved", exact: true }).press("Escape");
    await expect(approvalOptions).toHaveCount(0);
    await expect(open("Accounting Approval")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(filters).toBeFocused();

    await filters.click();
    await open("Accounting Approval").click();
    await page.getByText("Manage invoices and payments").click();
    await expect(panel).toHaveCount(0);
    await expect(choose("Approved")).toHaveCount(0);
    await filters.click();
    await filters.click();
    await expect(panel).toHaveCount(0);

    const selectedUrl = page.url();
    await page.reload();
    await expect(row(5101)).toBeVisible();
    await expect(row(5100)).toHaveCount(0);
    assert.equal(param("status"), "billed");
    assert.equal(param("customerIds"), "beta");
    assert.equal(param("issueDateFrom"), "2026-12-01");

    const preset = page.getByTestId("invoice-preset-menu");
    await preset.click();
    await page.getByRole("menuitem", { name: "Save Current View" }).click();
    await page.getByLabel("View name").fill("Local filter fixture");
    await page.getByRole("button", { name: "Save View", exact: true }).click();
    await expect(preset).toHaveText(/Local filter fixture/);

    await preset.click();
    await page.getByRole("menuitem", { name: "All Invoices", exact: true }).click();
    await expect(row(5100)).toBeVisible();
    await preset.click();
    await page.getByRole("menuitem", { name: "Local filter fixture", exact: true }).click();
    await expect(row(5100)).toHaveCount(0);
    await expect(row(5101)).toBeVisible();

    await page.getByRole("button", { name: "View", exact: true }).click();
    const sticky = page.getByRole("menuitemcheckbox", { name: "Sticky Sorting & Filters" });
    if (await sticky.getAttribute("aria-checked") === "false") await sticky.click();
    await expect(sticky).toHaveAttribute("aria-checked", "true");
    await page.goto(new URL(selectedUrl).origin + "/invoices");
    await expect.poll(() => param("customerIds")).toBe("beta");
    await expect(row(5101)).toBeVisible();
    await expect(row(5100)).toHaveCount(0);
    console.log(theme + ": filter selection, customer search, date, dismissal, URL, saved view, and sticky filters passed");
  } catch (error) {
    console.error(theme, page.url(), requests.slice(-6));
    throw error;
  } finally {
    await page.close();
  }
}

try {
  for (const theme of ["light", "dark", "command"]) await checkFilters(theme);
} finally {
  await browser.close();
  await server.close();
}
