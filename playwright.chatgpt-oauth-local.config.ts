import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e/local",
  testMatch: "chatgpt-oauth-handoff.spec.ts",
  workers: 1,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], channel: "chrome", baseURL: "http://127.0.0.1:5177", trace: "off", screenshot: "off" },
  webServer: {
    command: "node scripts/chatgpt-oauth-local-web.mjs",
    env: { VITE_API_BASE_URL: "https://api-dev.printershero.com" },
    url: "http://127.0.0.1:5177/login",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
