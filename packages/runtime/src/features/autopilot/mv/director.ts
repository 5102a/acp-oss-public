/**
 * The compile half of the MV director (docs/plans/production-autopilot-20261111.md section 8.2, `cast.compile` and `cast.pick`): the model's reply is parsed (at most 64 KB), checked against
 * `MvDirectorDraft`, compiled to a plan with placeholder key frames (`compileMvDirectorDraft`: frames, margins, the context checks of `mv plan`) and every shot's H3 prompt goes through
 * `acp h3 check-prompt` with the request `mv prepare` sends. All of it happens before any key frame is paid for. The strict result is the draft as the model wrote it; the repair result is what
 * the compiler can put right on its own (decision 4: the closest of three tries is taken and the production goes on, the leftovers listed as issues).
 */
import { MvDirectorCreative, MvDirectorCreativePatch, MvDirectorDraft, applyMvDirectorCreative, assembleMvDirectorDraft, compileMvDirectorDraft, isBlockingFinding, mvPromptCheckRequest, mvShotGenerationFrames, mvStoryboardShots, mvUnappliedLipSyncEdits, mvUnappliedVisualEdits, type MvStoryboardShotEdit, type MvDirectorCompiled, type MvDirectorFacts, type MvDirectorFinding } from "@acp/contract";
import { runACPTool } from "../../../media/acp-tools.ts";
import type { DirectorChoice, DirectorCompileResult } from "./director-types.ts";
import { DIRECTOR_REPLY_MAX_BYTES } from "./jobs.ts";

export type PromptChecker = (request: Record<string, unknown>) => Promise<{ passed: boolean; error_count: number; errors: unknown[] }>;
export const checkPromptOffline: PromptChecker = async request => (await runACPTool("check-prompt", request)).result as { passed: boolean; error_count: number; errors: unknown[] };

const finding = (code: string, message: string, shot_id: string | null = null): MvDirectorFinding => ({ shot_id, code, message: message.slice(0, 400), severity: "blocking" });

