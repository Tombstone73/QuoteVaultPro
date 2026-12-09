import { expect, test, type Page, type Route } from "@playwright/test";

const web = "http://127.0.0.1:5177";
const api = "https://api-dev.printershero.com";
const ory = "https://eloquent-hamilton-ecxski62qx.projects.oryapis.com";
const challenge = `${"Ab9_-".repeat(80)}==`;
const oauthPath = `/api/ai/connections/chatgpt/oauth/login?login_challenge=${encodeURIComponent(challenge)}`;

type MockState = { authenticated: boolean; portal?: boolean; hits: Array<{ url: string; method: string; headers: Record<string, string> }> };

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({ status: 200, contentType: "application/json", headers: {
    "access-control-allow-origin": web,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "Content-Type, X-Chatgpt-Consent-Csrf, X-Chatgpt-Revoke-Csrf",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  }, body: JSON.stringify(body) });
}

async function mockExternalRequests(page: Page, state: MockState) {
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === web) return route.continue();
    if (url.origin !== api && url.origin !== ory) return route.abort();
    state.hits.push({ url: request.url(), method: request.method(), headers: request.headers() });
    if (url.origin === ory) return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Ory authorization resumed</h1>" });
    if (request.method() === "OPTIONS") return fulfillJson(route, {});
    if (url.pathname === "/api/auth/session") return fulfillJson(route, state.authenticated
      ? { authenticated: true, user: { id: "employee_1", email: "employee@example.com", accountType: state.portal ? "PORTAL_CUSTOMER" : "INTERNAL_USER", role: state.portal ? "customer" : "admin" } }
      : { authenticated: false });
    if (url.pathname === "/api/auth/login") { state.authenticated = true; return fulfillJson(route, { success: true }); }
    if (url.pathname === "/api/ai/connections/chatgpt/oauth/login") {
      return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Railway OAuth login resumed</h1>" });
    }
    if (url.pathname === "/api/ai/connections/chatgpt/oauth/consent" && request.method() === "GET") {
      return fulfillJson(route, { success: true, data: { clientName: "ChatGPT", organizationName: "Test Shop", scopes: ["bug_reports:read"],
        resource: `${api}/mcp`, csrfToken: "consent-csrf" } });
    }
    if (url.pathname === "/api/ai/connections/chatgpt/oauth/consent" && request.method() === "POST") {
      return fulfillJson(route, { success: true, redirectTo: `${ory}/oauth2/auth?consent_verifier=synthetic` });
    }
    if (url.pathname === "/api/ai/connections/chatgpt/status") return fulfillJson(route, { success: true,
      data: { providerConfigured: true, authorizationGranted: true, pluginInstallation: "unknown", csrfToken: "revoke-csrf", resource: `${api}/mcp` } });
    if (url.pathname === "/api/ai/connections/chatgpt/revoke") return fulfillJson(route, { success: true,
      data: { authorizationGranted: false, pluginInstallation: "unknown" } });
    return fulfillJson(route, { success: true, data: {} });
  });
}

test("employee login resumes the exact Railway OAuth operation", async ({ page }) => {
  test.setTimeout(90_000);
  const state: MockState = { authenticated: false, hits: [] };
  await mockExternalRequests(page, state);
  await page.goto(`/oauth-handoff-test.html?view=login&returnTo=${encodeURIComponent(`${api}${oauthPath}`)}`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email").fill("employee@example.com");
  await page.locator("#password").fill("synthetic-password");
  await page.getByRole("button", { name: "Sign In" }).click();
  await expect(page).toHaveURL(`${api}${oauthPath}`);
  await expect(page.getByRole("heading", { name: "Railway OAuth login resumed" })).toBeVisible();
  expect(state.hits.some((hit) => hit.url === `${api}${oauthPath}`)).toBe(true);
  expect(state.hits.every((hit) => !hit.url.startsWith("https://api.printershero.com"))).toBe(true);
});

test("an already authenticated employee resumes without a second login", async ({ page }) => {
  const state: MockState = { authenticated: true, hits: [] };
  await mockExternalRequests(page, state);
  await page.goto(`/oauth-handoff-test.html?view=login&returnTo=${encodeURIComponent(oauthPath)}`, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(`${api}${oauthPath}`);
  await expect(page.getByRole("heading", { name: "Railway OAuth login resumed" })).toBeVisible();
});

test("portal login does not follow an employee OAuth return", async ({ page }) => {
  const state: MockState = { authenticated: false, portal: true, hits: [] };
  await mockExternalRequests(page, state);
  await page.goto(`/oauth-handoff-test.html?view=login&returnTo=${encodeURIComponent(`${api}${oauthPath}`)}`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email").fill("portal@example.com");
  await page.locator("#password").fill("synthetic-password");
  await page.getByRole("button", { name: "Sign In" }).click();
  await expect(page).not.toHaveURL(`${api}${oauthPath}`);
  expect(state.hits.some((hit) => hit.url === `${api}${oauthPath}`)).toBe(false);
});

test("Settings consent and revoke calls target Railway with their CSRF headers", async ({ page }) => {
  const state: MockState = { authenticated: true, hits: [] };
  await mockExternalRequests(page, state);
  await page.goto(`/oauth-handoff-test.html?view=settings&chatgpt_consent=${encodeURIComponent(challenge)}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Approve ChatGPT access")).toBeVisible();
  await page.getByRole("button", { name: "Revoke ChatGPT authorization" }).click();
  expect(state.hits.some((hit) => hit.url === `${api}/api/ai/connections/chatgpt/revoke` &&
    hit.headers["x-chatgpt-revoke-csrf"] === "revoke-csrf")).toBe(true);
  await page.getByRole("button", { name: "Approve access" }).click();
  await expect(page).toHaveURL(`${ory}/oauth2/auth?consent_verifier=synthetic`);
  expect(state.hits.some((hit) => hit.url.startsWith(`${api}/api/ai/connections/chatgpt/oauth/consent?`) && hit.method === "GET")).toBe(true);
  expect(state.hits.some((hit) => hit.url === `${api}/api/ai/connections/chatgpt/oauth/consent` && hit.method === "POST" &&
    hit.headers["x-chatgpt-consent-csrf"] === "consent-csrf")).toBe(true);
});
