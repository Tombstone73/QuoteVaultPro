import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, userId, organizationId, message] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535 ||
    ![userId, organizationId].every(id => /^[a-f0-9-]{36}$/i.test(id ?? "")) || !message) {
  throw new Error("Expected a disposable loopback Product Builder fixture");
}
const origin="http://127.0.0.1:4245";
const api="http://127.0.0.1:"+port;
const fixture=await startFixture(origin);
const headers={"x-test-session":userId,"x-organization-id":organizationId};
let browser;
try {
  browser=await chromium.launch({channel:"chrome",args:[
    "--no-proxy-server","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]});
  const page=await browser.newPage({viewport:{width:1500,height:1050},serviceWorkers:"block"});
  page.setDefaultTimeout(20000);
  let confirmation;
  await page.route("**/*",async route=>{
    const req=route.request();
    const url=new URL(req.url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==="/api/auth/session")return route.fulfill({
      json:{authenticated:true,user:{id:userId,accountType:"INTERNAL_USER",role:"admin",isAdmin:true}},
    });
    if(url.pathname==="/api/me/orgs")return route.fulfill({
      json:{success:true,data:{orgs:[{id:organizationId,role:"admin",name:"Calculator fixture"}],lastActiveOrgId:organizationId}},
    });
    if(url.pathname.startsWith("/api/assistant/")){
      if(url.pathname.endsWith("/confirmations")&&req.method()==="POST")confirmation={path:url.pathname,data:req.postDataJSON()};
      return route.fulfill({response:await route.fetch({url:api+url.pathname+url.search,headers:{...req.headers(),...headers}})});
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/,socket=>socket.close());
  await page.goto(origin+"/orders",{waitUntil:"domcontentloaded",timeout:90000});
  const open=page.getByRole("button",{name:"Open PrintersHero assistant",exact:true});
  await expect(open).toBeEnabled({timeout:85000});
  await open.click();
  const created=page.waitForResponse(response=>response.request().method()==="POST"&&response.url().endsWith("/api/assistant/conversations"));
  const loaded=page.waitForResponse(response=>response.request().method()==="GET"&&/\/api\/assistant\/conversations\/[a-f0-9-]{36}$/.test(response.url()));
  await page.getByRole("button",{name:"New chat",exact:true}).click();
  expect((await created).status()).toBe(201);
  expect((await loaded).status()).toBe(200);
  const composer=page.getByPlaceholder("Ask about this workspace");
  await composer.fill(message);
  const turnResponse=page.waitForResponse(response=>response.request().method()==="POST"&&response.url().endsWith("/turns"));
  await page.getByRole("button",{name:"Send message",exact:true}).click();
  const turn=await turnResponse;
  expect(turn.status()).toBe(201);
  const review=(await turn.json()).data.message.structuredCards.filter(card=>card.kind==="action_proposal");
  expect(review).toHaveLength(1);
  await expect(page.getByText("Verified pricing checks (9)",{exact:true}).filter({visible:true}).first()).toBeVisible();
  await expect(page.getByText("$42.90",{exact:true}).filter({visible:true}).first()).toBeVisible();
  const go=page.getByRole("button",{name:"GO: Save unpublished product configuration",exact:true});
  await expect(go).toHaveCount(1);
  const saved=page.waitForResponse(response=>response.request().method()==="POST"&&response.url().endsWith("/confirmations"));
  await go.click();
  expect((await saved).status()).toBe(200);
  const retry=await page.request.post(api+confirmation.path,{headers,data:confirmation.data});
  expect(retry.status()).toBe(200);
  console.log("Ordinary composer displayed the one protected review and the calculator totals. GO and the same retry succeeded.");
} finally {
  const stop=setTimeout(()=>process.exit(process.exitCode??1),5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
