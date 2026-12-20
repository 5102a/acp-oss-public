import { z } from "zod";
import { AutopilotTimestamp } from "./common.ts";
import { AutopilotProductionId } from "./production.ts";

/**
 * The append-only journal of a production (table autopilot_events): state changes, job starts and results, retries with their next time, alerts. The page and `acp autopilot events` read it
 * with a cursor: `after` is the last `seq` the reader saw.
 */
export const AUTOPILOT_EVENTS_DEFAULT_LIMIT = 100;
export const AUTOPILOT_EVENTS_MAX_LIMIT = 500;

export const AutopilotEvent = z.object({
  seq: z.number().int().min(1),
  production_id: AutopilotProductionId,
  /** A dotted name such as `production.state`, `job.started`, `job.passed`, `job.retry`, `alert`. */
  type: z.string().min(1).max(80),
  data: z.record(z.string(), z.unknown()),
  created_at: AutopilotTimestamp,
}).strict();
export type AutopilotEvent = z.infer<typeof AutopilotEvent>;

export const AutopilotEventsQuery = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(AUTOPILOT_EVENTS_MAX_LIMIT).optional(),
}).strict();
export type AutopilotEventsQuery = z.input<typeof AutopilotEventsQuery>;

/** `next_after` is the cursor for the next read (the last seq returned, or `after` when nothing is new). */
export const AutopilotEventPage = z.object({
  production_id: AutopilotProductionId,
  events: z.array(AutopilotEvent),
  next_after: z.number().int().min(0),
  has_more: z.boolean(),
}).strict();
export type AutopilotEventPage = z.infer<typeof AutopilotEventPage>;
