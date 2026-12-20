/**
 * Step 3 of the MV autopilot, 人物与场景 (docs/plans/production-autopilot-20261111.md section 8.1): singer gate, the director with up to 3 tries a round, the key frames (one row per shot),
 * then the plan file, its dry-run check and the push of the storyboard to the page. A pure function of the facts: every branch is in tests/autopilot-mv-planner.test.ts.
 *
 * The same pipeline is the replan of step 4 (`storyboard.replan`): when the user changed shots on the pushed storyboard, the director draws the whole draft again from the draft on the page and
 * the user's edits, only the shots whose first frame changed get a new one, and the new plan is pushed. Each pass works in a generation (`castGeneration`): the first pass uses the plain job
 * keys, the n-th replan the keys suffixed `.p<n>` (jobs.ts), so every pass counts its own tries.
 */
import { MV_OUTLINE_SEGMENT_FIELD_LABELS, compileMvDirectorDraft, isBlockingFinding, mvOutlineLegacyFields, mvOutlineSegmentChanges, rebaseMvDirectorDraft, type MvDirectorDraft, type MvOutlineSegmentChange } from "@acp/contract";
import type { MvBrief, MvOutline } from "@acp/contract/autopilot";
import type { AutopilotJobRow, Decision, JobIntent } from "../types.ts";
import type { DirectorChoice, DirectorCompileResult, DirectorPickResult, KeyframeResult, PlanWriteResult } from "./director-types.ts";
import type { MvStoryboardEditsFact } from "./facts-types.ts";
import { capDimensionOfCode, countedAttempts, heldForMoney } from "../job-rules.ts";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import { buildDirectorCreativePrompt, buildDirectorPrompt } from "./director-prompt.ts";
import { DIRECTOR_MAX_ATTEMPTS, KEYFRAMES_PER_WORK, KEYFRAME_MAX_ATTEMPTS, MV_JOB, assetImageOf, baseKeyOf, castGeneration, genKey, genOf, keyframeJobKey, keyframeShotOf } from "./jobs.ts";
import { isDoneForFlow, isOpenJob, isPassedJob, jobsOf, latestJob, retryOrGiveUp, roundJobs, run, waiting, type MvFacts } from "./planner-util.ts";

const stepOf = (facts: MvFacts) => facts.production.brief.kind === "mv" && facts.production.brief.flow_version === "script_first" ? "storyboard" : "cast";
const resultOf = <T>(job: AutopilotJobRow | null | undefined): T | null => (job?.result ?? null) as T | null;

/** What a replan works from: the draft that stands on the page (the one the last plan file was written from) and the user's pending edits; after an edited outline, which shots change. */
export interface ReplanContext { draft: MvDirectorDraft; edits: MvStoryboardEditsFact; outline?: OutlineReplan }
/**
 * The replan after the user edited a confirmed structured outline (`rebaseMvDirectorDraft`): `draft` is then the storyboard's draft carried over to the new outline, `redo` the shots whose
 * segment changed (only they are rewritten by the director and get new first frames), `changes` what changed segment by segment.
 */
export interface OutlineReplan { redo: string[]; changes: MvOutlineSegmentChange[] }
const shotIdOf = (index: number): string => `S${String(index + 1).padStart(2, "0")}`;
/** `S02（机位）、S03（时间、与上一段的关系）`: the shots an outline replan redoes, with what changed in each. */
export const outlineRedoText = (outline: OutlineReplan): string => outline.changes.filter(change => change.fields.length)
  .map(change => `${shotIdOf(change.index)}（${change.fields.map(field => MV_OUTLINE_SEGMENT_FIELD_LABELS[field]).join("、")}）`).join("、");
/** A list of shots short enough for a row: all of them up to six, else the first three and how many (`S01、S02、S03 等 9 个镜头`). */
export const shotListText = (ids: readonly string[]): string => ids.length <= 6 ? ids.join("、") : `${ids.slice(0, 3).join("、")} 等 ${ids.length} 个镜头`;
/** The stamp that tells one work order of the user from the next. */
export const editsStamp = (edits: Pick<MvStoryboardEditsFact, "edits_id" | "updated_at">): string => `${edits.edits_id}@${edits.updated_at}`;

/** The replan context of the production, or null when the storyboard has no pending edits or the draft behind it is unknown (then the agent is asked, as before the replan existed). */
export function replanContextOf(facts: MvFacts): ReplanContext | null {
  const edits = facts.kind_facts.storyboard?.edits;
  if (!edits) return null;
  const written = [...facts.jobs].reverse().find(job => baseKeyOf(job.job_key) === MV_JOB.planWrite && isPassedJob(job));
  const draft = (written?.intent as { draft?: MvDirectorDraft } | undefined)?.draft;
  return draft ? { draft, edits } : null;
}

