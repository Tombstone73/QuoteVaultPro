import { and, eq, inArray } from "drizzle-orm";
import { productionRunMembers, productionRuns } from "@shared/schema";
import { ACTIVE_PRODUCTION_RUN_STATUSES } from "@shared/productionRunLifecycle";
import type { db } from "../db";

type ProductionTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class CanonicalProductionOperationError extends Error {
  constructor(message: string, readonly statusCode = 409, readonly code = "PRODUCTION_OPERATION_BLOCKED") {
    super(message);
  }
}

// Combined Runs retain ownership of their active member jobs across production entry points.
export async function assertStandaloneProductionJob(tx: Pick<ProductionTransaction, 'select'>, organizationId: string, jobId: string) {
  const [member] = await tx.select({ id: productionRunMembers.id }).from(productionRunMembers)
    .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
    .where(and(eq(productionRunMembers.organizationId, organizationId), eq(productionRunMembers.productionJobId, jobId),
      inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]))).limit(1);
  if (member) throw new CanonicalProductionOperationError("Use the Combined Run controls for this job.", 409, "PRODUCTION_ACTIVE_RUN");
}
