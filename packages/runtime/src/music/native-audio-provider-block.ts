/** A Gemini safety block: HTTP 2xx, valid JSON object, NO candidates (absent or an empty array) and a non-empty `promptFeedback.blockReason`.
 * It says nothing about what was sung, so the lyrics step treats it as a technical failure (`provider_response_not_complete`) that one re-observation may retry.
 * Deliberately exact: malformed JSON, candidates present (even with unparsable or empty text), a missing/empty blockReason, a non-2xx status are NOT a block.
 * Dependency-free: the Runtime (new receipts) and the finish CLI (recomputing from the stored response bytes) both use it. */
export const PROVIDER_RESPONSE_BLOCKED = "provider_response_blocked";
/** The technical lyrics reason a block maps to (member of the finish TECHNICAL_LYRICS_REASONS). */
export const PROVIDER_BLOCK_LYRICS_REASON = "provider_response_not_complete";

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** blockReason when `raw` (the parsed provider response) is exactly a safety block, otherwise null. */
export function providerBlockReason(raw: unknown): string | null {
  if (!plain(raw)) return null;
  if (raw.candidates !== undefined && !(Array.isArray(raw.candidates) && raw.candidates.length === 0)) return null;
  if (!plain(raw.promptFeedback)) return null;
  const reason = raw.promptFeedback.blockReason;
  return typeof reason === "string" && reason.trim() ? reason : null;
}

/** Same classification from the stored response bytes plus the receipt's HTTP status (only a 2xx response can be a block). */
export function providerBlockFromBytes(httpStatus: number | null | undefined, bytes: Buffer | Uint8Array | string): string | null {
  if (!Number.isInteger(httpStatus) || (httpStatus as number) < 200 || (httpStatus as number) >= 300) return null;
  try { return providerBlockReason(JSON.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"))); } catch { return null; }
}
