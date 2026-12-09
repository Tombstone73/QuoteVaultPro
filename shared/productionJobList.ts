import { z } from "zod";
import { isTerminalProductionStatus } from "./operationalState";

const identifier = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/);
export const productionJobListInputSchema = z.object({
  customerId: identifier.optional(),
  orderId: identifier.optional(),
  orderState: z.string().trim().min(1).max(64).optional(),
  station: z.string().trim().min(1).max(128).optional(),
  status: z.enum(["queued", "in_progress", "paused", "done", "canceled"]).optional(),
  completion: z.enum(["unfinished", "terminal", "all"]).optional(),
  sortBy: z.enum(["newest", "oldest", "due_date", "customer", "priority", "status"]).default("due_date"),
  sortDirection: z.enum(["asc", "desc"]).default("asc"),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(20).default(20),
}).strict().superRefine((input, ctx) => {
  if (input.status && input.completion && input.completion !== "all" &&
      (isTerminalProductionStatus(input.status) !== (input.completion === "terminal"))) {
    ctx.addIssue({code:z.ZodIssueCode.custom,path:["completion"],message:"Completion conflicts with the exact job status."});
  }
});
export type ProductionJobListInput = z.infer<typeof productionJobListInputSchema>;

export const productionJobListResultSchema = z.object({
  jobs: z.array(z.object({
    jobId: identifier, orderId: identifier, orderNumber: z.string(),
    lineItemId: identifier.nullable(), customerId: identifier.nullable(), customerName: z.string().nullable(),
    stationKey: z.string().nullable(), stepKey: z.string().nullable(), status: z.string(),
    orderState: z.string().nullable(), orderStatus: z.string().nullable(),
    dueDate: z.string().nullable(), href: z.string().startsWith("/production/jobs/"),
  }).strict()).max(20),
  totalMatchingJobs: z.number().int().nonnegative(),
  pagination: z.object({page: z.number().int().positive(), pageSize: z.number().int().positive().max(20), totalPages: z.number().int().nonnegative(), hasMore: z.boolean()}).strict(),
  appliedFilters: productionJobListInputSchema,
  coverage: z.literal("native_production_queue_page"),
  limitation: z.string(),
}).strict();
