/**
 * Pure model of the MV wizard (docs/product-spec.md 3.3 and 11.3): the eight user steps over the Runtime's seven MV stages, the per-shot lip-sync warnings computed on
 * the toggles the user sees (the saved pending edits, then the unsaved draft), the storyboard confirm blockers and the body of the human-only edits PUT.
 * No React, no network: MvStepBodies.tsx and the footer of the page call these, tests/web-sop-wizard-mv-model.test.ts covers them. Every user-facing text is Chinese.
 *
 * The steps follow web-split.md: storyboard_confirm -> 分镜, sample_generation -> 镜头视频, sample_confirm -> 确认样片, final_generation + mv_confirm -> 成片审片,
 * clips_select + platform_drafts -> 交付; 选歌与类型, 选段 and 人物与场景 have no Runtime stage and read as done once the run has a storyboard (or its phase is past them).
 */
import type { SopWizardStepState } from "@acp/contract/sop";
import type { PipelineJob } from "@acp/contract/pipeline";
import {
  AVS_TEMPLATE_IDS, AvsTemplateParams, MV_FPS, MV_TYPE_LABELS, mvLipSyncShotWarnings, mvSampleShotForProgress,
  type AvsRenderMode, type MvRenderStrategy, type AvsTemplateId, type MvAspectView, type MvShotWarning, type MvStageKey, type MvStageView, type MvStoryboardEdits, type MvStoryboardShot, type MvStoryboardView, type MvType,
  type PutMvStoryboardEditsInput,
} from "@acp/contract/video";
import { mvPipelineStages } from "../../mv/mv-pipeline-view.ts";
import {
  aspectLabel, formatClock, mvConfirmBlocker, proposalOfAspect, sampleDecisionGate, storyboardConfirmGate,
} from "../../mv/mv-model.ts";

export type { SopWizardStepState, MvShotWarning };

export const MV_WIZARD_STEP_IDS = ["song", "window", "cast", "storyboard", "shots", "samples", "review", "delivery"] as const;
export type MvWizardStepId = typeof MV_WIZARD_STEP_IDS[number];
export type MvWizardOwner = "user" | "agent" | "system";
export const MV_WIZARD_STEP_LABELS: Record<MvWizardStepId, string> = {
  song: "选歌与类型", window: "选段", cast: "人物与场景", storyboard: "分镜", shots: "镜头视频", samples: "确认样片", review: "成片审片", delivery: "交付",
};
/** The steps where only the user's own click lets the run go on (the step bar shows a lock). */
export const MV_WIZARD_HUMAN_GATES: readonly MvWizardStepId[] = ["cast", "storyboard", "samples", "review"];
const NOMINAL_OWNERS: Record<MvWizardStepId, MvWizardOwner> = { song: "user", window: "agent", cast: "user", storyboard: "user", shots: "agent", samples: "user", review: "user", delivery: "system" };
/** The Runtime stages behind a step that has any. */
export const MV_WIZARD_STAGES: Partial<Record<MvWizardStepId, readonly MvStageKey[]>> = {
  storyboard: ["storyboard_confirm"], shots: ["sample_generation"], samples: ["sample_confirm"], review: ["final_generation", "mv_confirm"], delivery: ["clips_select", "platform_drafts"],
};
/** Short type names for the bar (the cards use the full MV_TYPE_LABELS). */
export const MV_TYPE_SHORT_LABELS: Record<MvType, string> = { story: "故事", singing: "演唱", dance: "跳舞" };

export interface MvWizardNext { actor: "user" | "agent" | "system" | "none"; label: string; command: string | null }
export interface MvWizardStep {
  id: MvWizardStepId;
  label: string;
  state: SopWizardStepState;
  owner: MvWizardOwner;
  human_gate: boolean;
  summary: string;
  blockers: string[];
  next: MvWizardNext;
}
export interface MvWizardModel {
  steps: MvWizardStep[];
  current: MvWizardStepId;
  /** Computed with mvLipSyncShotWarnings on the effective toggles (saved pending edits, then the unsaved draft). */
  warnings: MvShotWarning[];
  /** The page holds changes that are not saved yet (a toggle or a note). */
  dirty: boolean;
  can_confirm_storyboard: boolean;
  confirm_blockers: string[];
  /** Added: the MV type the page shows (the storyboard's, else the aspect's, else singing: older runs read as singing). */
  type: MvType;
  /** Added: the user saved edits that the agent has not replanned yet. */
  pending: boolean;
  /** Added: the effective lip-sync toggle of every shot. */
  toggles: Record<string, boolean>;
  /** Added: the unsaved changes can be handed to the agent (dirty and no save blocker). */
  can_save: boolean;
  /** Added: why the changes cannot be saved yet (lip-sync over an instrumental gap or without a person). */
  save_blockers: string[];
}
export const OFFLINE_MODES: Record<AvsRenderMode, string> = {
  code_motion: "代码模板", ai_video: "AI 片段", hybrid_composite: "混合编排",
};

export function offlineMode(value?: { render_mode?: AvsRenderMode; execution_backend?: string } | null) {
  return value?.execution_backend === "avs_local" || value?.render_mode === "code_motion" ? value.render_mode ?? "code_motion" : undefined;
}

