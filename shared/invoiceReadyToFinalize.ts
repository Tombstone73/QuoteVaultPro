/** Invoice workspace's Ready to Finalize preset: complete, fulfillment complete or closed
 * and no successful original customer invoice send. */
export const READY_TO_FINALIZE_JOB_STATUSES = ["job_complete", "fulfillment_complete", "closed"] as const;
export const READY_TO_FINALIZE_SEND_STATUS = "never_sent" as const;