const structureWithoutPeople = (outline: MvOutline): unknown => outline.structure ? { ...outline.structure, characters: outline.structure.characters.map(({ description: _description, ...rest }) => rest) } : null;

/**
 * The replan after step 4 was confirmed again (人物与场景) while a storyboard stands on the page, or null when the storyboard is planned afresh. With the same outline: the shots whose
 * person or scene picture changed get a new first frame. With an edited structured outline (both versions have segments): the storyboard's draft is carried over segment by segment
 * (`rebaseMvDirectorDraft`) and only the shots whose segment changed are redone; afresh when the number of segments changed, every segment changed, the song or the window changed, the
 * draft behind the storyboard is unknown, or the carried-over draft did not compile this round. An older outline without segments is carried over only when no more than its people changed.
 */
export function assetReplanContextOf(facts: MvFacts): ReplanContext | null {
  const prep = facts.kind_facts.preparation, board = facts.kind_facts.aspect_view?.storyboard;
  if (!prep?.assets_digest || !board?.preparation) return null;
  const outlineChanged = board.preparation.outline_version_id !== prep.outline_version_id;
  let edited: { previous: NonNullable<MvOutline["structure"]> } | null = null;
  if (outlineChanged) {
    const previous = prep.outline_versions?.find(version => version.outline_version_id === board.preparation!.outline_version_id);
    if (!previous || previous.source_digest !== prep.source_digest || !prep.outline) return null;
    if (previous.outline.structure && prep.outline.structure) {
      const changes = mvOutlineSegmentChanges(previous.outline.structure, prep.outline.structure);
      if (!changes || changes.every(change => change.fields.length)) return null;
      edited = { previous: previous.outline.structure };
    } else {
      if (!(["theme", "sections", "scenes"] as const).every(key => snapshotHash(previous.outline[key]) === snapshotHash(prep.outline![key]))) return null;
      // An outline without segments: only people's descriptions may differ, or the storyboard is planned afresh (plan section 7.3).
      if (snapshotHash(structureWithoutPeople(previous.outline)) !== snapshotHash(structureWithoutPeople(prep.outline))) return null;
    }
  }
  const pushed = [...facts.jobs].reverse().find(job => baseKeyOf(job.job_key) === MV_JOB.planPush && isPassedJob(job) && resultOf<{ result?: { storyboard?: { storyboard_id?: string } } }>(job)?.result?.storyboard?.storyboard_id === board.storyboard_id);
  // 冻结方案会规范化末尾换行；已发布分镜回执关联同轮同代写稿，不依赖输入文件字节一致。
  const written = [...facts.jobs].reverse().find(job => baseKeyOf(job.job_key) === MV_JOB.planWrite && isPassedJob(job) && (resultOf<PlanWriteResult>(job)?.plan_sha256 === board.plan_digest || pushed && job.round === pushed.round && genOf(job.job_key) === genOf(pushed.job_key)));
  const draft = written?.intent.draft as MvDirectorDraft | undefined;
  if (!draft) return null;
  if (edited) {
    const director = facts.kind_facts.director, edits = { edits_id: `outline-${prep.outline_version_id}`, updated_at: prep.assets_digest, shots: [], note: null }, stamp = editsStamp(edits);
    // A compile of the carried-over draft found in the draft itself a problem no rewrite of the changed shots can put right (one of a kept shot or of the whole film): this round plans the
    // storyboard afresh instead of asking the director again and again. A compile without a parsed draft, or a prompt check that did not run, says nothing about the draft: the director's
    // next try (or, when every shot is kept, 「再来一轮」) runs it again.
    const stuck = roundJobs(facts).some(job => {
      if (baseKeyOf(job.job_key) !== MV_JOB.compile || job.intent.outline_rebase !== stamp || job.state !== "failed") return false;
      const targets = new Set(Array.isArray(job.intent.target_shot_ids) ? job.intent.target_shot_ids as string[] : []), result = resultOf<DirectorCompileResult>(job);
      return Boolean(result?.parsed && result.findings.some(finding => isBlockingFinding(finding) && finding.code !== "h3_prompt_check_failed" && (finding.shot_id === null || !targets.has(finding.shot_id))));
    });
    if (stuck) return null;
    // A shot also changes when a person or scene it shows looks different from when its first frame was made (described anew in step 4, or a person the storyboard page put in it).
    const shown: Record<string, Array<"people" | "scene">> = {};
    const differs = (ref: { asset_id: string; asset_version_id: string } | null | undefined): boolean => {
      const asset = ref ? (prep.assets ?? []).find(item => item.asset_id === ref.asset_id) : undefined;
      const before = asset?.versions.find(version => version.asset_version_id === ref!.asset_version_id)?.description, now = asset?.versions.find(version => version.asset_version_id === asset.current_version_id)?.description;
      return before !== undefined && now !== undefined && before.trim() !== now.trim();
    };
    // Whether a shot's first frame showed the scene and the people its segment named (a choice of the storyboard page is another asset): its asset is the one the old outline's text
    // is on (the sync keeps that text on the asset it matched, also when the edit moves the text to another id, and a description changed in 人物与场景 does not change it), or its
    // picture was made from that text (the asset was described anew in place since). Such a shot follows the outline when the edit gives its segment's scene or people another look; for
    // any other shot whose segment names the same id, following and keeping are the same asset.
    const legacy = mvOutlineLegacyFields(edited.previous), followed: Record<string, { scene: boolean; people: boolean }> = {};
    type Ref = { asset_id: string; asset_version_id: string };
    const textOf = (ref: Ref): string | undefined => (prep.assets ?? []).find(item => item.asset_id === ref.asset_id)?.versions.find(version => version.asset_version_id === ref.asset_version_id)?.description.trim();
    const showed = (ref: Ref | null | undefined, kind: "person" | "scene", id: string): boolean => {
      const text = kind === "scene" ? legacy.scenes[edited.previous.scenes.findIndex(scene => scene.id === id)] : legacy.characters[edited.previous.characters.findIndex(person => person.id === id)];
      if (!ref || text === undefined) return false;
      return (prep.assets ?? []).find(asset => asset.kind === kind && asset.outline_description === text)?.asset_id === ref.asset_id || textOf(ref) === text;
    };
    for (const shot of board.shots) {
      const fields = [...(differs(shot.assets?.scene) ? ["scene" as const] : []), ...([shot.assets?.person, ...(shot.assets?.supporting_people ?? [])].some(differs) ? ["people" as const] : [])];
      if (fields.length) shown[shot.id] = fields;
      const segment = edited.previous.segments[Number(shot.id.slice(1)) - 1];
      if (!segment || !shot.assets) continue;
      const people = [shot.assets.person, ...(shot.assets.supporting_people ?? [])].filter(ref => ref !== null);
      followed[shot.id] = { scene: showed(shot.assets.scene, "scene", segment.scene),
        people: people.length === segment.people.length && people.every((ref, at) => showed(ref, "person", segment.people[at]!)) };
    }
    const rebased = director?.preparation ? rebaseMvDirectorDraft({ draft, previous: edited.previous, facts: director, shown, followed }) : null;
    // A kept shot the new outline no longer fits (an edit made on the storyboard page that now breaks a rule of the whole film, such as the lip-sync share) cannot be put right by
    // rewriting the changed shots: the free first compile pass decides it before any model call.
    const compiled = rebased ? compileMvDirectorDraft(rebased.draft, director!) : null;
    if (!rebased || !compiled?.skeleton || compiled.findings.some(isBlockingFinding)) return null;
    return { draft: rebased.draft, edits, outline: { redo: rebased.redo, changes: rebased.changes } };
  }
  const available = prep.assets ?? [], fallback = available.find(asset => asset.kind === "scene" && asset.current_version_id);
  const shots: MvStoryboardEditsFact["shots"] = [];
  for (const shot of board.shots) {
    const scene = available.find(asset => asset.asset_id === shot.assets?.scene.asset_id && asset.current_version_id), person = available.find(asset => asset.asset_id === shot.assets?.person?.asset_id && asset.current_version_id);
    const supporting = shot.assets?.supporting_people ?? [];
    if (scene?.current_version_id === shot.assets?.scene.asset_version_id && (!shot.assets?.person || person?.current_version_id === shot.assets.person.asset_version_id) && supporting.every(ref => available.some(asset => asset.asset_id === ref.asset_id && asset.current_version_id === ref.asset_version_id))) continue;
    shots.push({ shot_id: shot.id, regenerate_frame: true, ...(supporting.length ? { supporting_person_asset_ids: person ? supporting.filter(ref => available.some(asset => asset.asset_id === ref.asset_id && asset.current_version_id)).map(ref => ref.asset_id) : [] } : {}), ...(outlineChanged && person ? { note: "按新确认的人物设定改写本镜人物与表演描述，保留原时间、动作和景别，不沿用旧角色的性别描述。" } : {}), ...(!scene && fallback ? { scene_asset_id: fallback.asset_id } : {}), ...(shot.assets?.person && !person ? { person_asset_id: null, lip_sync: false } : {}) });
  }
  return { draft, edits: { edits_id: `assets-${prep.assets_digest}`, updated_at: prep.assets_digest, shots, note: null } };
}