export const shotStrategy = (shot: MvStoryboardShot): MvRenderStrategy =>
  shot.kind === "prerendered_clip" ? "ai_video" : "code_motion";

export function strategiesForMode(shots: readonly MvStoryboardShot[], mode: AvsRenderMode): Record<string, MvRenderStrategy> {
  const chorus = shots.filter(shot => shot.section_label === "chorus").length;
  const hasMix = new Set(shots.map(shotStrategy)).size === 2;
  return Object.fromEntries(shots.map((shot, index) => {
    const useClip = chorus && chorus < shots.length ? shot.section_label === "chorus" : index % 2 === 1;
    const mixed = hasMix ? shotStrategy(shot) : useClip ? "ai_video" : "code_motion";
    return [shot.id, mode === "hybrid_composite" ? mixed : mode];
  }));
}

export interface AvsShotTemplateDraft {
  render_strategy?: MvRenderStrategy;
  template_id?: AvsTemplateId;
  seed?: number;
  template_params_text?: string;
}

export interface MvWizardInput {
  aspect: MvAspectView;
  storyboard: MvStoryboardView | null;
  edits: MvStoryboardEdits | null;
  /** shot_id -> lip_sync toggled on the page and not saved yet. */
  draft: Record<string, boolean>;
  /** Added: unsaved per-shot notes and the unsaved overall note (a change makes the page dirty). */
  draft_notes?: Record<string, string>;
  draft_note?: string;
  /** Unsaved AVS code-motion template/seed/params rework edits per shot. */
  draft_templates?: Record<string, AvsShotTemplateDraft>;
  preflight_reviewed?: boolean;
  preflight_preview_ready?: boolean;
}

// ---- edits ----------------------------------------------------------------------------------------------------------------------------------------
/** The saved edits that still wait for the agent (a pending set made against this very storyboard); a stale or applied set no longer changes what the page shows. */
export function activeEdits(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined): MvStoryboardEdits | null {
  if (!edits || edits.status !== "pending") return null;
  if (storyboard && edits.storyboard_id !== storyboard.storyboard_id) return null;
  if (!edits.shots.length && !edits.note?.trim()) return null; // saved empty: the user cleared the edits, nothing waits for the agent
  return edits;
}
/** The newer of two reads of the edits (the storyboard view carries one, the edits route another): by update time, a set of another storyboard never wins. */
export function newestEdits(storyboard: MvStoryboardView | null, ...reads: Array<MvStoryboardEdits | null | undefined>): MvStoryboardEdits | null {
  const fit = reads.filter((edits): edits is MvStoryboardEdits => Boolean(edits) && (!storyboard || edits!.storyboard_id === storyboard.storyboard_id));
  return fit.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] ?? null;
}
/** Lip-sync of every shot as saved: the plan's value, overridden by a pending saved edit. */
export function savedToggles(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined): Record<string, boolean> {
  const pending = activeEdits(storyboard, edits), out: Record<string, boolean> = {};
  for (const shot of storyboard?.shots ?? []) {
    const edit = pending?.shots.find(entry => entry.shot_id === shot.id);
    out[shot.id] = edit?.lip_sync ?? shot.lip_sync;
  }
  return out;
}
/** What the page shows and checks: the saved toggles overridden by the unsaved draft (a draft entry for an unknown shot is ignored). */
export function effectiveToggles(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined, draft: Record<string, boolean>): Record<string, boolean> {
  const out = savedToggles(storyboard, edits);
  for (const id of Object.keys(out)) if (draft[id] !== undefined) out[id] = draft[id]!;
  return out;
}
/** The saved per-shot notes of the pending edits. */
export function savedNotes(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of activeEdits(storyboard, edits)?.shots ?? []) if (entry.note) out[entry.shot_id] = entry.note;
  return out;
}
export const savedNote = (storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined): string => activeEdits(storyboard, edits)?.note?.trim() ?? "";

