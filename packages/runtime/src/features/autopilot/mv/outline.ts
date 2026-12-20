import { MvOutline, type MvOutline as Outline } from "@acp/contract/autopilot";
import { MV_OUTLINE_SCHEMA, mvOutlineIssueLines, type MvDirectorFacts, type MvOutlineContext, type MvOutlineFinding } from "@acp/contract";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import type { AutopilotJobRow } from "../types.ts";
import { extractJsonObject } from "./director.ts";

// Creation metadata adds context; the frozen audio/version already binds the source, including historical outlines.
export const outlineSourceDigest = (facts: MvDirectorFacts, scopeDigest: string): string => {
  const { song_id, version_id, title, bpm, duration_sec } = facts.song;
  return snapshotHash({ scope_digest: scopeDigest, song: { song_id, version_id, title, bpm, duration_sec }, source: facts.source, window: facts.window, vocal_envelope: facts.vocal_envelope });
};
export const outlineDigest = (source: string, outline: Outline): string => snapshotHash({ source, outline });

/** The context every outline check runs with (the check job, the planner's ratio pre-check and the confirmation agree because they all build it here). */
export const outlineContextOf = (facts: MvDirectorFacts, brief: { lip_sync_ratio?: number }): MvOutlineContext => ({
  window: facts.window, vocal_envelope: facts.vocal_envelope, limits: facts.limits, ...(facts.song.style !== undefined ? { song_style: facts.song.style } : {}),
  ...(brief.lip_sync_ratio !== undefined ? { lip_sync_ratio: brief.lip_sync_ratio } : {}),
});

/**
 * The jobs of the structured outline (plan section 5.2): a write `script.outline.N` marked `outline_schema: "mv-outline-v2"` is read only through its check `script.outline_check.N`
 * (parse, normalize, check; deterministic); when every write after the floor failed its check, `script.outline_pick.f<floor>` takes the closest. Writes without the marker are the older
 * outline and keep their behaviour.
 */
export const OUTLINE_WRITE = /^script\.outline\.(\d+)$/u;
export const OUTLINE_CHECK = /^script\.outline_check\.(\d+)$/u;
export const outlineCheckKey = (attempt: number): string => `script.outline_check.${attempt}`;
export const outlinePickKey = (floor: number): string => `script.outline_pick.f${floor}`;
export const isMarkedWrite = (job: AutopilotJobRow): boolean => (job.intent as { outline_schema?: unknown }).outline_schema === MV_OUTLINE_SCHEMA;
export const attemptOf = (job: AutopilotJobRow, pattern: RegExp): number => Number(pattern.exec(job.job_key)?.[1] ?? 0);

/** The frozen result of an outline check. */
export interface OutlineCheckResult {
  schema: "mv-outline-check-v1";
  write_job_id: string;
  attempt: number;
  parsed: boolean;
  /** The normalized outline (derived older fields plus the structure), or null when the reply had no usable structure. */
  outline: Outline | null;
  findings: MvOutlineFinding[];
  blocking: number;
  source_digest: string;
}
export interface OutlinePickResult {
  schema: "mv-outline-pick-v1";
  floor: number;
  chosen_attempt: number | null;
  check_job_id: string | null;
  outline: Outline | null;
  findings: MvOutlineFinding[];
  blocking: number;
  source_digest: string | null;
  issues: string[];
}

const checkOf = (job: AutopilotJobRow | undefined): OutlineCheckResult | null => {
  const result = job?.result as Partial<OutlineCheckResult> | null | undefined;
  return result?.schema === "mv-outline-check-v1" ? result as OutlineCheckResult : null;
};

/** The checks of a round with an attempt after the floor, oldest first. */
export function outlineChecks(jobs: readonly AutopilotJobRow[], round: number, after: number): AutopilotJobRow[] {
  return jobs.filter(job => job.round === round && OUTLINE_CHECK.test(job.job_key) && attemptOf(job, OUTLINE_CHECK) > after);
}

/** The closest of the checked writes after the floor: fewest blocking findings, then fewest advice, then the earlier one (plan section 5.3). Only parsed v2 answers are candidates. */
export function pickOutline(jobs: readonly AutopilotJobRow[], round: number, floor: number): OutlinePickResult {
  const candidates = outlineChecks(jobs, round, floor).flatMap(job => { const result = checkOf(job); return result?.parsed && result.outline ? [{ job, result }] : []; })
    .sort((a, b) => (a.result.blocking - b.result.blocking) || ((a.result.findings.length - a.result.blocking) - (b.result.findings.length - b.result.blocking)) || (a.result.attempt - b.result.attempt));
  const best = candidates[0];
  if (!best) return { schema: "mv-outline-pick-v1", floor, chosen_attempt: null, check_job_id: null, outline: null, findings: [], blocking: 0, source_digest: null, issues: [] };
  return { schema: "mv-outline-pick-v1", floor, chosen_attempt: best.result.attempt, check_job_id: best.job.job_id, outline: best.result.outline, findings: best.result.findings,
    blocking: best.result.blocking, source_digest: best.result.source_digest, issues: mvOutlineIssueLines(best.result.findings) };
}

/**
 * The outline the user is asked to look at, edit and confirm in this round, or null. After the floor (the attempt the user's 「重新生成大纲」 stood at) only: a passed check of a marked
 * write, or the pick of the current floor; an unmarked write that parses as the older outline. `blocking` is what the user still has to fix before confirming (a pick with issues).
 */
export function outlineDraft(jobs: readonly AutopilotJobRow[], round: number, after = 0): { outline: Outline; source_digest: string; outline_digest: string; blocking: number } | null {
  const draft = (outline: unknown, source: unknown, blocking: number) => {
    const parsed = MvOutline.safeParse(outline);
    return parsed.success && typeof source === "string" ? { outline: parsed.data, source_digest: source, outline_digest: outlineDigest(source, parsed.data), blocking } : null;
  };
  for (const job of [...jobs].reverse()) {
    if (job.round !== round) continue;
    if (OUTLINE_CHECK.test(job.job_key)) {
      const result = checkOf(job);
      if (attemptOf(job, OUTLINE_CHECK) > after && job.state === "passed" && result?.outline) { const found = draft(result.outline, result.source_digest, 0); if (found) return found; }
      continue;
    }
    if (job.job_key === outlinePickKey(after)) {
      const result = job.result as Partial<OutlinePickResult> | null;
      if ((job.state === "passed" || job.state === "passed_with_issues") && result?.outline) { const found = draft(result.outline, result.source_digest, result.blocking ?? 0); if (found) return found; }
      continue;
    }
    if (!OUTLINE_WRITE.test(job.job_key) || attemptOf(job, OUTLINE_WRITE) <= after || job.state !== "passed" || isMarkedWrite(job)) continue;
    const reply = (job.result as { reply_text?: unknown } | null)?.reply_text;
    if (typeof reply !== "string") continue;
    const json = extractJsonObject(reply);
    if (!("value" in json)) continue;
    const found = draft(json.value, job.intent.source_digest, 0);
    // a v1-shaped reply never carries a structure: a structure in an unmarked write is not trusted without its check
    if (found && !found.outline.structure) return found;
  }
  return null;
}