/** A job that is still going: wait for it; an unknown outcome is only ever read, never resubmitted. */
export function openDecision(job: AutopilotJobRow, facts: MvFacts): Decision {
  if (job.state === "unknown")
    return { kind: "blocked", reason: job.outcome?.code ?? "RESULT_UNKNOWN",
      waiting: waiting("reconcile", `「${job.label}」结果未知，正在只读对账，不会重提`, { command: `acp mv status --run-root ${JSON.stringify(facts.production.run_root ?? "")}`, href: facts.kind_facts.href }) };
  // Held back for money (a cap of the start confirmation): it did not run and is not an attempt; the user raises the cap on the page.
  if (heldForMoney(job)) {
    const cap = capDimensionOfCode(job.outcome?.code);
    return { kind: "wait_user", waiting: waiting("raise_budget", job.outcome?.message ?? "已用满开工时确认的次数或张数。在页面上加预算后继续", { href: facts.kind_facts.href, ...(cap ? { cap } : {}) }) };
  }
  return { kind: "wait_job", detail: `「${job.label}」进行中` };
}

/** The job of this round with that key: done (null = go on), still open, or to be (re)started. */
export function ensureJob(facts: MvFacts, intent: JobIntent, giveUpLabel: string): Decision | null {
  const last = latestJob(roundJobs(facts), intent.job_key);
  if (last && isDoneForFlow(last)) return null;
  if (last && isOpenJob(last)) return openDecision(last, facts);
  if (!last) return { kind: "run", intent };
  return retryOrGiveUp(facts, intent.job_key, intent.max_attempts, intent, giveUpLabel);
}

