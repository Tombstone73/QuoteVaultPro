import { readFile } from "node:fs/promises";
import path from "node:path";
import { renderOperatorIndexMarkdown } from "../services/assistant/operatorIndex";

describe("Operator Index", () => {
  it("keeps the checked-in Operator Index report generated", async () => {
    const report = await readFile(path.resolve(process.cwd(), "docs/architecture/ai-operator-index.md"), "utf8");
    expect(report.replace(/\r\n/g, "\n")).toBe(renderOperatorIndexMarkdown());
  });
});
