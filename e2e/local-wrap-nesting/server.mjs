import { startFixture } from "../local-inbound-workflow/server.mjs";
export const previewOrigin = "http://127.0.0.1:4194";
export function startWrapPreview() {
  return startFixture(4194, "/e2e/local-wrap-nesting/fixture.tsx");
}
if (process.argv[1] === import.meta.filename) {
  await startWrapPreview();
  console.log("Wrap nest preview: " + previewOrigin + "/quotes/21224");
}
