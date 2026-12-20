/** `acp mv` full-MV flow bookkeeping (docs/product-spec.md section 3): flow.json in the run_root, aspect-scoped paid ids, the Runtime paths of the MV pipeline and the
 * best-effort progress report. flow.json is written by `mv plan`; a run without it is a legacy run and keeps the old behaviour (no storyboard gate, no stages). */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MV_TYPES, MV_TYPE_LABELS, mvAspectTag, mvPaidShotId, mvPaidTarget, type MVAspectRatio, type MVRunState, type MvAspectTag, type MvType } from '@acp/contract/video';

import { MvRefusal, readJsonFile, writeJsonAtomic, type MvDeps } from './mv-core.ts';
import { fetchShotCaps, type ShotCaps } from './mv-gate.ts';
import { listShotIds, orderedShotIds, readPlanCurrent, readShotLedger, readSourceLock, type RunPaths } from './mv-ledger.ts';
import { runIsLocal } from './mv-target.ts';

export const MV_SHOT_STAGE = { sample: 'video', final: 'final' } as const;
export const flowFile = (paths: RunPaths): string => join(paths.root, 'flow.json');
export const flowActive = (paths: RunPaths): boolean => existsSync(flowFile(paths));

export interface MvFlow {
  schema: 'mv-flow-v1';
  /** First assembly number of the current cycle (an earlier assembly was built before the last reject and no longer competes). */
  min_assembly: number;
  /** RunningHub site the run's estimate and nodes use (set by `mv plan`; `mv prepare` follows it when no --site is given and refuses a different one). */
  site: 'international' | 'cn' | null;
  /** Set by `mv plan --scene-only` (absent otherwise): a scene-only MV, no singer on screen and no lip-sync shot. `mv prepare` / `mv rework` then take H3's character_image from an identity / style / scene reference. */
  scene_only?: true;
  /** The MV type (story | singing | dance) given to `mv plan --type` and frozen with the run on its first plan; absent in a run from before the types (read as singing, see flowMvType). */
  mv_type?: MvType;
  /** The storyboard the Runtime holds for this run (digest of the frozen plan) and the user's confirmation of it. */
  storyboard: { plan_digest: string; estimate_digest: string | null; storyboard_id: string | null; pushed_at: string } | null;
  /** The sample MV registered for the user: its digest and the assembly it was built from. */
  sample: { sample_digest: string; assembly: number; registered_at: string } | null;
  /** User rejects (sample MV or finished MV) already applied to the shot ledgers: `source:confirmation_id`. */
  applied_rejects: string[];
  clips: { clip_set_id: string; mv_sha256: string } | null;
  drafts: Array<{ platform: string; item: string; state: string; at: string }>;
}
export const emptyFlow = (): MvFlow => ({ schema: 'mv-flow-v1', min_assembly: 1, site: null, storyboard: null, sample: null, applied_rejects: [], clips: null, drafts: [] });
export const readFlow = (paths: RunPaths): MvFlow => existsSync(flowFile(paths)) ? { ...emptyFlow(), ...readJsonFile<MvFlow>(flowFile(paths)) } : emptyFlow();
export const writeFlow = (paths: RunPaths, flow: MvFlow): MvFlow => { writeJsonAtomic(flowFile(paths), flow); return flow; };
/** Merges `patch` into flow.json; the file is only rewritten when something changed (a repeated command leaves it untouched). */
export const patchFlow = (paths: RunPaths, patch: Partial<MvFlow>): MvFlow => {
  const current = readFlow(paths), next = { ...current, ...patch };
  if (flowActive(paths) && JSON.stringify(next) === JSON.stringify(current)) return current;
  return writeFlow(paths, next);
};

/** The MV type of a run: what flow.json records; a run from before the types reads as singing (a scene-only one as story: nobody on screen sings). */
export const flowMvType = (flow: Pick<MvFlow, 'mv_type' | 'scene_only'>): MvType => flow.mv_type ?? (flow.scene_only === true ? 'story' : 'singing');
/**
 * The MV type a command works with (docs/product-spec.md 3.3): `--type story|singing|dance`, else the one the run already has, else singing (story for --scene-only, where nobody sings).
 * Dance is refused this round. The type is frozen with the run like the site and the aspect: once flow.json exists, another --type is refused (a new run_root is the way).
 */
