import { z } from "zod";
import { TICKET_FIELD_ORDER, type TicketFieldKey } from "./productionTicket";

const identifier = z.string().regex(/^[\w-]{1,160}$/);
const fieldKeys = new Set<string>(TICKET_FIELD_ORDER);
const row = z.object({
  key: z.string().refine((value): value is TicketFieldKey => fieldKeys.has(value)),
  label: z.string().max(300),
  value: z.string().max(14000),
  format: z.object({
    show: z.boolean(), order: z.number().finite(), labelOverride: z.string().max(300).nullish(),
    fontSize: z.enum(["small", "normal", "large", "xlarge"]),
    fontWeight: z.enum(["normal", "bold"]),
    align: z.enum(["left", "center", "right"]),
    dividerBefore: z.boolean(), dividerAfter: z.boolean(),
  }).strict(),
}).strict();
const thumbnail = z.string().max(85000).regex(/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i);

export const productionTicketSnapshotSchema = z.object({
  reason: z.enum(["standard", "completion", "partial", "reprint"]),
  rows: z.array(row).min(1).max(TICKET_FIELD_ORDER.length),
  reprintCount: z.number().int().nonnegative(),
  artworkSets: z.array(z.object({
    id: z.string().max(256),
    quantity: z.number().int().positive().nullable(),
    artwork: z.array(z.object({
      id: z.string().max(256), fileName: z.string().max(1024), side: z.string().max(64).nullable(),
      thumbnail: thumbnail.optional(),
    }).strict()).max(50),
  }).strict()).max(50),
}).strict().superRefine((snapshot, ctx) => {
  const imageSize = snapshot.artworkSets.reduce((total, set) =>
    total + set.artwork.reduce((size, art) => size + (art.thumbnail?.length ?? 0), 0), 0);
  if (imageSize > 1_500_000) ctx.addIssue({ code: "custom", message: "Artwork exceeds the direct print size limit." });
});

export const productionTicketPrintRequestSchema = z.object({
  requestKey: z.string().uuid(),
  destinationId: identifier,
  ticket: productionTicketSnapshotSchema,
});

export const productionTicketPrintContextSchema = z.object({
  productionJobId: identifier,
  queueName: z.string().min(1),
  fingerprint: z.string().length(64),
  ticket: productionTicketSnapshotSchema,
});

export const claimedProductionTicketSchema = z.object({
  jobId: identifier,
  documentType: z.literal("production_ticket"),
  productionJobId: identifier,
  createdAt: z.string().datetime(),
  ticket: productionTicketSnapshotSchema,
});

export type ProductionTicketSnapshot = z.infer<typeof productionTicketSnapshotSchema>;
export type ProductionTicketPrintRequest = z.infer<typeof productionTicketPrintRequestSchema>;