/** The JSON object of a reply: plain, or inside a Markdown fence, or surrounded by a sentence. */
export function extractJsonObject(reply: string): { value: unknown } | { error: string } {
  const text = reply.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "");
  const first = text.indexOf("{"), last = text.lastIndexOf("}");
  if (first < 0 || last <= first) return { error: "回答里没有 JSON 对象" };
  try { return { value: JSON.parse(text.slice(first, last + 1)) }; } catch (error) { return { error: `回答不是合法 JSON：${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }; }
}

/** Findings of the H3 prompt check of every shot, or of the shots in `only` (blocking: `mv prepare` would refuse the prompt). */
async function promptFindings(compiled: MvDirectorCompiled, check: PromptChecker, only?: ReadonlySet<string>): Promise<MvDirectorFinding[]> {
  const out: MvDirectorFinding[] = [];
  for (const shot of compiled.skeleton?.shots ?? []) {
    const text = compiled.prompts[shot.id];
    if (text === undefined || (only && !only.has(shot.id))) continue;
    try {
      const result = await check(mvPromptCheckRequest(shot, text, mvShotGenerationFrames(shot)));
      if (!result.passed || result.error_count > 0)
        out.push(finding("h3_prompt_invalid", `镜头 ${shot.id} 的提示词没过 h3 check-prompt（${result.error_count} 个错误）：${result.errors.slice(0, 2).map(item => typeof item === "string" ? item : JSON.stringify(item)).join("；")}`, shot.id));
    } catch (error) { out.push(finding("h3_prompt_check_failed", `镜头 ${shot.id} 的提示词检查没跑成：${error instanceof Error ? error.message : String(error)}`, shot.id)); }
  }
  return out;
}

/** The user's lip-sync edits on the page are a work order: a replanned draft that does not honour them would be refused by `mv plan` (MV_STORYBOARD_EDITS_NOT_APPLIED), so it is a blocking finding here. */
function editFindings(compiled: MvDirectorCompiled, edits: readonly MvStoryboardShotEdit[] | undefined): MvDirectorFinding[] {
  if (!edits?.length || !compiled.skeleton) return [];
  const shots = mvStoryboardShots(compiled.skeleton);
  return [...mvUnappliedLipSyncEdits(edits, shots).map(edit => finding("edit_not_applied",
    `镜头 ${edit.shot_id} 要${edit.lip_sync ? "开" : "关"}对口型（用户在页面上改的），草稿里不是这样`, edit.shot_id)),
    ...mvUnappliedVisualEdits(edits, shots).map(message => finding("visual_edit_not_applied", message))];
}

/** The shot a schema issue of a creative reply points at (`shots.<n>.…`), when the reply named one. */
const shotIdAt = (value: unknown, path: ReadonlyArray<PropertyKey>): string | null => {
  if (path[0] !== "shots" || typeof path[1] !== "number") return null;
  const id = (value as { shots?: Array<{ id?: unknown }> } | null)?.shots?.[path[1]]?.id;
  return typeof id === "string" ? id.slice(0, 10) : null;
};

const choiceOf = (draft: MvDirectorDraft, compiled: MvDirectorCompiled, repair: boolean): DirectorChoice =>
  ({ draft, keyframes: compiled.keyframes, shot_ids: compiled.skeleton!.shots.map(shot => shot.id), repair });

/** Parses and compiles one reply. Never throws for a bad reply: the problems are the result. */
export async function compileDirectorReply(input: { reply: string; attempt: number; facts: MvDirectorFacts; check?: PromptChecker; edits?: readonly MvStoryboardShotEdit[]; base_draft?: MvDirectorDraft; target_shot_ids?: readonly string[];
  /** "mv-director-creative-v1" with a `base_draft`: the reply rewrites the creative fields of the target shots only (the replan after an edited outline). */
  reply_schema?: "mv-director-creative-v1";
  /**
   * The shots whose H3 prompt is checked; every shot when absent. The replan after an edited outline checks only the rewritten shots: a kept shot keeps its creative fields and, when its
   * first frame and references are the same, its frozen prompt (`writePlanFiles` only_unchanged); `mv prepare` checks every prompt again before a video is paid for.
   */
  check_shot_ids?: readonly string[];
  enhance?: (shot: MvDirectorDraft['shots'][number]) => Promise<{ prompt: string; enhancement_id: string } | null> }): Promise<DirectorCompileResult> {
  const check = input.check ?? checkPromptOffline, base = { schema: "mv-director-compile-v1" as const, attempt: input.attempt };
  const unusable = (findings: MvDirectorFinding[]): DirectorCompileResult => ({ ...base, parsed: false, findings, blocking: findings.length, repair: null, choice: null });
  if (Buffer.byteLength(input.reply, "utf8") > DIRECTOR_REPLY_MAX_BYTES) return unusable([finding("reply_too_large", `回答超过 ${DIRECTOR_REPLY_MAX_BYTES / 1024} KB，已拒收`)]);
  const json = extractJsonObject(input.reply);
  if ("error" in json) return unusable([finding("reply_not_json", json.error)]);
  let draft: MvDirectorDraft, patchFindings: MvDirectorFinding[] = [];
  const patch = Boolean(input.base_draft) && input.reply_schema === "mv-director-creative-v1";
  if (patch) {
    // The replan after an edited outline: the base draft is the storyboard's draft carried over to the new outline (rebaseMvDirectorDraft); the reply rewrites only the changed shots.
    const parsed = MvDirectorCreativePatch.safeParse(json.value);
    if (!parsed.success) return unusable(parsed.error.issues.slice(0, 8).map(issue => finding("creative_invalid", `回答格式不对：${issue.path.join(".") || "根"} ${issue.message}`, shotIdAt(json.value, issue.path))));
    const applied = applyMvDirectorCreative(input.base_draft!, parsed.data, input.target_shot_ids ?? []);
    if (!applied.draft) return unusable(applied.findings);
    draft = applied.draft; patchFindings = applied.findings;
  } else if (input.facts.preparation?.outline.structure && !input.base_draft) {
    // A structured outline's first pass: the reply has the creative fields only and the Runtime assembles the draft; nothing of the assembly is repairable (outline plan section 6.2).
    const creative = MvDirectorCreative.safeParse(json.value);
    if (!creative.success) return unusable(creative.error.issues.slice(0, 8).map(issue => finding("creative_invalid", `回答格式不对：${issue.path.join(".") || "根"} ${issue.message}`, shotIdAt(json.value, issue.path))));
    const assembled = assembleMvDirectorDraft(creative.data, input.facts);
    if (!assembled.draft) return unusable(assembled.findings);
    draft = assembled.draft;
  } else {
    const parsed = MvDirectorDraft.safeParse(json.value);
    if (!parsed.success) return unusable(parsed.error.issues.slice(0, 8).map(issue => finding("draft_invalid", `草稿格式不对：${issue.path.join(".") || "根"} ${issue.message}`)));
    draft = parsed.data;
  }
  // Frozen legacy drafts may omit connections; a new script-first draft must make every cut explicit.
  const connectionFindings = input.facts.preparation && !input.base_draft ? draft.shots.filter(shot => !shot.connection).map(shot => finding("shot_connection_missing", "新分镜必须写明与前镜的空间、时间或覆盖关系；不得独立生成冒充连续动作", shot.id)) : [];
  if (input.facts.preparation && input.base_draft && !patch) {
    const targets = new Set(input.target_shot_ids ?? []), proposed = new Map(draft.shots.map(shot => [shot.id, shot]));
    const missing = input.base_draft.shots.find(shot => targets.has(shot.id) && !proposed.has(shot.id));
    if (missing) return unusable([finding("edited_shot_missing", `重排遗漏了指定镜头 ${missing.id}`, missing.id)]);
    // 局部改稿不移动时间或其他镜头，避免意外重付费。
    draft = { ...input.base_draft, shots: input.base_draft.shots.map(shot => targets.has(shot.id) ? { ...proposed.get(shot.id)!, id: shot.id, start_sec: shot.start_sec, end_sec: shot.end_sec, video_revision: (shot.video_revision ?? 0) + (input.edits?.some(edit => edit.shot_id === shot.id && edit.regenerate_video) ? 1 : 0) || undefined } : shot) };
  }
  const promptEnhancements: Record<string, string> = {};
  if (input.enhance) {
    const targets = input.base_draft ? new Set(input.target_shot_ids ?? []) : null;
    const shots = [];
    for (const shot of draft.shots) {
      const result = !targets || targets.has(shot.id) ? await input.enhance(shot) : null;
      shots.push(result ? { ...shot, motion_prompt: result.prompt } : shot);
      if (result) promptEnhancements[shot.id] = result.enhancement_id;
    }
    draft = { ...draft, shots };
  }
  const choice = (compiled: MvDirectorCompiled, repair: boolean): DirectorChoice => ({ ...choiceOf(draft, compiled, repair),
    ...(Object.keys(promptEnhancements).length ? { prompt_enhancements: promptEnhancements } : {}) });
  const strict = compileMvDirectorDraft(draft, input.facts), only = input.check_shot_ids ? new Set(input.check_shot_ids) : undefined;
  const strictFindings = [...strict.findings, ...connectionFindings, ...patchFindings, ...(strict.skeleton ? await promptFindings(strict, check, only) : []), ...editFindings(strict, input.edits)];
  const blocking = strictFindings.filter(isBlockingFinding).length;
  if (blocking === 0 && strict.skeleton) return { ...base, parsed: true, findings: strictFindings, blocking: 0, repair: null, choice: choice(strict, false) };
  const repaired = compileMvDirectorDraft(draft, input.facts, { repair: true });
  const repairFindings = [...repaired.findings, ...connectionFindings, ...patchFindings, ...(repaired.skeleton ? await promptFindings(repaired, check, only) : []), ...editFindings(repaired, input.edits)];
  const usable = repaired.skeleton !== null && !repairFindings.some(isBlockingFinding);
  return { ...base, parsed: true, findings: strictFindings, blocking, repair: { usable, findings: repairFindings, choice: usable ? choice(repaired, true) : null }, choice: null };
}

/** The one-line outcome of a compile that did not pass cleanly (what the CI row and the next director try show). */
export function compileSummary(result: DirectorCompileResult): string {
  const lines = result.findings.filter(isBlockingFinding).slice(0, 4).map(item => `${item.shot_id ? `${item.shot_id}：` : ""}${item.message}`);
  return `导演草稿有 ${result.blocking} 个问题：${lines.join("；")}`.slice(0, 900);
}