export function resolveMvType(paths: RunPaths, asked: string | undefined, sceneOnly: boolean): MvType {
  if (asked !== undefined && !(MV_TYPES as readonly string[]).includes(asked)) throw new MvRefusal('MV_TYPE_INVALID', `--type 只能是 story、singing 或 dance，收到 ${asked}`, '故事 MV 用 story，演唱 MV 用 singing（跳舞 MV 下一轮支持）。');
  if (asked === 'dance') throw new MvRefusal('MV_TYPE_UNSUPPORTED', '跳舞 MV 这一轮还不能做', '跳舞 MV 下一轮支持：先选故事 MV 或演唱 MV', { mv_type: 'dance' });
  const recorded = flowActive(paths) ? flowMvType(readFlow(paths)) : null;
  if (asked !== undefined && recorded !== null && asked !== recorded)
    throw new MvRefusal('MV_TYPE_CHANGED', `这次运行已按${MV_TYPE_LABELS[recorded]}做，不能中途换成${MV_TYPE_LABELS[asked as MvType]}`, '类型和画幅、站点一样，随运行定下：要换类型就新开一次 MV 运行（新的 --run-root）。', { recorded, asked });
  const type = (asked as MvType | undefined) ?? recorded ?? (sceneOnly ? 'story' : 'singing');
  // --scene-only is "no singer, every shot without lip-sync": a singing MV (a fixed singer sings) is the opposite.
  if (type === 'singing' && sceneOnly) throw new MvRefusal('MV_SCENE_ONLY_TYPE', '纯场景 MV（--scene-only）不出歌手，不能是演唱 MV', '纯场景 MV 用故事 MV（--type story，或不写 --type）；要歌手演唱就去掉 --scene-only。', { mv_type: type });
  return type;
}

/**
 * The first command that receives `--type` records it in flow.json at once, before any plan exists: `mv auto --type story` stops at plan_needed, and the call that brings the plan
 * (without --type, perhaps from another agent) must still make a story MV and refuse a different type. A run that already has a plan keeps what it has: its flow.json (absent = a run from
 * before the flow, which must stay legacy) is the plan's business, and `mv plan` records the type when it freezes.
 */
export function persistMvType(paths: RunPaths, type: MvType): void {
  if (flowActive(paths) || readPlanCurrent(paths)) return;
  writeFlow(paths, { ...emptyFlow(), mv_type: type });
}

// ---- aspect-scoped paid ids (the Runtime's MV routes are addressed by song id and tagOf(state), through deps.api.video) ---------------------------------------------------------------------------------------------------------------
export const aspectOf = (state: Pick<MVRunState, 'aspect_ratio'>): MVAspectRatio => state.aspect_ratio ?? '9:16';
export const tagOf = (state: Pick<MVRunState, 'aspect_ratio'>): MvAspectTag => mvAspectTag(aspectOf(state));
/** `paid_target.shot_id` of a shot: `9x16.S1` (a 9:16 and a 16:9 MV of the same song never share a cap). */
export const paidShotId = (state: Pick<MVRunState, 'aspect_ratio'>, shot: string): string => mvPaidShotId(aspectOf(state), shot);
/** The server target key of a shot in a stage (`mv:<song>:9x16.S1` for the sample, `...:final` for the final). */
export const shotTargetKey = (state: Pick<MVRunState, 'aspect_ratio' | 'song_id'>, shot: string, stage: 'sample' | 'final'): string => mvPaidTarget(state.song_id, paidShotId(state, shot), MV_SHOT_STAGE[stage]);

/**
 * `GET /paid-caps` for the run's shots, each in its own stage (sample shots count against the video target, final shots against the final target).
 * A run on this machine is outside the paid gate: the server targets (`mv:<song>:<aspect>.<shot>`) belong to the song's cloud runs and are shared across runs, so what they say (a full
 * cap, a safety stop) is about money spent elsewhere and must not stop a free local shot. Nothing is asked: the CLI's own ledger (3 successful versions, the failure valve) is the limit.
 * `local` says it before the run is pinned (the first prepare); without it the run's own record decides.
 */
