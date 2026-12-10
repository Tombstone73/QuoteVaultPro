import { afterEach, expect, jest, test } from "@jest/globals";
import { allowBrowserRequest } from "../../scripts/qa/public-web-renderer/broker";
import { createCleanCapabilityGateway } from "../services/assistant/cleanCapabilityGateway";
import { PublicWebResearchClient, canOpenPublicUrl } from "../services/assistant/publicWebResearch";
import { publicWebRendererAvailability, readRenderedPublicPage } from "../services/assistant/publicWebRenderTrial";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

const url = "https://vendor.test/film";
const brokerHeaders = { "x-ph-render-service": "1" };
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
  expect(await call({ ...context, analysisObservations: [httpRead] })).toMatchObject({ status:"failed", failureCode:"renderer_unconfigured" });

  process.env.APP_PUBLIC_WEB_ORIGIN = "https://dev.printershero.com";
  const file = "https://vendor.test/specs.pdf";
  jest.spyOn(PublicWebResearchClient.prototype, "open").mockResolvedValue({url,domain:"vendor.test",contentType:"text/html",title:"Vendor film",text:"Vendor film",truncated:false,redirects:0});
  const send = jest.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null,{status:204,headers:brokerHeaders}))
    .mockResolvedValueOnce(new Response(JSON.stringify({
    url, html: '<title>Vendor film</title><table><tr><th>Length</th><td>150 ft</td></tr></table><a href="/specs.pdf">Technical data sheet</a>',
    metrics: {milliseconds: 1000,requests: 3,denied: 1,downloadedBytes: 2000},
  }), { status: 200, headers:brokerHeaders }));
  expect(gateway.catalog(context).some(tool => tool.name === "web.render")).toBe(false);
  expect((await call(context)).status).toBe("rejected");
  expect((await call({ ...context, analysisObservations: [httpRead] }, url + "?variant=3")).status).toBe("rejected");
  expect((await call({ ...context, actor:{userId:"other",email:null}, analysisObservations: [httpRead] })).status).toBe("permission_denied");
  expect(send).not.toHaveBeenCalled();
  const open = await gateway.execute({toolName:"web.open",arguments:{url},context});
  expect(open).toMatchObject({status:"succeeded",result:{data:{rendererAvailability:"ready"}}});
  const checkedContext = {...context,analysisObservations:[{...open,step:1,gatewayToolName:"web.open"}]};
  expect(gateway.catalog(checkedContext).some(tool=>tool.name==="web.render")).toBe(true);
  const result = await call(checkedContext);
  expect(result).toMatchObject({ status: "succeeded", result: { data: { reader:"chromium", tableRows:[["Length","150 ft"]], documentLinks:[{url:file}] } } });
  const observed = { ...result, step: 2, gatewayToolName:"web.render" };
  expect(canOpenPublicUrl(file,{...context, analysisObservations:[httpRead, observed]})).toBe(true);
  expect((await call({ ...context, analysisObservations: [httpRead, observed] })).status).toBe("rejected");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]?.[1]).toMatchObject({body:JSON.stringify({ready:true})});
  expect(send.mock.calls[1]?.[1]).toMatchObject({ body:JSON.stringify({url}), redirect:"error",
    headers:expect.objectContaining({"X-PH-Render-Proof":expect.stringMatching(/^[0-9a-f]{64}$/)}) });
  expect(JSON.stringify(send.mock.calls)).not.toContain(secret);
  expect(gateway.catalog({...checkedContext,analysisObservations:[...checkedContext.analysisObservations,observed]}).some(tool=>tool.name==="web.render")).toBe(false);
});

test("dead relay is omitted from the tool catalog and a repeated HTML read shares the failed probe", async () => {
  jest.replaceProperty(process, "env", {...process.env, NODE_ENV:"production", APP_PUBLIC_WEB_ORIGIN:"https://dev.printershero.com",
    PUBLIC_WEB_RENDERER_URL:"https://gone.test/render", PUBLIC_WEB_RENDERER_TOKEN:"renderer-fixture-secret-0123456789012345"});
  jest.spyOn(PublicWebResearchClient.prototype, "open").mockResolvedValue({url,domain:"vendor.test",contentType:"text/html",title:"Vendor film",text:"Vendor film",truncated:false,redirects:0});
  const send = jest.spyOn(globalThis,"fetch").mockResolvedValueOnce(new Response("tunnel unavailable",{status:530}));
  const gateway = createCleanCapabilityGateway({vision:false});
  for (const conversationId of ["first","retry"]) {
    const ctx = {...context,conversationId};
    const open = await gateway.execute({toolName:"web.open",arguments:{url},context:ctx});
    expect(open).toMatchObject({status:"succeeded",result:{data:{rendererAvailability:"unreachable"}}});
    expect(gateway.catalog({...ctx,analysisObservations:[{...open,step:1,gatewayToolName:"web.open"}]}).some(tool=>tool.name==="web.render")).toBe(false);
  }
  expect(send).toHaveBeenCalledTimes(1);
});

test.each([
  {status:401,code:"renderer_authentication_failed"},
  {status:422,code:"renderer_page_unavailable"},
  {status:503,code:"renderer_service_unavailable"},
])("distinguishes broker HTTP $status from an unreachable relay", async ({status,code}) => {
  jest.replaceProperty(process,"env",{...process.env,NODE_ENV:"production",APP_PUBLIC_WEB_ORIGIN:"https://dev.printershero.com",
    PUBLIC_WEB_RENDERER_URL:"https://broker-"+status+".test/render",PUBLIC_WEB_RENDERER_TOKEN:"renderer-fixture-secret-0123456789012345"});
  jest.spyOn(globalThis,"fetch").mockResolvedValueOnce(new Response(null,{status:204,headers:brokerHeaders}))
    .mockResolvedValueOnce(new Response(null,{status,headers:brokerHeaders}));
  await expect(publicWebRendererAvailability()).resolves.toBe("ready");
  await expect(readRenderedPublicPage(url)).rejects.toMatchObject({code});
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
