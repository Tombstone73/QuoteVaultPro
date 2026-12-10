import { afterEach, describe, expect, jest, test } from "@jest/globals";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { PDFDocument } from "pdf-lib";

const httpsRequest = jest.fn();
jest.unstable_mockModule("node:https", () => ({ request: httpsRequest }));
const { PublicWebResearchClient, createPublicWebResearchTools, canOpenPublicUrl, containsHighRiskEgress, pinnedPublicLookup, availablePublicWebResearchTools } = await import("../services/assistant/publicWebResearch");

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const context: any = { scope: { organizationId: "org_a", userId: "user_a" }, actor: { userId: "user_a", email: null }, permissions: ["assistant.internal_staff"], context: {}, correlationId: "c", goal: "research" };

describe("public web research boundary", () => {
  test.each([{statusCode:401,reason:'requires authentication'},{statusCode:403,reason:'denied unauthenticated access'}])('reports the actual HTTP $statusCode access limitation', async ({statusCode, reason}) => {
    const client = new PublicWebResearchClient(publicLookup, async () => ({statusCode,headers:{},body:Buffer.alloc(0)}));
    await expect(client.open('https://public.test/product')).rejects.toThrow(reason);
  });

  test('recognizes a returned sign-in screen while preserving public product content with a login widget', async () => {
    const read = (title:string) => new PublicWebResearchClient(publicLookup, async () => ({statusCode:200,headers:{'content-type':'text/html'},
      body:Buffer.from('<title>'+title+'</title><input type="password"><p>Public specifications</p>')})).open('https://public.test/product');
    await expect(read('Sign In | Supplier')).rejects.toThrow('sign-in page');
    await expect(read('Window film')).resolves.toMatchObject({title:'Window film',text:expect.stringContaining('Public specifications')});
  });
  test("advertises the actual required inputs for independent URL reading and public search", () => {
    const [search, open] = createPublicWebResearchTools();
    expect(open.inputSchema).toMatchObject({ required: ["url"], properties: { url: { maxLength: 2000 } }, additionalProperties: false });
    expect(search.inputSchema).toMatchObject({ required: ["query"], properties: { query: { maxLength: 300 }, limit: { maximum: 8 } }, additionalProperties: false });
  });
  test.each(["93.184.216.34", "2606:4700:4700::1111"])("DNS pinning handles Node single/all lookup contracts without resolving again: %s", address => {
    const lookup = pinnedPublicLookup(address);
    const callback = jest.fn();
    lookup("ignored.example", { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [{ address, family: address.includes(":") ? 6 : 4 }]);
    lookup("ignored.example", { all: false }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, address, address.includes(":") ? 6 : 4);
  });
  test.each(["http://localhost/", "http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:c0a8:1]/", "http://[ff02::1]/", "file:///etc/passwd", "https://user:pass@example.com/"])('blocks unsafe destinations: %s', async (url) => {
    const client = new PublicWebResearchClient(publicLookup, async () => { throw new Error("must not request"); });
    await expect(client.open(url)).rejects.toThrow("Unsafe public web destination");
  });

  test("revalidates redirect destinations before making a second request", async () => {
    let calls = 0;
    const client = new PublicWebResearchClient(async (host) => host === "private.test" ? [{ address: "10.0.0.1", family: 4 }] : await publicLookup(), async () => {
      calls += 1; return { statusCode: 302, headers: { location: "http://private.test/" }, body: Buffer.alloc(0) };
    });
    await expect(client.open("https://public.test/")).rejects.toThrow("Unsafe public web destination");
    expect(calls).toBe(1);
  });

  test("enforces redirect and content-type limits", async () => {
    const redirects = new PublicWebResearchClient(publicLookup, async () => ({ statusCode: 302, headers: { location: "https://public.test/again" }, body: Buffer.alloc(0) }));
    await expect(redirects.open("https://public.test/")).rejects.toThrow("redirect limit");
    const unsupported = new PublicWebResearchClient(publicLookup, async () => ({ statusCode: 200, headers: { "content-type": "image/png" }, body: Buffer.alloc(1) }));
    await expect(unsupported.open("https://public.test/")).rejects.toThrow("content type");
  });

  test("returns bounded extracted text from a public page", async () => {
    const client = new PublicWebResearchClient(publicLookup, async () => ({ statusCode: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<title>Example</title><script>secret()</script><h1>Hello</h1>") }));
    await expect(client.open("https://example.test/")).resolves.toMatchObject({ domain: "example.test", title: "Example", text: "Example Hello", truncated: false });
  });

  test.each([
    ["market.test", "Desktop Label Printer", "Offer: $49.95", "script"],
    ["observatory.test", "Field Bulletin", "Rainfall: 12 mm", "style"],
  ])("keeps evidence and stops an oversized HTML stream from %s", async (host, title, evidence, hiddenTag) => {
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "text/html" } });
    const events = new EventEmitter();
    const request = Object.assign(events, {
      setTimeout: jest.fn(),
      destroy: (error?: Error) => { response.destroy(); if (error) events.emit("error", error); },
      end: () => {
        response.write(`<title>${title}</title>`.padEnd(999_900));
        response.write(`<p>${evidence}</p><${hiddenTag}>` + "hidden".repeat(100) + `</${hiddenTag}><p>Outside the byte budget</p>`);
        // No EOF: the reader must release the connection itself.
      },
    });
    httpsRequest.mockImplementationOnce((_url, _options, receive: any) => { receive(response); return request; });
    await expect(new PublicWebResearchClient(publicLookup).open(`https://${host}/`)).resolves.toMatchObject({
      domain: host, title, text: `${title} ${evidence}`, truncated: true,
    });
    expect(response.destroyed).toBe(true);
    expect(request.setTimeout).toHaveBeenCalledWith(8_000, expect.any(Function));
  });

  test("retains table rows, collapsed sections, product metadata and document links without executing page scripts", async () => {
    const html = '<title>Fixture film &amp; liner</title><meta name=keywords content="FK-14, reflective film">' +
      '<script type="application/ld+json">{"@graph":[{"@type":"ProductGroup","name":"Fixture film","hasVariant":' +
      '[{"@type":"Product","sku":"FK-14","width":{"value":24,"unitText":"in"},"additionalProperty":[{"name":"Roll length","value":75,"unitText":"ft"}]}]}]}</script>' +
      '<script>window.product = {"sku":"must not execute"};</script><details><summary>Specifications</summary>' +
      '<table><tr><th>Adhesive</th><td>Clear &amp; removable</td></tr></table><p>Indoor rating</p></details>' +
      '<a href="/assets/specification.PDF?revision=2&amp;lang=en">Technical data sheet</a>' +
      '<a href="file:///secret.pdf">Unsafe sheet</a><a href="https://user:pass@vendor.test/secret.pdf">Private sheet</a>';
    const send = jest.fn(async () => ({statusCode: 200, headers: {"content-type":"text/html"}, body: Buffer.from(html)}));
    const page = await new PublicWebResearchClient(publicLookup, send).open("https://vendor.test/products/film");
    expect(page).toMatchObject({title:"Fixture film & liner", metadata:{keywords:"FK-14, reflective film",keywordScope:"catalog_lookup_only"},
      tableRows:[["Adhesive","Clear & removable"]],
      structuredProducts:[{type:"ProductGroup",name:"Fixture film"},{type:"Product",sku:"FK-14",width:{value:24,unit:"in"},additionalProperty:[{name:"Roll length",value:75,unit:"ft"}]}],
      documentLinks:[{label:"Technical data sheet",url:"https://vendor.test/assets/specification.PDF?revision=2&lang=en"}]});
    expect(page.text).toContain("Indoor rating");
    expect(page.text).not.toContain("window.product");
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("reads a public text PDF with the shared extractor and reports invalid documents and page limits", async () => {
    const pdf = await PDFDocument.create();
    const sheet = pdf.addPage();
    sheet.drawText("Fixture-24", {x:25,y:700,size:12});
    sheet.drawText("Fixture-48", {x:25,y:680,size:12});
    sheet.drawText("24 in x 75 ft.", {x:175,y:700,size:12});
    sheet.drawText("48 in x 100 ft.", {x:175,y:680,size:12});
    const request = jest.fn(async () => ({statusCode: 200, headers: {"content-type":"application/pdf"}, body: Buffer.from(await pdf.save())}));
    const reader = new PublicWebResearchClient(publicLookup, request);
    const url = "https://vendor.test/assets/sheet.pdf";
    await expect(reader.open(url)).resolves.toMatchObject({contentType:"application/pdf",pageCount:1,text:expect.stringContaining("Fixture-24 | 24 in x 75 ft.\nFixture-48 | 48 in x 100 ft.")});
    request.mockResolvedValueOnce({statusCode:200,headers:{"content-type":"application/pdf"},body:Buffer.from("<html>Not a PDF</html>")});
    await expect(reader.open(url)).rejects.toThrow("valid PDF");
    request.mockResolvedValueOnce({statusCode:200,headers:{"content-type":"application/pdf"},body:Buffer.alloc(2_000_001)});
    await expect(reader.open(url)).rejects.toThrow("too large");
    for (let page = 0; page < 8; page++) pdf.addPage();
    await expect(reader.open(url)).rejects.toThrow("more than 8 pages");
  });

  test("a discovered PDF still cannot reach a private DNS address or redirect with private PH data", async () => {
    const request = jest.fn(async () => ({statusCode: 302, headers: {location:"https://public.test/technical.pdf?contact=buyer%40example.com"}, body: Buffer.alloc(0)}));
    const lookup = async (host:string) => host === "internal-address.test" ? [{address:"10.0.0.5",family:4}] : publicLookup();
    const [,open] = createPublicWebResearchTools(new PublicWebResearchClient(lookup,request));
    expect(await open.execute({arguments:{url:"https://internal-address.test/technical.pdf"},context})).toMatchObject({status:"rejected",warning:"Unsafe public web destination."});
    expect(request).not.toHaveBeenCalled();
    expect(await open.execute({arguments:{url:"https://public.test/technical.pdf"},context})).toMatchObject({status:"rejected",warning:expect.stringContaining("private data")});
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("search tool never accepts obvious private egress payloads and open is a semantic observation", async () => {
    const [search, open] = createPublicWebResearchTools(new PublicWebResearchClient(publicLookup, async () => ({ statusCode: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("Public facts") })));
    await expect(search.execute({ arguments: { query: "customer@example.com invoices" }, context })).resolves.toMatchObject({ status: "rejected" });
    await expect(open.execute({ arguments: { url: "https://example.test/" }, context })).resolves.toMatchObject({ status: "succeeded", result: { data: { sourceType: "public_web", text: "Public facts" } } });
  });
  test.each(["customer", "contact", "invoice"])("keeps investigation %s labels out of external research", async type => {
    const scoped = { ...context, analysisObservations: [{ toolName: "investigation.search", data: { matches: [{ resource: { type, label: "Synthetic Private Identity" } }] } }] };
    for (const [tool, args] of [[0, { query: "Synthetic Private Identity" }], [1, { url: "https://example.test/Synthetic%20Private%20Identity" }]] as const) {
      expect((await createPublicWebResearchTools()[tool].execute({ arguments: args, context: scoped })).status).toBe("rejected");
    }
  });
});


describe("research egress and source provenance", () => {
  test("only a successful gateway search in the current turn can authorize its result URL", () => {
    const url = 'https://example.test/film';
    const observation = { toolName:'web.search', gatewayToolName:'web.search', status:'succeeded', result:{ data:{ results:[{url}] } } };
    expect(canOpenPublicUrl(url, context)).toBe(false);
    expect(canOpenPublicUrl(url, {...context, analysisObservations:[{...observation,gatewayToolName:'application.dispatch'}]})).toBe(false);
    expect(canOpenPublicUrl(url, {...context, analysisObservations:[{...observation,status:'failed'}]})).toBe(false);
    expect(canOpenPublicUrl(url+'#specs', {...context, analysisObservations:[observation]})).toBe(true);
    expect(canOpenPublicUrl(url+'?other=1', {...context, analysisObservations:[observation]})).toBe(false);
  });
  test("only document links from a successful public read in the same turn grant another read", () => {
    const url = 'https://cdn.test/technical.pdf';
    const read = {toolName:'web.open',gatewayToolName:'web.open',status:'succeeded',result:{data:{documentLinks:[{label:'Technical sheet',url}]}}};
    expect(canOpenPublicUrl(url,context)).toBe(false);
    expect(canOpenPublicUrl(url,{...context,analysisObservations:[read]})).toBe(true);
    expect(canOpenPublicUrl(url+'?other=1',{...context,analysisObservations:[read]})).toBe(false);
    expect(canOpenPublicUrl(url,{...context,analysisObservations:[{...read,status:'rejected'}]})).toBe(false);
    expect(canOpenPublicUrl(url,{...context,analysisObservations:[{...read,gatewayToolName:'application.dispatch'}]})).toBe(false);
  });
  const fetchOriginal = global.fetch;
  const keyOriginal = process.env.PUBLIC_WEB_SEARCH_API_KEY;
  afterEach(() => { global.fetch = fetchOriginal; if (keyOriginal === undefined) delete process.env.PUBLIC_WEB_SEARCH_API_KEY; else process.env.PUBLIC_WEB_SEARCH_API_KEY = keyOriginal; });
  test("a missing search subscription cannot hide the existing public URL reader", async () => {
    delete process.env.PUBLIC_WEB_SEARCH_API_KEY;
    const client = new PublicWebResearchClient(publicLookup, async () => ({ statusCode: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("Public documentation") }));
    const tools = availablePublicWebResearchTools(client);
    expect(tools.map(tool => tool.name)).toEqual(["web.open"]);
    expect(await tools[0].execute({ arguments: { url: "https://example.test/docs" }, context })).toMatchObject({ status: "succeeded", result: { data: { text: "Public documentation", retrievedAt: expect.any(String), access: "public_unauthenticated" } } });
    expect((await tools[0].execute({ arguments: { url: "https://example.test/docs" }, context: { ...context, permissions: [] } })).status).toBe("permission_denied");
    process.env.PUBLIC_WEB_SEARCH_API_KEY = "fixture-search-key";
    expect(availablePublicWebResearchTools(client).map(tool => tool.name)).toEqual(["web.search", "web.open"]);
  });
  test("rejects private customer and pricing facts from trusted internal observations", async () => {
    const privateContext = { ...context, analysisObservations: [{ toolName: "products.get_pricing", result: { data: { basePriceCents: 400, margin: 0.6 } } }, { toolName: "customers.get_summary", result: { data: { customerName: "Private Company" } } }] };
    expect(containsHighRiskEgress("banner $4 per sqft", privateContext)).toBe(true);
    expect(containsHighRiskEgress("banner $4.00 per sqft", privateContext)).toBe(true);
    expect(containsHighRiskEgress("banner 60%", privateContext)).toBe(true);
    expect(containsHighRiskEgress("contact buyer%40example.com")).toBe(true);
    expect(containsHighRiskEgress("Private Company banner order", privateContext)).toBe(true);
    expect(containsHighRiskEgress("banner vinyl 24 x 36 public price", privateContext)).toBe(false);
    const [search, open] = createPublicWebResearchTools();
    expect((await search.execute({ arguments: { query: "Private Company banner order" }, context: privateContext })).status).toBe("rejected");
    expect((await open.execute({ arguments: { url: "https://example.test/?customer=Private%20Company" }, context: privateContext })).status).toBe("rejected");
  });
  test("configured public search returns actual sources, access classification and retrieval time", async () => {
    process.env.PUBLIC_WEB_SEARCH_API_KEY = "fixture-key";
    const fetchMock = jest.fn(async (_url: unknown, _init?: unknown) => ({ ok: true, json: async () => ({ web: { results: [{ title: "Public banner prices", url: "https://example.test/pricing", description: "Listed pricing; login required for contract rates." }] } }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const [search] = createPublicWebResearchTools();
    const outcome = await search.execute({ arguments: { query: "banner competitor public pricing" }, context });
    expect(outcome).toMatchObject({ status: "succeeded", result: { data: { sourceType: "public_web", access: "public_unauthenticated", retrievedAt: expect.any(String), results: [{ url: "https://example.test/pricing", title: "Public banner prices" }] } } });
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("Private Company");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });
  test.each([{status:401, detail:'credentials'}, {status:429, detail:'usage limit'}])('describes public search provider HTTP $status without exposing its response', async ({status, detail}) => {
    process.env.PUBLIC_WEB_SEARCH_API_KEY = 'fixture-key';
    global.fetch = jest.fn<typeof fetch>().mockResolvedValue(new Response('private provider error body', {status}));
    const [search] = createPublicWebResearchTools();
    const result = await search.execute({arguments:{query:'Aster HX-17 specifications'}, context});
    expect(result).toMatchObject({status:'failed', warning:expect.stringContaining(detail)});
    expect(JSON.stringify(result)).not.toContain('private provider error body');
  });

  test("public research still requires an authorized tenant staff context", async () => {
    for (const tool of createPublicWebResearchTools()) expect((await tool.execute({ arguments: {}, context: { ...context, permissions: [] } })).status).toBe("permission_denied");
  });
});
