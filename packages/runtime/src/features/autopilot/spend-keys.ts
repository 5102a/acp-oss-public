import { createHash } from "node:crypto";

/**
 * The spend key of one GraphJob's model call (a SOP stage producer job). The Runtime's job admission counts the call under this key; a drama stage whose turn was refused as busy (nothing was
 * sent) gives the same key back. One function, so the two cannot drift.
 */
export function sopJobSpendKey(jobIdempotencyKey: string): string {
  return `sopjob-${createHash("sha256").update(jobIdempotencyKey).digest("hex").slice(0, 16)}`;
}