/** The closest of the tries (decision 4): among the tries whose draft the repair pass can use, the one with the fewest problems; the earlier try wins a tie. */
export function pickClosest(tries: ReadonlyArray<{ attempt: number; result: DirectorCompileResult }>): DirectorPickResult {
  const usable = tries.filter(item => item.result.repair?.usable && item.result.repair.choice)
    .sort((a, b) => (a.result.repair!.findings.length - b.result.repair!.findings.length) || (a.result.blocking - b.result.blocking) || (a.attempt - b.attempt));
  const best = usable[0];
  if (!best) return { schema: "mv-director-pick-v1", chosen_attempt: null, choice: null, issues: [] };
  return { schema: "mv-director-pick-v1", chosen_attempt: best.attempt, choice: { ...best.result.repair!.choice!, repair: true }, issues: best.result.repair!.findings.map(finding => finding.message) };
}

type Draw = { choice: DirectorChoice } | { decision: Decision };
interface CastPass { gen: number; replan: ReplanContext | null; stamp: string | null }

/** The sentence a replan that found no usable draft ends with: what the last tries could not do. */
function replanFailure(jobs: readonly AutopilotJobRow[], gen: number): string {
  const last = [...jobsOf(jobs, genKey(MV_JOB.compile, gen))].reverse().map(job => resultOf<DirectorCompileResult>(job)).find(Boolean);
  const reasons = (last?.findings ?? []).filter(item => item.severity !== "advice").slice(0, 2).map(item => item.message);
  return reasons.length ? `：${reasons.join("；")}` : "";
}

