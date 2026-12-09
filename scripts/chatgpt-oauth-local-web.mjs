import express from "express";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer as createViteServer } from "vite";

const vite = await createViteServer({
  configFile: resolve("vite.config.ts"),
  server: { middlewareMode: true },
  appType: "custom",
});
const app = express();
app.get("/oauth-handoff-test.html", async (req, res) => {
  try {
    const html = await readFile(resolve("client/oauth-handoff-test.html"), "utf8");
    res.status(200).type("html").end(await vite.transformIndexHtml(req.originalUrl, html));
  } catch (error) {
    vite.ssrFixStacktrace(error);
    res.status(500).end("Local browser fixture failed");
  }
});
app.use(vite.middlewares);
app.use(async (req, res) => {
  try {
    const html = await readFile(resolve("client/index.html"), "utf8");
    res.status(200).type("html").end(await vite.transformIndexHtml(req.originalUrl, html));
  } catch (error) {
    vite.ssrFixStacktrace(error);
    res.status(500).end("Local browser fixture failed");
  }
});
const server = app.listen(5177, "127.0.0.1");
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  server.close();
  void vite.close();
});