/** Warnings of the toggles in effect, with the storyboard's vocal segments (without them the instrumental check is skipped: unknown is not a warning). */
export function shotWarnings(storyboard: MvStoryboardView | null, toggles: Record<string, boolean>): MvShotWarning[] {
  if (!storyboard) return [];
  return mvLipSyncShotWarnings(storyboard.shots.map(shot => ({ id: shot.id, lip_sync: toggles[shot.id] ?? shot.lip_sync, has_person: shot.has_person, start_frame: shot.start_frame, end_frame: shot.end_frame })),
    storyboard.vocal_segments ?? null);
}
/** True when the draft differs from what is saved (toggles, per-shot notes, overall note, or AVS template rework fields). */
export function isDirty(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined, draft: Record<string, boolean>, notes: Record<string, string> = {}, note?: string, draftTemplates: Record<string, AvsShotTemplateDraft> = {}): boolean {
  const saved = savedToggles(storyboard, edits), savedText = savedNotes(storyboard, edits);
  if (Object.keys(saved).some(id => draft[id] !== undefined && draft[id] !== saved[id])) return true;
  if (Object.keys(notes).some(id => (notes[id] ?? "").trim() !== (savedText[id] ?? ""))) return true;
  if (storyboard) {
    for (const shot of storyboard.shots) {
      const tpl = draftTemplates[shot.id];
      if (!tpl) continue;
      const savedEdit = activeEdits(storyboard, edits)?.shots.find(entry => entry.shot_id === shot.id);
      if (tpl.render_strategy !== undefined && tpl.render_strategy !== (savedEdit?.render_strategy ?? shotStrategy(shot))) return true;
      if ((tpl.render_strategy ?? savedEdit?.render_strategy ?? shotStrategy(shot)) === "ai_video") continue;
      if (tpl.template_id !== undefined && tpl.template_id !== (savedEdit?.template_id ?? shot.template_id)) return true;
      if (tpl.seed !== undefined && tpl.seed !== (savedEdit?.seed ?? shot.seed)) return true;
      if (tpl.template_params_text !== undefined) {
        const base = JSON.stringify(savedEdit?.template_params ?? shot.template_params ?? {});
        if (tpl.template_params_text.trim() !== base) return true;
      }
    }
  }
  return note !== undefined && note.trim() !== savedNote(storyboard, edits);
}

function parseTemplateParamsText(raw: string): { ok: true; value: AvsTemplateParams } | { ok: false; message: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { ok: false, message: "模板参数必须是合法 JSON 对象" };
  }
  const parsed = AvsTemplateParams.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "模板参数不符合安全规范" };
  }
  return { ok: true, value: parsed.data };
}

/**
 * The body of PUT /songs/:id/mv/:aspect/storyboard-edits: every shot whose effective lip-sync differs from the frozen plan, plus the notes and AVS template edits.
 * An empty list clears the edits.
 */
export function buildEditsInput(input: {
  storyboard: MvStoryboardView; edits: MvStoryboardEdits | null | undefined; draft: Record<string, boolean>; notes?: Record<string, string>; note?: string; draft_templates?: Record<string, AvsShotTemplateDraft>;
}): PutMvStoryboardEditsInput {
  const { storyboard, edits, draft } = input;
  const toggles = effectiveToggles(storyboard, edits, draft), kept = savedNotes(storyboard, edits), notes = { ...kept, ...input.notes };
  const shots: PutMvStoryboardEditsInput["shots"] = [];
  for (const shot of storyboard.shots) {
    const text = (notes[shot.id] ?? "").trim(), lip = toggles[shot.id] ?? shot.lip_sync;
    const saved = activeEdits(storyboard, edits)?.shots.find(edit => edit.shot_id === shot.id);
    const assets = saved ? { ...(saved.person_asset_id !== undefined ? { person_asset_id: saved.person_asset_id } : {}), ...(saved.supporting_person_asset_ids !== undefined ? { supporting_person_asset_ids: saved.supporting_person_asset_ids } : {}), ...(saved.scene_asset_id ? { scene_asset_id: saved.scene_asset_id } : {}), ...(saved.regenerate_frame ? { regenerate_frame: true as const } : {}), ...(saved.regenerate_video ? { regenerate_video: true as const } : {}) } : {};
    const draftTpl = input.draft_templates?.[shot.id];
    const strategy = draftTpl?.render_strategy ?? saved?.render_strategy ?? shotStrategy(shot);
    const templateId = draftTpl?.template_id ?? saved?.template_id;
    const seed = draftTpl?.seed ?? saved?.seed;
    let templateParams = saved?.template_params;
    if (draftTpl?.template_params_text !== undefined) {
      const checked = parseTemplateParamsText(draftTpl.template_params_text);
      if (checked.ok) templateParams = checked.value;
    }
    const tplPatch = {
      ...(strategy !== shotStrategy(shot) ? { render_strategy: strategy } : {}),
      ...(strategy === "ai_video" ? {} : {
        ...(templateId !== undefined && templateId !== shot.template_id ? { template_id: templateId } : {}),
        ...(seed !== undefined && seed !== shot.seed ? { seed } : {}),
        ...(templateParams !== undefined && JSON.stringify(templateParams) !== JSON.stringify(shot.template_params ?? {}) ? { template_params: templateParams } : {}),
      }),
    };
    if (lip === shot.lip_sync && !text && !Object.keys(assets).length && !Object.keys(tplPatch).length) continue;
    shots.push({ shot_id: shot.id, ...assets, ...tplPatch, ...(lip !== shot.lip_sync ? { lip_sync: lip } : {}), ...(text ? { note: text.slice(0, 500) } : {}) });
  }
  const overall = (input.note ?? savedNote(storyboard, edits)).trim();
  return { storyboard_id: storyboard.storyboard_id, plan_digest: storyboard.plan_digest, shots, ...(overall ? { note: overall.slice(0, 2000) } : {}) };
}

