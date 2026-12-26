import { describe, expect, test } from "@jest/globals";
import { readFile } from "node:fs/promises";
import path from "node:path";

async function source(file: string) {
  return readFile(path.resolve(process.cwd(), file), "utf8");
}

describe("Order Complete Production canonical workflow contract", () => {
  test("delegates production completion to the canonical job workflow", async () => {
    const route = await source("server/routes/orders.routes.ts");
    const jobsRoute = await source("server/routes/productionJobs.routes.ts");
    const completion = await source("server/services/productionJobCompletion.ts");

    expect(completion).toContain("export async function completeProductionJobWorkflow");
    expect(jobsRoute).toContain('from "../services/productionJobCompletion"');
    expect(jobsRoute).not.toContain("export async function completeProductionJobWorkflow");
    expect(route).toContain("await completeProductionJobWorkflow(tx");
    expect(route).toContain('skipProduction: "auto"');
    expect(route).not.toContain("order_complete_production_auto_mark");
  });

  test("uses a confirmed prerequisite bypass without fabricating normal completion", async () => {
    const route = await source("server/routes/orders.routes.ts");
    const completion = await source("server/services/productionJobCompletion.ts");
    const boundary = await source("server/services/orderProductionOverrideBoundary.ts");

    expect(route).toContain('!== "fulfillment"');
    expect(route).toContain("PRODUCTION_RUN_OUTCOME_REQUIRED");
    expect(route).toContain("PRODUCTION_BYPASS_CONFIRMATION_REQUIRED");
    expect(route).toContain("confirmBypass");
    expect(route).toContain("bypassOrderProductionPrerequisites");
    expect(boundary).toContain('status: "void"');
    expect(boundary).toContain("production_prerequisites_bypassed");
    expect(boundary).toContain("ORDER_PRODUCTION_PREREQUISITES_BYPASSED");
    expect(completion).toContain("manualOverride");
    expect(completion).toContain("materialsConsumed: !manualOverride");
  });

  test("keeps fulfillment and structural ownership safety intact", async () => {
    const route = await source("server/routes/orders.routes.ts");

    expect(route).toContain('!== "fulfillment"');
    expect(route).toContain("PRODUCTION_RUN_OUTCOME_REQUIRED");
    expect(route).toContain("PRODUCTION_OWNERSHIP_CONFLICT");
    expect(route).toContain("markOrderReadyForFulfillmentIfProductionComplete");
  });
});
