import { afterEach, expect, jest, test } from "@jest/globals";
import { allowBrowserRequest } from "../../scripts/qa/public-web-renderer/broker";
import { createCleanCapabilityGateway } from "../services/assistant/cleanCapabilityGateway";
import { canOpenPublicUrl } from "../services/assistant/publicWebResearch";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

const url = "https://vendor.test/film";
const scope = { organizationId: "fixture-org", userId: "fixture-user" };
const context: AssistantOperatorTrustedContext = {
  scope, conversationId: "fixture", actor: { userId: scope.userId, email: null },
  permissions: ["assistant.internal_staff"], correlationId: "fixture-render", goal: "Read vendor specs",
  context: { contextVersion: "v1", route: "/", pageTitle: "Workspace", selectedRecordIds: [], activeFilters: [], capturedAt: "2026-12-10T00:00:00.000Z", unsavedChanges: false },
  staffSuppliedUrls: [url],
};
const httpRead = {
  step: 1, toolName: "web.open", gatewayToolName: "web.open", status: "succeeded" as const,
  result: { status: "succeeded" as const, data: { url, contentType: "text/html", text: "Vendor film" } },
};

afterEach(() => { jest.restoreAllMocks(); });

test("renderer is available only to DEV and only after a real same-turn static HTML read", async () => {
  const secret = "renderer-fixture-secret-0123456789012345";
  jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "production", APP_PUBLIC_WEB_ORIGIN: "https://www.printershero.com",
    PUBLIC_WEB_RENDERER_URL: "https://renderer.test/render", PUBLIC_WEB_RENDERER_TOKEN: secret });
  const gateway = createCleanCapabilityGateway({ vision: false });
  const call = (ctx: AssistantOperatorTrustedContext, target = url) =>
    gateway.execute({ toolName: "web.render", arguments: { url: target }, context: ctx });
  expect(gateway.catalog(context).some(tool => tool.name === "web.render")).toBe(false);
  expect((await call({ ...context, analysisObservations: [httpRead] })).status).toBe("rejected");

  process.env.APP_PUBLIC_WEB_ORIGIN = "https://dev.printershero.com";
  const file = "https://vendor.test/specs.pdf";
  const send = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
    url, html: '<title>Vendor film</title><table><tr><th>Length</th><td>150 ft</td></tr></table><a href="/specs.pdf">Technical data sheet</a>',
    metrics: {milliseconds: 1000,requests: 3,denied: 1,downloadedBytes: 2000},
  }), { status: 200 }));
  expect(gateway.catalog(context).some(tool => tool.name === "web.render")).toBe(true);
  expect((await call(context)).status).toBe("rejected");
  expect((await call({ ...context, analysisObservations: [httpRead] }, url + "?variant=3")).status).toBe("rejected");
  expect((await call({ ...context, actor:{userId:"other",email:null}, analysisObservations: [httpRead] })).status).toBe("permission_denied");
  expect(send).not.toHaveBeenCalled();
  const result = await call({ ...context, analysisObservations: [httpRead] });
  expect(result).toMatchObject({ status: "succeeded", result: { data: { reader:"chromium", tableRows:[["Length","150 ft"]], documentLinks:[{url:file}] } } });
  const observed = { ...result, step: 2, gatewayToolName:"web.render" };
  expect(canOpenPublicUrl(file,{...context, analysisObservations:[httpRead, observed]})).toBe(true);
  expect((await call({ ...context, analysisObservations: [httpRead, observed] })).status).toBe("rejected");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ body:JSON.stringify({url}), redirect:"error",
    headers:expect.objectContaining({"X-PH-Render-Proof":expect.stringMatching(/^[0-9a-f]{64}$/)}) });
  expect(JSON.stringify(send.mock.calls[0])).not.toContain(secret);
});

test.each([
  {url, resource:"document", method:"GET", allowed:true},
  {url:"https://vendor.test/api/product", resource:"xhr", method:"GET", allowed:true},
  {url:"https://vendor.test/api/product", resource:"xhr", method:"POST", allowed:false},
  {url:"https://vendor.test/other", resource:"document", method:"GET", allowed:false},
  {url:"https://vendor.test/app.js", resource:"script", method:"GET", allowed:true},
  {url:"https://vendor.test/api?token=secret", resource:"fetch", method:"GET", allowed:false},
  {url:"https://tracker.test/app.js", resource:"script", method:"GET", allowed:false},
  {url:"http://169.254.169.254/metadata", resource:"fetch", method:"GET", allowed:false},
  {url:"https://user:password@vendor.test/app.js", resource:"script", method:"GET", allowed:false},
])("screens $method $resource $url independently of Chromium", ({url:target, resource, method, allowed}) => {
  expect(allowBrowserRequest({kind:"request",id:1,url:target,resource,method}, new URL(url))).toBe(allowed);
});
