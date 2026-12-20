/**
 * Read-only reading of the shots an automatic MV run stopped at for a rework (docs/plans/production-autopilot-20261111.md section 8.1, step 5): each shot's ledger says by itself what the shot
 * needs next (`shotNextAction`, the one rule `mv auto` and `mv rework` use), so the autopilot reads the ledgers and never guesses from the marker's message. Nothing here writes.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MVDirectionPlanV2, MVRunState, MVShotLedger, MV_REJECT_REASON_LABELS, mvShotGenerationFrames, shotNextAction, type MvRejectReason } from "@acp/contract";
import type { MvReworkFacts, MvReworkShotFact } from "./facts-types.ts";

const PROMPT_LIMIT = 6_000;
const readJson = (file: string): unknown => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const readText = (file: string): string | null => { try { return existsSync(file) ? readFileSync(file, "utf8") : null; } catch { return null; } };
const reasonLabel = (reason: string): string => (MV_REJECT_REASON_LABELS as Record<string, string>)[reason as MvRejectReason] ?? reason;

/** The prompt the shot's latest attempt was made with: the one a rework wrote for that attempt, else the plan's frozen prompt of the run. */
function latestPrompt(runRoot: string, shotId: string, planVersion: number, attempts: number): string {
  for (let attempt = attempts; attempt >= 1; attempt -= 1) {
    const written = readText(join(runRoot, "shots", shotId, `a${attempt}`, "prompt.txt"));
    if (written !== null) return written.slice(0, PROMPT_LIMIT);
  }
  return (readText(join(runRoot, "shots", shotId, "prompt", `v${planVersion}.txt`)) ?? readText(join(runRoot, "director", "prompts", `${shotId}.txt`)) ?? "").slice(0, PROMPT_LIMIT);
}

/**
 * The shots of the frozen plan that need a rework now, and the cycle number (all attempts of all ledgers). Null when the run's files cannot be read. A shot the user rejected carries their
 * reasons and note; a shot in the final stage is never reworked (the approved sample is the final), exactly as `mv auto` decides.
 */
export function readReworkFacts(runRoot: string | null): MvReworkFacts | null {
  if (!runRoot) return null;
  const state = MVRunState.safeParse(readJson(join(runRoot, "mv-state.json"))), current = readJson(join(runRoot, "plan", "current.json")) as { path?: unknown } | null;
  if (!state.success || typeof current?.path !== "string") return null;
  const plan = MVDirectionPlanV2.safeParse(readJson(join(runRoot, current.path)));
  if (!plan.success) return null;
  const planVersion = state.data.plan?.version ?? 1, shots: MvReworkShotFact[] = [];
  let cycle = 0;
  for (const shot of plan.data.shots) {
    const parsed = MVShotLedger.safeParse(readJson(join(runRoot, "shots", shot.id, "ledger.json")));
    if (!parsed.success) continue;
    const ledger = parsed.data;
    cycle += ledger.attempts.length;
    if (ledger.selected) continue;
    const next = shotNextAction(ledger);
    if (next.action !== "agent_rework" || (ledger.stage === "final" && ledger.versions.length > 0)) continue;
    const reject = ledger.epoch?.reason === "user_reject" ? ledger.epoch : null;
    shots.push({
      shot_id: shot.id, attempt: ledger.attempts.length + 1, after_version: next.after_version, reasons: next.reasons.map(reasonLabel).slice(0, 8),
      performance: shot.performance, lyrics: shot.lyrics.map(line => line.text.slice(0, 200)).slice(0, 8), goal: shot.goal_text.slice(0, 500), length_frames: mvShotGenerationFrames(shot),
      sing: shot.performance === "sing" && shot.lip_drive.track === "song_mix", has_person: shot.on_screen.length > 0, prompt: latestPrompt(runRoot, shot.id, planVersion, ledger.attempts.length),
      versions: ledger.versions.map(version => ({ version: version.version, syncnet: version.syncnet, verdict: version.review.verdict, final_fail_checks: version.review.final_fail_checks })).slice(-6),
      failures: ledger.attempts.filter(attempt => attempt.attempt > ledger.epoch_from_attempt && attempt.status === "failed" && attempt.failure).slice(-3).map(attempt => attempt.failure!.slice(0, 200)),
      user_reject: reject ? { reasons: reject.reasons.map(reasonLabel).slice(0, 8), note: reject.note ? reject.note.slice(0, 500) : null } : null,
    });
  }
  return { cycle, shots };
}
