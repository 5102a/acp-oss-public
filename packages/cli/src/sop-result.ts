/** SOP command completion is distinct from production/stage acceptance. */
export function sopResultExitCode(result: unknown): number {
  if (!result || typeof result !== "object") return 10;
  const value = result as Record<string, unknown>;
  const status = String(value.status ?? "");
  if (value.schema === 'sop-checkpoint-state-v1') {
    if (status === 'approved') return 0;
    if (status === 'blocked' || status === 'rejected') return 2;
    if (status === 'unknown') return 25;
    return 10;
  }
  if (status === "submission_unknown") return 25;
  if (["prepared", "submitted", "awaiting_validation"].includes(status)) return 24;
  if (status === "validated") {
    const validation = value.validation_state as { status?: string; sop_status?: string } | null | undefined;
    if (validation?.status === "failed" || validation?.sop_status === "blocked") return 2;
    if (validation?.status === "cannot_judge" || validation?.sop_status === "awaiting_human") return 21;
    // Successful code validation is still awaiting explicit review/advance, never an accepted stage.
    return 24;
  }
  if (status === "awaiting_outputs") return 24;
  if (["awaiting_human", "awaiting-human", "awaiting_review", "pending_review"].includes(status)) return 21;
  if (["blocked", "rejected", "invalid", "revise_required", "repair_required"].includes(status)) return 2;
  if (["failed", "error"].includes(status)) return 10;
  // A successful code validation may still report an explicit invalid result.
  if (value.valid === false || value.passed === false) return 2;
  return 0;
}