// ---- steps ----------------------------------------------------------------------------------------------------------------------------------------
const STAGE_STEP_STATE: Record<MvStageView["state"], SopWizardStepState> = { pending: "not_started", running: "running", waiting_user: "waiting_user", done: "done", blocked: "failed", skipped: "done" };
const stageStepState = (stage: MvStageView): SopWizardStepState => stage.state === "running" && stage.stalled ? "stalled" : STAGE_STEP_STATE[stage.state];
/** Runtime run phases in order (the last two, reconcile_required and blocked, are not progress); the early steps read their state from them before a storyboard exists. */
const PHASE_ORDER = ["init", "source_locked", "aspect_missing", "window_selected", "plan_needed", "plan_frozen", "prepared", "generating", "rework_needed", "shots_settled", "assembled", "qc_done",
  "final_reviewed", "final_selected", "proposed", "awaiting_storyboard_confirmation", "awaiting_sample_confirmation", "awaiting_human_confirmation", "user_rejected", "confirmed", "attached", "done"];
const phaseAtLeast = (phase: string | null, at: string): boolean => phase !== null && PHASE_ORDER.indexOf(phase) >= PHASE_ORDER.indexOf(at);
const STATE_WORDS: Record<SopWizardStepState, string> = { not_started: "未开始", running: "进行中", waiting_user: "等你确认", stalled: "可能停滞", failed: "失败", done: "已完成", needs_redo: "需重做", canceled: "已结束" };

interface Lead { state: SopWizardStepState; owner: MvWizardOwner; stage: MvStageView | null }
/** The state of a step that has Runtime stages: the first open stage decides (an ended run reads canceled where a stage did not finish). */
function stageLead(aspect: MvAspectView, id: MvWizardStepId): Lead {
  const keys = MV_WIZARD_STAGES[id] ?? [];
  const present = keys.map(key => aspect.stages.find(stage => stage.key === key)).filter((stage): stage is MvStageView => Boolean(stage));
  if (!present.length) return { state: aspect.closure ? "canceled" : "not_started", owner: NOMINAL_OWNERS[id], stage: null };
  const last = present[present.length - 1]!;
  if (aspect.closure) return present.every(stage => stage.state === "done") ? { state: "done", owner: last.owner, stage: last } : { state: "canceled", owner: NOMINAL_OWNERS[id], stage: null };
  const open = present.filter(stage => stage.state !== "done" && stage.state !== "skipped");
  if (!open.length) return { state: "done", owner: last.owner, stage: last };
  const active = open.find(stage => stage.state !== "pending") ?? open[0]!;
  return { state: stageStepState(active), owner: active.owner, stage: active };
}
/** 选歌与类型, 选段, 人物与场景: no Runtime stage; done once the run has a storyboard or its phase is past them. */
function earlyLead(aspect: MvAspectView, storyboard: MvStoryboardView | null, id: "song" | "window" | "cast"): Lead {
  const phase = aspect.phase, owner = NOMINAL_OWNERS[id];
  if (id === "cast" && offlineMode(storyboard)) return { state: "done", owner, stage: null };
  if (id === "cast" && storyboard && !storyboard.cast_confirmation && !storyboard.confirmation && !aspect.closure) return { state: "waiting_user", owner: "user", stage: null };
  const windowDone = Boolean(storyboard) || phaseAtLeast(phase, "window_selected"), castDone = storyboard ? Boolean(storyboard.cast_confirmation || storyboard.confirmation) : phaseAtLeast(phase, "plan_frozen");
  const done = id === "song" ? aspect.started : id === "window" ? windowDone : castDone;
  if (done) return { state: "done", owner, stage: null };
  if (aspect.closure) return { state: "canceled", owner, stage: null };
  if (id === "song" || !aspect.started) return { state: "not_started", owner, stage: null };
  if (id === "cast" && !windowDone) return { state: "not_started", owner, stage: null };
  return { state: "running", owner: "agent", stage: null };
}

/**
 * What the cast step says when the storyboard has no matched singer: only what the shots really are (how many have a person, how many lip-sync), never a claim about what
 * the user asked for. A storyboard with nobody on screen reads as scene-only; one with people says they follow the shot descriptions.
 */
export function noSingerText(storyboard: Pick<MvStoryboardView, "shots">): string {
  const shots = storyboard.shots, people = shots.filter(shot => shot.has_person !== false).length, lip = shots.filter(shot => shot.lip_sync).length;
  if (shots.length === 0) return "分镜里还没有镜头，人物与场景要等分镜出来才知道。";
  if (people === 0) return `这份分镜的 ${shots.length} 个镜头里都没有人物（纯场景），所以没有匹配固定歌手${lip ? `；其中 ${lip} 镜开了对口型，需要先在分镜里关掉，或让 Agent 加上人物` : "，也没有镜头对口型"}。`;
  return `这份分镜有 ${people} 个镜头里有人物，${lip} 个镜头对口型；这次没有匹配固定歌手，人物按分镜里每镜的画面描述出现。想用固定歌手，告诉 Agent。`;
}