export async function fetchRunCaps(deps: MvDeps, paths: RunPaths, state: Pick<MVRunState, 'aspect_ratio' | 'song_id'>, projectId: string, shotIds: readonly string[], local: boolean = runIsLocal(paths)): Promise<ShotCaps> {
  if (local) return { available: false, byShot: {} };
  const stages: Record<string, 'sample' | 'final'> = {};
  for (const id of shotIds) if (listShotIds(paths).includes(id)) stages[id] = readShotLedger(paths, id).stage;
  return fetchShotCaps(deps, projectId, state.song_id, shotIds, { aspect: state.aspect_ratio, stages });
}

/** The stage the run as a whole is in: `final` once every shot has moved to the final stage. */
export function runStage(paths: RunPaths): 'sample' | 'final' {
  const ids = orderedShotIds(paths);
  return ids.length > 0 && ids.every(id => readShotLedger(paths, id).stage === 'final') ? 'final' : 'sample';
}

// ---- progress (best effort: the page and the 15-minute stall mark read it) -----------------------------------------------------------------------------------
/** Shots counted per stage: `sample.done` = shots past the sample selection, `final.done` = shots whose final is selected. */
export function progressCounts(paths: RunPaths): { sample: { done: number; total: number }; final: { done: number; total: number } } {
  const ids = orderedShotIds(paths), ledgers = ids.map(id => readShotLedger(paths, id));
  return { sample: { done: ledgers.filter(l => l.stage === 'final' || l.selected !== null).length, total: ids.length }, final: { done: ledgers.filter(l => l.stage === 'final' && l.selected !== null).length, total: ids.length } };
}
/** PUT .../progress. A failure is swallowed (the work goes on); the return value says whether the Runtime took it. */
export async function reportProgress(deps: MvDeps, paths: RunPaths, state: MVRunState, project: { project_id: string }, phase: string, note = ''): Promise<boolean> {
  try {
    if (!state.aspect_ratio) return false;
    const lock = readSourceLock(paths), counts = progressCounts(paths);
    await deps.api.video.putMvProgress(state.song_id, tagOf(state), { version_id: lock.version_id, mv_project_id: project.project_id, run_root: paths.root, phase, sample: counts.sample, final: counts.final, note: note.slice(0, 400) });
    return true;
  } catch { return false; }
}

// ---- the final stage of one shot ------------------------------------------------------------------------------------------------------------------------------
/** shots/<S>/final-approval.json: the user's approval of the shot's sample (`mv final` writes it) and the inputs the approved sample was made from. The sample IS the final (adopted, never regenerated); a final-stage shot that still has no selected version regenerates exactly these inputs. */
export interface FinalApproval {
  schema: 'mv-final-approval-v1'; shot_id: string; approval_id: string; confirmation_id: string; final_width: number; final_height: number;
  sample_version: number; sample_attempt: number; sample_seed: number; prompt_file: string | null; keyframe_file: string | null; created_at: string;
}
export const finalApprovalFile = (paths: RunPaths, shot: string): string => join(paths.shotDir(shot), 'final-approval.json');
export const readFinalApproval = (paths: RunPaths, shot: string): FinalApproval | null => existsSync(finalApprovalFile(paths, shot)) ? readJsonFile<FinalApproval>(finalApprovalFile(paths, shot)) : null;
/** The inputs of a final attempt that still has to be generated (a run from before the sample became the final): the approved sample's seed, prompt and first frame, at the size the approval recorded. */
export function finalAttemptOverrides(approval: FinalApproval): { seed: number; prompt_file?: string; keyframe_file?: string; issues: string[]; final: { approval_id: string; width: number; height: number } } {
  return { seed: approval.sample_seed, ...(approval.prompt_file ? { prompt_file: approval.prompt_file } : {}), ...(approval.keyframe_file ? { keyframe_file: approval.keyframe_file } : {}),
    issues: [`成片：按你认可的样片 v${approval.sample_version} 原样重新生成`], final: { approval_id: approval.approval_id, width: approval.final_width, height: approval.final_height } };
}
