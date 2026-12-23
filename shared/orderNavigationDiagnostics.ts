import { z } from "zod";

// Only fixed categories and small counters can cross the browser diagnostic boundary.
const route = z.enum(["/orders", "/orders/:id", "/quotes", "/quotes/:id", "/customers", "/customers/:id", "other"]);
const event = z.object({
  ms: z.number().int().min(0).max(120000),
  phase: z.enum(["start", "written", "reading", "refreshed", "refresh-failed", "failed", "settled",
    "retry-read", "pointer", "keyboard", "click", "tab-handler", "navigate", "guard", "allowed",
    "blocked", "route", "after", "hide"]),
  control: z.enum(["tab", "sidebar", "button", "dialog", "other"]).optional(),
  targetTab: z.number().int().min(0).max(999).optional(),
  selectedTab: z.number().int().min(-1).max(999),
  path: route,
  dialog: z.enum(["none", "hidden", "visible"]),
  pointerLock: z.boolean(),
  inert: z.boolean(),
  dirty: z.boolean(),
}).strict();

export const orderNavigationBatch = z.object({
  correlationId: z.string().uuid(),
  build: z.string().regex(/^(?:[a-f0-9]{7,40}|index-[\w-]{6,24}|local)$/),
  operation: z.enum(["line-save", "artwork-picker", "artwork-drop"]),
  startedAt: z.number().int().positive().safe(),
  events: z.array(event).min(1).max(32),
}).strict();
export type OrderNavigationBatch = z.infer<typeof orderNavigationBatch>;