export const mvTypeOf =(aspect: Pick<MvAspectView, "mv_type">, storyboard: Pick<MvStoryboardView, "mv_type"> | null): MvType => storyboard?.mv_type ?? aspect.mv_type ?? "singing";
/** The window of the run as 「1:02–1:34」 (absolute song time), else null. */
export function windowRange(storyboard: Pick<MvStoryboardView, "window"> | null | undefined): string | null {
  return storyboard?.window ? `${formatClock(storyboard.window.start_frame / MV_FPS)}–${formatClock(storyboard.window.end_frame / MV_FPS)}` : null;
}
const DECISION_LABELS: Partial<Record<MvWizardStepId, string>> = { cast: "确认人物与场景", storyboard: "确认分镜和预计费用", samples: "确认样片", review: "确认 MV，存草稿", delivery: "勾选要发布的短视频" };
const WAITING_DETAILS: Record<MvWizardStepId, string> = {
  song: "开始这支 MV", window: "选出约 30 秒的窗口", cast: "准备人物与场景并提交分镜方案", storyboard: "提交分镜方案和费用估算", shots: "生成全部镜头",
  samples: "登记样片", review: "拼接成片", delivery: "存平台草稿",
};

// ---- shot facts shared by the timeline and the table ----------------------------------------------------------------------------------------------
export type MvShotKindKey = "sing" | "perform" | "story" | "empty";
export const MV_SHOT_KIND_LABELS: Record<MvShotKindKey, string> = { sing: "演唱", perform: "表演", story: "剧情", empty: "空镜" };
/** The kind a shot shows (from picture and performance; the lip-sync toggle is shown apart from it): insert shots are 空镜, sing shots 演唱, the rest 表演 (studio) or 剧情. */
export function shotKind(shot: Pick<MvStoryboardShot, "picture" | "performance">): { key: MvShotKindKey; label: string } {
  const key: MvShotKindKey = shot.picture === "insert_shot" ? "empty" : shot.performance === "sing" ? "sing" : shot.performance === "speak" ? "story" : shot.picture === "studio" ? "perform" : "story";
  return { key, label: MV_SHOT_KIND_LABELS[key] };
}
/** 「演唱 4 · 表演 3 · 剧情 1 · 空镜 2」: how many shots of each kind, in a fixed order, kinds with no shot left out. */
export function shotKindMix(shots: ReadonlyArray<Pick<MvStoryboardShot, "picture" | "performance">>): Array<{ key: MvShotKindKey; label: string; count: number }> {
  return (["sing", "perform", "story", "empty"] as const).map(key => ({ key, label: MV_SHOT_KIND_LABELS[key], count: shots.filter(shot => shotKind(shot).key === key).length })).filter(item => item.count > 0);
}
export const shotSeconds = (shot: Pick<MvStoryboardShot, "start_frame" | "end_frame">): number => (shot.end_frame - shot.start_frame) / MV_FPS;
/** 「1:02–1:05.5」 : the shot's span on the song clock. */
export function shotSpan(shot: Pick<MvStoryboardShot, "start_frame" | "end_frame">): string {
  const at = (frame: number): string => { const seconds = frame / MV_FPS, whole = Math.floor(seconds), tenth = Math.round((seconds - whole) * 10) / 10; return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}${tenth ? `.${String(tenth).slice(2)}` : ""}`; };
  return `${at(shot.start_frame)}–${at(shot.end_frame)}`;
}
/** True where a vocal segment overlaps the shot (unknown vocal segments read as true: nothing is claimed). */
export function shotHasVocal(shot: Pick<MvStoryboardShot, "start_frame" | "end_frame">, vocal: ReadonlyArray<{ start_frame: number; end_frame: number }> | null | undefined): boolean {
  if (!vocal) return true;
  return vocal.some(range => range.end_frame > shot.start_frame && range.start_frame < shot.end_frame);
}
export const shotCoins = (storyboard: Pick<MvStoryboardView, "estimate">, shotId: string): number | null => storyboard.estimate.shots.find(row => row.shot_id === shotId)?.coins_per_attempt ?? null;

/**
 * The warnings the page shows: recomputed on the toggles in effect, plus the Runtime's own warnings for shots whose toggle is the one the Runtime computed them for
 * (the plan's toggle for the storyboard's warnings, the saved toggle for the saved edits' warnings): the Runtime may know vocal or person facts the page was not sent.
 */
export function mergedWarnings(storyboard: MvStoryboardView | null, edits: MvStoryboardEdits | null | undefined, draft: Record<string, boolean>): MvShotWarning[] {
  if (!storyboard) return [];
  const toggles = effectiveToggles(storyboard, edits, draft), saved = savedToggles(storyboard, edits), pending = activeEdits(storyboard, edits);
  const out = shotWarnings(storyboard, toggles), seen = new Set(out.map(item => `${item.shot_id}:${item.code}`));
  const add = (warning: MvShotWarning): void => { const key = `${warning.shot_id}:${warning.code}`; if (!seen.has(key)) { seen.add(key); out.push(warning); } };
  const plan = new Map(storyboard.shots.map(shot => [shot.id, shot.lip_sync]));
  for (const warning of storyboard.lip_sync.shot_warnings ?? []) if (toggles[warning.shot_id] === true && toggles[warning.shot_id] === plan.get(warning.shot_id) && draft[warning.shot_id] === undefined && saved[warning.shot_id] === plan.get(warning.shot_id)) add(warning);
  for (const warning of pending?.shot_warnings ?? []) if (toggles[warning.shot_id] === true && draft[warning.shot_id] === undefined && saved[warning.shot_id] === true) add(warning);
  const order = new Map(storyboard.shots.map((shot, index) => [shot.id, index]));
  return out.sort((a, b) => (order.get(a.shot_id) ?? 0) - (order.get(b.shot_id) ?? 0));
}
/** What the check panel lists as passed (only facts the page can state). */
export function passedChecks(storyboard: MvStoryboardView | null, warnings: readonly MvShotWarning[]): string[] {
  if (!storyboard || !storyboard.shots.length) return [];
  const out: string[] = [];
  const seconds = storyboard.shots.map(shotSeconds), lip = storyboard.shots.filter(shot => shot.lip_sync).length;
  out.push(`${storyboard.shots.length} 个镜头首尾相接，共 ${Number(seconds.reduce((sum, value) => sum + value, 0).toFixed(1))} 秒`);
  if (!warnings.some(item => item.code === "instrumental") && lip > 0 && storyboard.vocal_segments) out.push("对口型的镜头都落在有人声的时段");
  if (!warnings.some(item => item.code === "no_person") && lip > 0 && storyboard.shots.every(shot => shot.has_person !== undefined)) out.push("对口型的镜头画面里都有人物");
  if (storyboard.shots.every(shot => shot.goal_text.trim())) out.push("每镜都有画面描述");
  return out;
}

// ---- storyboard confirm gate ----------------------------------------------------------------------------------------------------------------------
export interface MvStoryboardGate { can_confirm: boolean; blockers: string[] }
/** Why 「确认分镜」 is disabled (the footer's 「还差：…」): the existing gate, the agent's replanning of saved edits, unsaved changes, and the warnings still open. */
export function storyboardGate(input: MvWizardInput): MvStoryboardGate {
  const { aspect, storyboard } = input, blockers: string[] = [];
  const base = storyboardConfirmGate(storyboard), stage = aspect.stages.find(item => item.key === "storyboard_confirm");
  if (!base.allowed && base.reason) blockers.push(base.reason);
  else if (stage && stage.state !== "waiting_user") blockers.push(`还没轮到确认分镜：${stage.detail || "等 Agent 提交分镜方案"}`);
  if (storyboard) {
    const pending = activeEdits(storyboard, input.edits), dirty = isDirty(storyboard, input.edits, input.draft, input.draft_notes, input.draft_note, input.draft_templates);
    if (pending) blockers.push("等 Agent 按你的修改重排分镜");
    if (dirty) blockers.push("保存修改并交给 Agent 重排（或放弃修改）");
    const warnings = mergedWarnings(storyboard, input.edits, input.draft);
    if (warnings.length) blockers.push(`处理 ${warnings.length} 条分镜提示`);
    if (storyboard.preparation?.preflight_policy && !storyboard.confirmation) {
      if (!input.preflight_reviewed) blockers.push("完成全部首帧前置验收证据与检查");
      if (!input.preflight_preview_ready) blockers.push("加载并查看本次静态及动态歌词预览");
    }
  }
  return { can_confirm: blockers.length === 0, blockers };
}

function handOver(aspect: MvAspectView): string | null {
  if (aspect.closure) return null;
  if (aspect.stages.some(stage => stage.owner === "system" && stage.state === "blocked")) return null;
  return aspect.resume_command?.trim() || null;
}

/** The eight steps of the run, the one the user is on, and everything the storyboard step needs (warnings, dirty, confirm gate). */
export function buildMvWizardModel(input: MvWizardInput): MvWizardModel {
  const { aspect, storyboard } = input;
  const type = mvTypeOf(aspect, storyboard), toggles = effectiveToggles(storyboard, input.edits, input.draft);
  const warnings = mergedWarnings(storyboard, input.edits, input.draft), gate = storyboardGate(input);
  const pending = activeEdits(storyboard, input.edits) !== null;
  const dirty = isDirty(storyboard, input.edits, input.draft, input.draft_notes, input.draft_note, input.draft_templates);
  const command = handOver(aspect);
  const leads: Record<MvWizardStepId, Lead> = {
    song: earlyLead(aspect, storyboard, "song"), window: earlyLead(aspect, storyboard, "window"), cast: earlyLead(aspect, storyboard, "cast"),
    storyboard: stageLead(aspect, "storyboard"), shots: stageLead(aspect, "shots"), samples: stageLead(aspect, "samples"), review: stageLead(aspect, "review"), delivery: stageLead(aspect, "delivery"),
  };
  // The user's saved edits wait for the agent: the storyboard is not the user's to confirm until it replans.
  if (pending && leads.storyboard.state === "waiting_user") leads.storyboard = { ...leads.storyboard, state: "running" };
  const current = MV_WIZARD_STEP_IDS.find(id => leads[id].state !== "done") ?? "delivery";
  const sample = aspect.sample, proposal = proposalOfAspect(aspect, aspect.version_id), shotCount = storyboard?.shots.length ?? 0;
  const summaryOf = (id: MvWizardStepId, lead: Lead): string => {
    const { state, stage } = lead;
    switch (id) {
      case "song": return state === "done" ? `${MV_TYPE_SHORT_LABELS[type]} · ${aspect.aspect}` : STATE_WORDS[state];
      case "window": return state === "done" ? windowRange(storyboard) ?? (storyboard?.scope === "full" ? "整曲" : "已选定") : STATE_WORDS[state];
      case "cast": return state === "done" ? (storyboard ? (storyboard.singer?.name ?? aspect.singer?.name ?? "不出歌手") : aspect.singer?.name ?? "已就绪") : STATE_WORDS[state];
      case "storyboard":
        if (state === "waiting_user") return warnings.length ? `${warnings.length} 条待处理` : `${shotCount} 镜待确认`;
        if (state === "running" && pending) return "等 Agent 重排";
        return state === "done" && shotCount ? `${shotCount} 镜` : STATE_WORDS[state];
      case "shots": return stage?.progress && state !== "done" ? `${stage.progress.done}/${stage.progress.total} 镜` : state === "done" && shotCount ? `${shotCount} 镜已出` : STATE_WORDS[state];
      case "samples": return state === "done" ? "已确认" : state === "waiting_user" ? "等你确认" : STATE_WORDS[state];
      case "review": return state === "done" ? "已确认" : state === "waiting_user" ? "等你审片" : STATE_WORDS[state];
      case "delivery": return state === "done" ? (aspect.drafts.some(draft => ["draft_saved", "published"].includes(draft.state)) ? "已存草稿" : "已完成") : state === "waiting_user" ? "勾选短视频" : STATE_WORDS[state];
    }
  };
  const blockersOf = (id: MvWizardStepId, lead: Lead): string[] => {
    if (lead.state === "failed" && lead.stage?.detail) return [lead.stage.detail];
    if (lead.state !== "waiting_user" && !(id === "storyboard" && pending)) return [];
    if (id === "storyboard") return gate.blockers;
    if (id === "samples") { const reason = aspect.subtitle_style_pending ? "字幕正在重新合成，请稍候观看新样片后再确认" : sampleDecisionGate(sample).reason; return reason ? [reason] : []; }
    if (id === "review") { const reason = aspect.subtitle_style_pending ? "所选字幕尚未合成完成，请完成字幕处理后再确认新成片" : mvConfirmBlocker(proposal, aspect.aspect, aspect.version_id); return reason ? [reason] : []; }
    return [];
  };
  const nextOf = (id: MvWizardStepId, lead: Lead): MvWizardNext => {
    const { state, stage } = lead;
    if (state === "done" || state === "canceled") return { actor: "none", label: "", command: null };
    if (id === "storyboard" && pending) return { actor: "agent", label: "等 Agent：按你的修改重排分镜", command };
    if (state === "waiting_user") return { actor: "user", label: DECISION_LABELS[id] ?? "等你决定", command: null };
    if (id !== current && state === "not_started") return { actor: "none", label: "前面的步骤完成后开始", command: null };
    const actor = lead.owner === "user" ? "agent" : lead.owner;
    if (stage?.waiting_agent) return { actor, label: "等 Agent 接手：你的决定已记录，Agent 还没有继续", command };
    if (id === "song" && state === "not_started") return { actor: "user", label: "在新建制作里选好歌，再让 Agent 开始", command: null };
    const note = state === "failed" ? "（失败，等接手）" : state === "stalled" ? "（可能停滞）" : "";
    return { actor, label: `等 ${actor === "system" ? "系统" : "Agent"}：${WAITING_DETAILS[id]}${note}`, command };
  };
  const steps: MvWizardStep[] = MV_WIZARD_STEP_IDS.map(id => {
    const lead = leads[id];
    return { id, label: MV_WIZARD_STEP_LABELS[id], state: lead.state, owner: lead.owner, human_gate: MV_WIZARD_HUMAN_GATES.includes(id), summary: summaryOf(id, lead), blockers: blockersOf(id, lead), next: nextOf(id, lead) };
  });
  // A note does not change the actual person in the frozen storyboard.
  const templateBlockers: string[] = [];
  if (input.draft_templates) {
    for (const [shotId, tpl] of Object.entries(input.draft_templates)) {
      if (tpl.render_strategy === "ai_video") continue;
      if (tpl.template_id !== undefined && !(AVS_TEMPLATE_IDS as readonly string[]).includes(tpl.template_id)) {
        templateBlockers.push(`镜头 ${shotId} 的模板 ID 不在 AVS 14 项白名单内`);
      }
      if (tpl.seed !== undefined && (!Number.isInteger(tpl.seed) || tpl.seed < 0)) {
        templateBlockers.push(`镜头 ${shotId} 的种子必须是非负整数`);
      }
      if (tpl.template_params_text !== undefined) {
        const checked = parseTemplateParamsText(tpl.template_params_text);
        if (!checked.ok) templateBlockers.push(`镜头 ${shotId}：${checked.message}`);
      }
    }
  }
  const save_blockers = [
    ...warnings.flatMap(warning => warning.code === "instrumental" ? [`镜头 ${warning.shot_id} 落在间奏上开了对口型：关掉对口型才能保存`]
      : [`镜头 ${warning.shot_id} 开了对口型但画面里没有人物：关掉对口型才能保存`]),
    ...templateBlockers,
  ];
  return { steps, current, warnings, dirty, can_confirm_storyboard: gate.can_confirm, confirm_blockers: gate.blockers, type, pending, toggles, can_save: dirty && save_blockers.length === 0, save_blockers };
}

// ---- header lines -----------------------------------------------------------------------------------------------------------------------------------
/** The sub-line under the title: type, aspect, window, singer. The page adds the song name and version. */
export function mvSubtitle(aspect: MvAspectView, storyboard: MvStoryboardView | null): string {
  const mode = offlineMode(storyboard);
  const parts = [mode ? OFFLINE_MODES[mode] + " · 离线 MV" : MV_TYPE_LABELS[mvTypeOf(aspect, storyboard)], aspectLabel(aspect.aspect)];
  const range = windowRange(storyboard);
  if (storyboard) parts.push(storyboard.scope === "full" ? "整曲" : range ? `选段 ${range}` : "节选");
  if (storyboard) parts.push(offlineMode(storyboard) ? (storyboard.lip_sync_mode === "none" ? "免口型纯视觉" : "氛围叙事免口型") : storyboard.singer ? `歌手 ${storyboard.singer.name}` : "不出歌手");
  return parts.join(" · ");
}
/** The spend line of the header: coins used (null = unknown) and the estimate of the whole run (marked 估算 on the page), never a quote. */
export function mvCoins(aspect: Pick<MvAspectView, "usage" | "render_mode" | "execution_backend">, storyboard: Pick<MvStoryboardView, "estimate" | "render_mode" | "execution_backend"> | null): { spent: number | null; estimate: number | null; estimateMax: number | null } {
  if (offlineMode(storyboard) || offlineMode(aspect)) {
    return { spent: 0, estimate: 0, estimateMax: 0 };
  }
  return { spent: aspect.usage?.coins_total ?? null, estimate: storyboard?.estimate.total.expected_coins ?? aspect.usage?.estimate?.expected_coins ?? null, estimateMax: storyboard?.estimate.total.max_coins ?? aspect.usage?.estimate?.max_coins ?? null };
}
/** The jobs of a step as the existing MV adapters build them (the page's CI rows). Steps without a Runtime stage have none. */
export function mvStepJobs(aspect: MvAspectView, id: MvWizardStepId, now: number = Date.now()): PipelineJob[] {
  const keys = MV_WIZARD_STAGES[id];
  if (!keys) return [];
  return mvPipelineStages(aspect, now).filter(stage => (keys as readonly string[]).includes(stage.id)).flatMap(stage => stage.jobs);
}

// ---- step 5 (镜头视频): where every shot is -------------------------------------------------------------------------------------------------------
export type MvShotRunState = "done" | "running" | "made" | "queued";
export const MV_SHOT_RUN_LABELS: Record<MvShotRunState, string> = { done: "已完成", running: "进行中", made: "已出，待登记", queued: "排队" };
export interface MvShotProgress {
  id: string;
  state: MvShotRunState;
  /** Successful versions used and the cap per shot (null before the Runtime counts). */
  used: number;
  cap: number | null;
  in_flight: number;
  /** The version the registered sample took (done only). */
  version: number | null;
  /** The sample clip of the shot (done only). */
  sample_material_id: string | null;
  /** What the page can say about the lip-sync check of the shot: never a pass the Runtime did not report. */
  syncnet: string;
}
/** The generation state of every storyboard shot, from the Runtime's usage ledger and the registered sample (nothing is guessed: a shot with versions but no registered sample is not done). */
export function shotProgress(aspect: Pick<MvAspectView, "usage" | "sample">, storyboard: MvStoryboardView | null): MvShotProgress[] {
  if (!storyboard) return [];
  const sample = aspect.sample;
  return storyboard.shots.map(shot => {
    const output = mvSampleShotForProgress(sample, storyboard.plan_digest, shot.id) ?? null, usage = aspect.usage?.shots.find(item => item.shot_id === shot.id) ?? null;
    const state: MvShotRunState = output ? "done" : usage?.in_flight ? "running" : usage?.used ? "made" : "queued";
    return { id: shot.id, state, used: usage?.used ?? output?.version ?? 0, cap: usage?.cap ?? null, in_flight: usage?.in_flight ?? 0, version: output?.version ?? null, sample_material_id: output?.sample_material_id ?? null,
      syncnet: offlineMode(storyboard) ? "免口型离线渲染，不做口型校时" : shot.lip_sync ? "口型校时：等 Agent 同步校时结果，页面不推断通过" : "不对口型，不做口型校时" };
  });
}
export function shotProgressTally(rows: readonly MvShotProgress[]): { total: number; done: number; running: number; made: number; queued: number; percent: number } {
  const count = (state: MvShotRunState): number => rows.filter(row => row.state === state).length;
  return { total: rows.length, done: count("done"), running: count("running"), made: count("made"), queued: count("queued"), percent: rows.length ? Math.round(count("done") / rows.length * 100) : 0 };
}
