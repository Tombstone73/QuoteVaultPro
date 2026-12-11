import { startFixture } from "../local-inbound-workflow/server.mjs";
const port = Number(process.env.WRAP_PREVIEW_PORT ?? 4194);
export const previewOrigin = "http://127.0.0.1:" + port;
export function startWrapPreview() {
  return startFixture(port, "/e2e/local-wrap-nesting/fixture.tsx");
}
if (process.argv[1] === import.meta.filename) {
  await startWrapPreview();
  console.log("Wrap nest preview: " + previewOrigin + "/quotes/21224");
}