/** The draft in force: the first try that compiled cleanly, else the closest of the three; or what to do to get one. */
function directorDraw(facts: MvFacts, brief: MvBrief, pass: CastPass): Draw {
  const k = facts.kind_facts, jobs = roundJobs(facts), { gen, replan } = pass;
  const directors = jobsOf(jobs, genKey(MV_JOB.director, gen)), compiles = jobsOf(jobs, genKey(MV_JOB.compile, gen));
  const clean = compiles.find(job => isPassedJob(job) && resultOf<DirectorCompileResult>(job)?.choice);
  if (clean) return { choice: resultOf<DirectorCompileResult>(clean)!.choice! };
  const pickKey = genKey(MV_JOB.pick, gen), pick = latestJob(jobs, pickKey);
  if (pick && isPassedJob(pick) && resultOf<DirectorPickResult>(pick)?.choice) return { choice: resultOf<DirectorPickResult>(pick)!.choice! };
  if (pick && isOpenJob(pick)) return { decision: openDecision(pick, facts) };
  if (pick) return { decision: { kind: "wait_user", waiting: waiting("retry_round", replan?.outline ? `导演 3 次都没有按修改后的大纲重写好 ${shotListText(replan.outline.redo)}${replanFailure(jobs, gen)}。点「再来一轮」让导演重新开始，或结束这次制作`
    : replan ? `导演 3 次都没有照你的修改给出能用的分镜${replanFailure(jobs, gen)}。点「再来一轮」让导演重新开始，或结束这次制作` : "导演 3 次都没有给出能用的分镜方案。点「再来一轮」让导演重新开始，或结束这次制作", { href: k.href }) } };
  if (replan?.outline && !replan.outline.redo.length) {
    // An edited outline that changed no segment (only the logline or a music section, or confirmed as it was): every shot is kept and the draft is compiled against the new outline, no model call.
    const key = genKey(MV_JOB.compile, gen), prior = latestJob(jobs, key);
    if (prior && isOpenJob(prior)) return { decision: openDecision(prior, facts) };
    if (prior) return { decision: { kind: "wait_user", waiting: waiting("retry_round", "按修改后的大纲沿用原来的镜头没有编译通过。点「再来一轮」重新开始，或结束这次制作", { href: k.href }) } };
    return { decision: run({ step: stepOf(facts), job_key: key, label: "沿用全部镜头，按新大纲重新编译", max_attempts: 1,
      payload: { reply: JSON.stringify(replan.draft), base_draft: replan.draft, target_shot_ids: [], attempt: 1, preparation_stamp: pass.stamp, outline_rebase: editsStamp(replan.edits) } }) };
  }
  if (k.director?.preparation && replan && !replan.outline && !replan.edits.note && replan.edits.shots.every(edit => (edit.regenerate_frame || edit.regenerate_video) && !edit.note && edit.lip_sync === undefined && edit.person_asset_id === undefined && edit.supporting_person_asset_ids === undefined && edit.scene_asset_id === undefined)) {
    const key = genKey(MV_JOB.compile, gen), prior = latestJob(jobs, key);
    if (prior && isOpenJob(prior)) return { decision: openDecision(prior, facts) };
    if (prior) return { decision: { kind: "wait_user", waiting: waiting("human_gate", "镜头修改未通过校验，请调整人物、场景或口型设置", { href: k.href }) } };
    return { decision: run({ step: stepOf(facts), job_key: key, label: "保留镜头设定，准备指定图片或视频的新版本", max_attempts: 1, payload: { reply: JSON.stringify(replan.draft), base_draft: replan.draft, target_shot_ids: replan.edits.shots.map(edit => edit.shot_id), edits: replan.edits.shots, attempt: 1, preparation_stamp: pass.stamp } }) };
  }
  const compileOf = (director: AutopilotJobRow): AutopilotJobRow | undefined => compiles.find(job => job.intent.director_job_id === director.job_id);
  for (const director of directors) {
    if (isOpenJob(director)) return { decision: openDecision(director, facts) };
    if (!isPassedJob(director)) continue;
    const compile = compileOf(director);
    if (!compile) {
      const edits = (director.intent as { edits?: unknown }).edits;
      // A director job that rewrote some shots of a carried-over draft answered in the creative format: the compile puts its shots into that draft (applyMvDirectorCreative).
      const patch = Boolean(director.intent.base_draft) && director.intent.schema === "mv-director-creative-v1";
      return { decision: run({ step: stepOf(facts), job_key: genKey(MV_JOB.compile, gen), label: patch ? "编译重写后的镜头" : replan ? "编译重排后的草稿" : "编译导演草稿", max_attempts: 1,
        payload: { director_job_id: director.job_id, attempt: directors.indexOf(director) + 1, reply: (director.result as { reply_text?: string } | null)?.reply_text ?? "", ...(pass.stamp ? { preparation_stamp: pass.stamp } : {}), ...(Array.isArray(edits) ? { edits } : {}),
          ...(director.intent.base_draft ? { base_draft: director.intent.base_draft, target_shot_ids: director.intent.target_shot_ids, ...(patch ? { reply_schema: "mv-director-creative-v1" } : {}) } : {}),
          ...(typeof director.intent.outline_rebase === "string" ? { outline_rebase: director.intent.outline_rebase } : {}) } }) };
    }
    if (isOpenJob(compile)) return { decision: openDecision(compile, facts) };
  }
  if (directors.length >= DIRECTOR_MAX_ATTEMPTS) {
    const tries = directors.flatMap((director, index) => { const compile = compileOf(director); const result = resultOf<DirectorCompileResult>(compile); return result ? [{ attempt: index + 1, result }] : []; });
    const picked = pickClosest(tries);
    return { decision: run({ step: stepOf(facts), job_key: pickKey, label: "选出最接近的一版", max_attempts: 1, payload: { ...picked } }) };
  }
  if (facts.caps && facts.spend.model_calls >= facts.caps.model_calls)
    return { decision: { kind: "wait_user", waiting: waiting("raise_budget", `模型调用已用满开工时确认的 ${facts.caps.model_calls} 次。在页面上加次数后继续`, { href: k.href, cap: "model_calls" }) } };
  if (!k.skill.text || !k.director || !facts.production.project_id)
    return { decision: { kind: "blocked", reason: "MV_DIRECTOR_INPUT_MISSING", waiting: waiting("environment", k.skill.error ?? "导演 Skill、选段事实或 MV 项目不可用，无法请导演出分镜", { href: k.href }) } };
  const lastCompile = directors.length ? resultOf<DirectorCompileResult>(compileOf(directors.at(-1)!)) : null;
  const previous = lastCompile ? { findings: lastCompile.findings, draft: null, parse_error: lastCompile.parsed ? null : lastCompile.findings[0]?.message ?? "回答不是合格的 JSON 草稿" } : null;
  const attempt = directors.length + 1;
  // The first pass of a structured outline: the outline fixed the shots, the director writes only their creative fields (plan section 6.1). A replan after page edits keeps the whole-draft
  // format (6.5); a replan after an edited outline writes the creative fields of the changed shots only.
  const outline = replan?.outline ?? null, creative = Boolean(k.director.preparation?.outline.structure) && (!replan || Boolean(outline));
  const redo = outline ? { draft: replan!.draft, shots: outline.redo, changes: Object.fromEntries(outline.changes.filter(change => change.fields.length).map(change => [shotIdOf(change.index), change.fields.map(field => MV_OUTLINE_SEGMENT_FIELD_LABELS[field])])) } : null;
  // A rewrite is told only what it can change: the findings of the shots it rewrites and of the answer or the whole film, not the advice the compile gives on kept shots. An answer refused
  // as a whole (not parsed) is told every finding: the entry that broke it may be a shot it was not asked to write, and nothing else says why the answer was refused.
  const told = lastCompile ? lastCompile.findings.filter(finding => !outline || !lastCompile.parsed || finding.shot_id === null || outline.redo.includes(finding.shot_id)) : null;
  const prompt = creative ? buildDirectorCreativePrompt({ skill_text: k.skill.text, facts: k.director, attempt, previous: told ? { findings: told } : null, ...(redo ? { redo } : {}) })
    : buildDirectorPrompt({ skill_text: k.skill.text, facts: k.director, attempt, previous, ...(replan ? { replan: { draft: replan.draft, edits: replan.edits.shots, note: replan.edits.note } } : {}) });
  const edits = replan ? (k.director.preparation ? replan.edits.shots : replan.edits.shots.filter(edit => edit.lip_sync !== undefined).map(edit => ({ shot_id: edit.shot_id, lip_sync: edit.lip_sync }))) : null;
  const targets = outline ? outline.redo : replan?.edits.note ? replan.draft.shots.map(shot => shot.id) : replan?.edits.shots.map(edit => edit.shot_id) ?? [];
  // A storyboard from an older outline that could not be carried over (assetReplanContextOf gave none): the whole storyboard is written again, and the row says so.
  const board = k.aspect_view?.storyboard?.preparation, afresh = !replan && Boolean(board && k.preparation?.outline_version_id && board.outline_version_id !== k.preparation.outline_version_id);
  return { decision: run({ step: stepOf(facts), job_key: genKey(MV_JOB.director, gen), label: outline ? `导演按修改后的大纲重写 ${shotListText(outline.redo)}（第 ${attempt} 次）` : replan ? `导演按页面修改重排分镜（第 ${attempt} 次）` : afresh ? `导演按修改后的大纲重写全部镜头（第 ${attempt} 次）` : `导演出分镜（第 ${attempt} 次）`, capability: "omp", max_attempts: DIRECTOR_MAX_ATTEMPTS,
    payload: { project_id: facts.production.project_id, prompt, role: "Director", title: outline ? `导演重写镜头 ${attempt}` : replan ? `导演重排分镜 ${attempt}` : `导演出分镜 ${attempt}`, schema: creative ? "mv-director-creative-v1" : "mv-director-draft-v1", attempt, brief_sha256: facts.production.brief_sha256, ...(pass.stamp ? { preparation_stamp: pass.stamp } : {}),
      ...(replan ? { edits_stamp: editsStamp(replan.edits), edits, ...(k.director.preparation ? { base_draft: replan.draft, target_shot_ids: targets } : {}), ...(outline ? { outline_rebase: editsStamp(replan.edits) } : {}) } : {}) } }) };
}

