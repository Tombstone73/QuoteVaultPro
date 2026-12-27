import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { loopMounts } from "../../../../scripts/coverage/loop-mounts.mjs";

test("the staff inventory can resolve each authenticated Carton Studio transport", async () => {
  const source = (file) =>
    ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
  const scope = source("server/modules/cartonStudio/routes.ts").statements.find(
    (node) => node.name?.text === "registerCartonStudio",
  );
  const { sites, issues } = loopMounts(scope, "app", source);
  assert.deepEqual(issues, []);
  process.env.DATABASE_URL = "postgresql://localhost:1/unreachable_test";
  const { cartonOperations } = await import("../operations.ts");
  const operations = cartonOperations();
  assert.ok(sites.length > 0);
  assert.equal(new Set(operations.map((op) => op.id)).size, operations.length);
  const key = ({ method, path }) => method + " " + path;
  assert.deepEqual(
    sites.map(key).sort(),
    operations.flatMap((op) => op.transports.map(key)).sort(),
  );
  const { normalRegistration } = await import(
    "../../../../scripts/coverage/check-staff-surface.mjs"
  );
  const { runtimeSites } = normalRegistration();
  for (const site of sites) {
    assert.deepEqual(site.guards, ["isAuthenticated", "tenantContext"]);
    const attached = runtimeSites.filter(
      (row) => row.at === site.allocation && row.transport === key(site),
    );
    assert.equal(attached.length, 1, key(site));
    assert.equal(attached[0].stack.length, site.guards.length + 1, key(site));
  }
});