/** The image work group the next key frame goes into: a new work after every KEYFRAMES_PER_WORK key frame jobs of the round (any attempt may have been submitted, so every row counts). */
export const keyframeWorkGroup = (roundRows: readonly AutopilotJobRow[]): number => Math.floor(roundRows.filter(row => keyframeShotOf(row.job_key) !== null || assetImageOf(row.job_key) !== null).length / KEYFRAMES_PER_WORK);

type FrameSpec = DirectorChoice["keyframes"][string];
/**
 * The first frame of a shot that is already made: the passed row of this pass's own job, or one that was made for exactly this picture (shot, route, description, singer) in any pass or
 * round, so a replan pays only for the shots whose picture changed.
 */
export function reusableKeyframe(jobs: readonly AutopilotJobRow[], shotId: string, spec: FrameSpec, own: { key: string; round: number }): AutopilotJobRow | null {
  return [...jobs].reverse().find(row => keyframeShotOf(row.job_key) === shotId && isPassedJob(row) && resultOf<KeyframeResult>(row)?.material_id
    && ((row.job_key === own.key && row.round === own.round)
      || (row.intent.route === spec.route && row.intent.prompt === spec.prompt && (row.intent.singer_subject_id ?? null) === (spec.singer_subject_id ?? null) && snapshotHash(row.intent.assets ?? null) === snapshotHash(spec.assets ?? null)))) ?? null;
}

function keyframeDecision(facts: MvFacts, brief: MvBrief, choice: DirectorChoice, gen: number, replan: ReplanContext | null): Decision | null {
  const k = facts.kind_facts, jobs = roundJobs(facts);
  for (const shotId of choice.shot_ids) {
    const spec = choice.keyframes[shotId]!, key = keyframeJobKey(shotId, gen), last = latestJob(jobs, key);
    const force = replan?.edits.shots.some(edit => edit.shot_id === shotId && edit.regenerate_frame);
    if (force ? last && isPassedJob(last) : reusableKeyframe(facts.jobs, shotId, spec, { key, round: facts.production.round })) continue;
    if (last && isOpenJob(last)) return openDecision(last, facts);
    const tries = facts.jobs.filter(job => job.round === facts.production.round && keyframeShotOf(job.job_key) === shotId && ["passed", "passed_with_issues", "failed"].includes(job.state));
    const attempts = brief.flow_version === "script_first" ? tries.length : countedAttempts(facts.jobs, key, facts.production.round);
    if (attempts >= KEYFRAME_MAX_ATTEMPTS)
      return { kind: "wait_user", waiting: waiting("retry_round", brief.flow_version === "script_first" ? `镜头 ${shotId} 本轮首帧已尝试 ${attempts} 次（成功 ${tries.filter(isPassedJob).length} 次），达到上限。新请求尚未生成，点「再来一轮」或结束制作` : `镜头 ${shotId} 的首帧 ${KEYFRAME_MAX_ATTEMPTS} 次都没生成成功：${last?.outcome?.message ?? "没有成功"}。点「再来一轮」，或结束这次制作`, { href: k.href }) };
    if (facts.caps && facts.spend.keyframes >= facts.caps.keyframes)
      return { kind: "wait_user", waiting: waiting("raise_budget", `首帧图片已用满开工时确认的 ${facts.caps.keyframes} 张。在页面上加张数后继续`, { href: k.href, cap: "keyframes" }) };
    return run({ step: stepOf(facts), job_key: key, label: `镜头 ${shotId} 首帧`, max_attempts: KEYFRAME_MAX_ATTEMPTS, coins_estimate: null,
      payload: { shot_id: shotId, route: spec.route, prompt: spec.prompt, singer_subject_id: spec.singer_subject_id, aspect: brief.aspect, ...(spec.assets ? { assets: spec.assets, assets_digest: k.preparation?.assets_digest } : {}), seed_offset: attempts, work_group: keyframeWorkGroup(jobs) } });
  }
  return null;
}

/**
 * Step 3: what is the next thing to do before the storyboard stands on the page. With a `replan` (the user changed the pushed storyboard) it is the same pipeline in the next generation: the
 * director draws the draft again, the changed shots get new first frames, and the new plan is pushed.
 */
export function planCast(facts: MvFacts, replan: ReplanContext | null = null): Decision {
  const brief = facts.production.brief as MvBrief, k = facts.kind_facts, p = facts.production, jobs = roundJobs(facts);
  const stamp = brief.flow_version === "script_first" ? snapshotHash({ outline: k.preparation?.outline_version_id, assets: k.preparation?.assets_digest, edits: replan ? editsStamp(replan.edits) : null }) : null;
  const passes = jobs.filter(job => baseKeyOf(job.job_key) === MV_JOB.director || baseKeyOf(job.job_key) === MV_JOB.compile);
  const same = stamp ? [...passes].reverse().find(job => job.intent.preparation_stamp === stamp) : null;
  let gen = 0;
  if (stamp && same) gen = genOf(same.job_key);
  else if (stamp && passes.length) gen = Math.max(...passes.map(job => genOf(job.job_key))) + 1;
  else if (!stamp && replan) gen = castGeneration(facts.jobs, p.round);
  const pass: CastPass = { gen, replan, stamp };
  if (!stamp && replan && gen >= 2) {
    // The pass before pushed a plan for these very edits and the page still shows them as pending (the plan did not change anything): do not loop, ask the user.
    const before = (latestJob(jobs, genKey(MV_JOB.director, gen - 1))?.intent as { edits_stamp?: string } | undefined)?.edits_stamp;
    if (before === editsStamp(replan.edits))
      return { kind: "wait_user", waiting: waiting("retry_round", "已经按你的修改重排并推送了分镜，但页面上的修改还显示没有处理（新分镜可能和原来一样）。点「再来一轮」重新重排，或结束这次制作", { href: k.href }) };
  }
  if (brief.flow_version !== "script_first") {
  const fixedId = brief.singer.mode === "fixed" ? brief.singer.subject_id : null;
  if (fixedId) {
    const singer = k.singers.find(item => item.subject_id === fixedId);
    if (!singer || !singer.ready)
      return { kind: "wait_user", waiting: waiting("singer_image", singer ? `歌手「${singer.name}」还差：${singer.missing.join("；") || "确认形象和人物卡"}。去歌手库补好后会自动继续` : "歌手库里找不到指定的歌手，请换一位或恢复它", { href: k.singer_href }) };
  } else if (brief.singer.mode === "auto" && brief.type === "singing" && !k.singers.some(item => item.ready))
    return { kind: "wait_user", waiting: waiting("singer_image", "歌手库里还没有已确认形象的歌手。先去确认一位的形象，会自动继续", { href: k.singer_href }) };

  if (brief.singer.mode !== "scene_only") {
    const single = ensureJob(facts, { step: stepOf(facts), job_key: MV_JOB.singer, label: "确定歌手", capability: "runtime", owner: "system", max_attempts: 1,
      payload: { mode: brief.singer.mode, subject_id: fixedId, song_id: p.song_id } }, "确定歌手没成功");
    if (single) return single;
  }
  }
  const draw = directorDraw(facts, brief, pass);
  if ("decision" in draw) return draw.decision;
  const choice = draw.choice, frames = keyframeDecision(facts, brief, choice, gen, replan);
  if (frames) return frames;

  const refs: Record<string, { material_id: string; sha256: string }> = {};
  for (const shotId of choice.shot_ids) {
    const force = replan?.edits.shots.some(edit => edit.shot_id === shotId && edit.regenerate_frame);
    const done = resultOf<KeyframeResult>(force ? latestJob(jobs, keyframeJobKey(shotId, gen)) : reusableKeyframe(facts.jobs, shotId, choice.keyframes[shotId]!, { key: keyframeJobKey(shotId, gen), round: p.round }));
    if (done) refs[shotId] = { material_id: done.material_id, sha256: done.sha256 };
  }
  const written = ensureJob(facts, { step: stepOf(facts), job_key: genKey(MV_JOB.planWrite, gen), label: replan ? "写重排后的分镜方案文件" : "写分镜方案文件", capability: "runtime", owner: "system", max_attempts: 2,
    payload: { draft: choice.draft, repair: choice.repair, refs, ...(choice.prompt_enhancements ? { prompt_enhancements: choice.prompt_enhancements } : {}), ...(replan && !replan.edits.note && k.aspect_view?.storyboard ? { preserve: { plan_version: k.aspect_view.storyboard.plan_version, plan_digest: k.aspect_view.storyboard.plan_digest,
      shot_ids: choice.shot_ids.filter(id => !replan.edits.shots.some(edit => edit.shot_id === id) && !replan.outline?.redo.includes(id)),
      // After an edited outline a kept shot whose picture changed anyway (a person or scene picture confirmed again in step 4) is simply not carried over, instead of failing the write.
      ...(replan.outline ? { only_unchanged: true } : {}) } } : {}) } }, "写方案文件没成功");
  if (written) return written;
  const file = resultOf<PlanWriteResult>(latestJob(jobs, genKey(MV_JOB.planWrite, gen)));
  if (!file) return { kind: "blocked", reason: "MV_PLAN_FILE_MISSING", waiting: waiting("environment", "方案文件的写入结果读不到", { href: k.href }) };
  const sceneOnly = brief.flow_version !== "script_first" && brief.singer.mode === "scene_only", singerArgs = sceneOnly ? ["--scene-only"] : file.singer_subject_id ? ["--singer", file.singer_subject_id] : [];
  const base = ["mv", "plan", "--run-root", p.run_root ?? "", "--plan-file", file.plan_file, ...singerArgs, "--type", brief.flow_version === "script_first" ? "story" : brief.type];
  const checked = ensureJob(facts, { step: stepOf(facts), job_key: genKey(MV_JOB.planCheck, gen), label: "检查分镜方案（不花钱）", capability: "cli", owner: "system", max_attempts: 2, payload: { command: [...base, "--dry-run"] } }, "分镜方案没通过 mv plan 的检查");
  if (checked) return checked;
  return ensureJob(facts, { step: stepOf(facts), job_key: genKey(MV_JOB.planPush, gen), label: replan ? "把重排后的分镜推到页面" : "冻结方案并把分镜推到页面", capability: "cli", owner: "system", max_attempts: 2,
    payload: { command: ["mv", "auto", "--song", p.song_id ?? "", "--aspect", p.aspect ?? "", "--run-root", p.run_root ?? "", "--plan-file", file.plan_file, ...singerArgs, "--type", brief.flow_version === "script_first" ? "story" : brief.type, "--rework", "reseed_then_agent", "--skip-drafts"], ok_exit_codes: [21] } },
    "推送分镜没成功") ?? { kind: "blocked", reason: "MV_STORYBOARD_NOT_PUSHED", waiting: waiting("environment", "方案已冻结并推送，但页面上还看不到这份分镜；会自动再看一次", { href: k.href }) };
}
