/** `acp mv` run_root: layout (design 1.1), mv-state.json (tmp+rename), timeline.jsonl, ledger.jsonl (fsync), run.lock, per-shot ledger.json.
 * Every state file is read and written through the P5-B contracts (MVRunState, MVShotLedger, MVSourceLock, ...); only the files that have
 * no contract of their own (project record, material registry, per-attempt submission record) get a small local schema here. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { MVDirectionPlanV2, MVRunState, MVShotLedger, MVShotVersion, MVSourceLock, MV_CAPS, deriveShotState, shotNextAction, type MVPhase, type MVShotV2 } from '@acp/contract/video';

import { MvLocked, MvRefusal, appendJsonl, canonicalSha, readJsonFile, sha256Hex, uploadMaterial, writeJsonAtomic, type Json, type MvDeps } from './mv-core.ts';

export const runPaths = (root: string) => ({
  root,
  state: join(root, 'mv-state.json'), timeline: join(root, 'timeline.jsonl'), ledger: join(root, 'ledger.jsonl'), lock: join(root, 'run.lock'),
  aspect: join(root, 'aspect-choice.json'), sourceLock: join(root, 'source-lock.json'), project: join(root, 'mv-project.json'), materials: join(root, 'materials.json'), target: join(root, 'run-target.json'),
  source: join(root, 'source'), window: join(root, 'window'), windowSelection: join(root, 'window', 'selection.json'), plan: join(root, 'plan'), planCurrent: join(root, 'plan', 'current.json'),
  refs: join(root, 'refs'), shots: join(root, 'shots'),
  shotDir: (shot: string) => join(root, 'shots', shot), shotLedger: (shot: string) => join(root, 'shots', shot, 'ledger.json'),
  invalidated: (shot: string) => join(root, 'shots', shot, 'invalidated-versions.json'),
  attemptDir: (shot: string, attempt: number) => join(root, 'shots', shot, `a${attempt}`), submission: (shot: string, attempt: number) => join(root, 'shots', shot, `a${attempt}`, 'submission.json'),
  versionDir: (shot: string, version: number) => join(root, 'shots', shot, `v${version}`),
});
export type RunPaths = ReturnType<typeof runPaths>;

// ---- local schemas (files without a P5-B contract) --------------------------------------------------------------------------

const Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const MvProjectRecord = z.object({
  schema: z.literal('mv-project-v1'), project_id: z.string().min(1), name: z.string().min(1), created_at: z.string(),
  workflow: z.object({ workflow_id: z.string().min(1), revision: z.number().int().positive(), site: z.enum(['international', 'cn', 'local']), runninghub_workflow_id: z.string().regex(/^\d{12,25}$/).optional(), doc_sha256: Sha, io_sha256: Sha, server_doc_sha256: Sha.nullable(), provider_prompt_sha256: Sha.optional(),
    /** `site` is where the run's shots execute, frozen by the first prepare: a RunningHub site or `local` (this machine's ComfyUI: inline only, no carrier, no saved workflow id).
     *  How this run's shots are submitted, frozen by the first prepare: absent or saved_id = the saved cloud workflow; inline = the platform's MV shot graph (capability binding and carrier of the run's site, null on `local`);
     *  `probe` = the run was frozen as the qualifying run of a route that was not qualified yet (absent: it was frozen while qualified). */
    submit_mode: z.enum(['saved_id', 'inline']).optional(), inline: z.object({ binding_id: z.string().min(1), carrier_workflow_id: z.string().regex(/^\d{12,25}$/).nullable(), probe: z.boolean().optional() }).strict().optional() }).strict().nullable(),
}).strict();
export type MvProjectRecord = z.infer<typeof MvProjectRecord>;
export const MvMaterialEntry = z.object({ material_id: z.string().min(1), sha256: Sha, path: z.string(), type_id: z.string(), mime_type: z.string(), uploaded_at: z.string() }).strict();
export const MvMaterials = z.record(z.string(), MvMaterialEntry);
export type MvMaterials = z.infer<typeof MvMaterials>;
/** shots/<S>/a<n>/submission.json: what `prepare` froze for one attempt and what `confirm` / `resume` did with it. */
export const MvSubmission = z.object({
  schema: z.literal('mv-submission-v1'), shot_id: z.string(), attempt: z.number().int().positive(), project_id: z.string(), node_id: z.string(), idempotency_key: z.string(),
  seed: z.number().int().nonnegative(), plan_version: z.number().int().positive(), input_hash: Sha,
  generation: z.object({ deliver: z.object({ start_frame: z.number().int(), end_frame: z.number().int() }), head_frames: z.number().int(), tail_frames: z.number().int(), sampling_frames: z.number().int(),
    width: z.number().int(), height: z.number().int(), drive: z.object({ track: z.string(), path: z.string(), sha256: Sha, pcm_sha256: Sha, start_sample: z.number().int(), duration_samples: z.number().int() }).strict() }).strict(),
  nodes: z.array(z.string()), graph_revision: z.number().int().nonnegative(),
  quote: z.record(z.string(), z.unknown()), prepared_at: z.string(),
  authorization: z.object({ authorization_id: z.string().nullable(), source: z.string(), reused: z.boolean(), would_deny: z.string().nullable(), at: z.string() }).strict().nullable(),
  routing:z.object({region:z.enum(['cn','international']),original_node_id:z.string(),original_idempotency_key:z.string(),original_authorization_id:z.string().nullable()}).strict().optional(),
  submission: z.object({ job_id: z.string(), status: z.string(), at: z.string(), replayed: z.boolean() }).strict().nullable(),
  rejection: z.object({ code: z.string(), message: z.string(), at: z.string() }).strict().nullable(),
  /** P5-C2 `mv rework`: inputs that apply to THIS attempt only (the shot ledger's input_hash is untouched, earlier versions stay valid). */
  overrides: z.object({ prompt_sha256: Sha.nullable(), original_prompt_sha256: Sha.optional(), prompt_enhancement_id: z.string().min(1).optional(), keyframe_sha256: Sha.nullable(), seed_only: z.boolean(), issues: z.array(z.string()), at: z.string() }).strict().nullable().optional(),
}).strict();
export type MvSubmission = z.infer<typeof MvSubmission>;
export const InvalidatedVersions = z.array(z.object({ version: MVShotVersion, plan_version: z.number().int().positive(), reason: z.string(), invalidated_at: z.string() }).strict());

// ---- timeline / ledger.jsonl -----------------------------------------------------------------------------------------------

export function timeline(paths: RunPaths, deps: MvDeps, phase: string, event: string, extra: Json = {}): void {
  appendJsonl(paths.timeline, { at: deps.now(), phase, event, ...extra });
}
/** started -> finished | unknown | reconciled. Every line is fsynced: a crash leaves the last state on disk. */
export function ledgerEvent(paths: RunPaths, deps: MvDeps, entry: { id: string; kind: string; status: 'started' | 'finished' | 'unknown' | 'reconciled' } & Json): void {
  appendJsonl(paths.ledger, { at: deps.now(), ...entry }, true);
}
export function readLedgerEvents(paths: RunPaths): Json[] {
  if (!existsSync(paths.ledger)) return [];
  return readFileSync(paths.ledger, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
/** The latest status per ledger id (started with no finish = interrupted). */
export function latestLedgerStatus(paths: RunPaths, id: string): Json | null {
  let found: Json | null = null;
  for (const entry of readLedgerEvents(paths)) if (entry.id === id) found = entry;
  return found;
}

// ---- state --------------------------------------------------------------------------------------------------------------------

export const stateExists = (paths: RunPaths): boolean => existsSync(paths.state);
export const readState = (paths: RunPaths): MVRunState => {
  if (!existsSync(paths.state)) throw new MvRefusal('MV_NO_RUN', `run_root 里没有 mv-state.json：${paths.root}`, '先运行 acp mv source-lock 建立这次运行。', {}, 'init');
  return MVRunState.parse(readJsonFile(paths.state));
};
export function writeState(paths: RunPaths, deps: MvDeps, state: MVRunState, patch: Partial<MVRunState> = {}): MVRunState {
  const next = MVRunState.parse({ ...state, ...patch, updated_at: deps.now() });
  writeJsonAtomic(paths.state, next);
  return next;
}
export function setPhase(paths: RunPaths, deps: MvDeps, state: MVRunState, phase: MVPhase, patch: Partial<MVRunState> = {}, event?: string): MVRunState {
  const next = writeState(paths, deps, state, { ...patch, phase });
  if (phase !== state.phase || event) timeline(paths, deps, phase, event ?? 'phase', { from: state.phase });
  return next;
}
export const readSourceLock = (paths: RunPaths): MVSourceLock => {
  if (!existsSync(paths.sourceLock)) throw new MvRefusal('MV_NO_SOURCE_LOCK', '这次运行还没有 source-lock.json', '先运行 acp mv source-lock。', {}, 'init');
  return MVSourceLock.parse(readJsonFile(paths.sourceLock));
};
export const readProject = (paths: RunPaths): MvProjectRecord => {
  if (!existsSync(paths.project)) throw new MvRefusal('MV_NO_PROJECT', '这次运行还没有 MV 项目记录 mv-project.json', '先运行 acp mv source-lock。', {}, 'init');
  return MvProjectRecord.parse(readJsonFile(paths.project));
};
export const readMaterials = (paths: RunPaths): MvMaterials => existsSync(paths.materials) ? MvMaterials.parse(readJsonFile(paths.materials)) : {};
export const writeMaterials = (paths: RunPaths, materials: MvMaterials): void => writeJsonAtomic(paths.materials, MvMaterials.parse(materials));

/** Registers `file` as a project material once (by sha256, recorded in materials.json). Re-running with the same file never uploads again. */
export async function ensureMaterial(deps: MvDeps, paths: RunPaths, projectId: string, key: string, file: string, meta: { type_id: 'image' | 'audio' | 'video' | 'structured-data'; mime_type: string; name: string; source: string }): Promise<{ material_id: string; sha256: string; reused: boolean }> {
  const bytes = readFileSync(file), sha = sha256Hex(bytes), materials = readMaterials(paths), known = materials[key];
  if (known && known.sha256 === sha) return { material_id: known.material_id, sha256: sha, reused: true };
  const uploaded = await uploadMaterial(deps.api, { project_id: projectId, name: meta.name, mime_type: meta.mime_type, type_id: meta.type_id, source: meta.source }, bytes);
  if (uploaded.sha256 !== sha) throw new MvRefusal('MV_UPLOAD_SHA_MISMATCH', `${meta.name} 上传后的 SHA 与本地文件不一致`, '重试；若仍不一致，检查 Runtime。', { key });
  materials[key] = { material_id: uploaded.material_id, sha256: sha, path: file, type_id: meta.type_id, mime_type: meta.mime_type, uploaded_at: deps.now() };
  writeMaterials(paths, materials);
  return { material_id: uploaded.material_id, sha256: sha, reused: false };
}

// ---- run.lock -------------------------------------------------------------------------------------------------------------------

export interface RunLock { release(): void; took_over: { pid: number; at: string } | null }
const TORN_LOCK_MS = 10_000;
/** run.lock files this process holds (path -> token). `mv auto` holds the lock for the whole run and calls the other commands in the same process; those
 * nested acquisitions succeed without touching the file. Another process (or a lock whose file was replaced) still sees a live holder and gets exit 24. */
const HELD_LOCKS = new Map<string, string>();
/** Single driver. A lock whose pid is alive is never removed (exit 24); a dead pid's lock is taken over (the old file is renamed away first). */
export function acquireRunLock(paths: RunPaths, deps: MvDeps): RunLock {
  mkdirSync(paths.root, { recursive: true });
  const heldToken = HELD_LOCKS.get(paths.lock);
  if (heldToken !== undefined) {
    let onDisk: string | null = null;
    try { onDisk = JSON.parse(readFileSync(paths.lock, 'utf8')).token ?? null; } catch { onDisk = null; }
    if (onDisk === heldToken) return { took_over: null, release() { /* the outer holder releases */ } };
    HELD_LOCKS.delete(paths.lock);
  }
  const token = deps.token();
  let tookOver: RunLock['took_over'] = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = openSync(paths.lock, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: deps.pid, token, at: deps.now() })); } finally { closeSync(fd); }
      HELD_LOCKS.set(paths.lock, token);
      return { took_over: tookOver, release() { if (HELD_LOCKS.get(paths.lock) === token) HELD_LOCKS.delete(paths.lock); try { if (JSON.parse(readFileSync(paths.lock, 'utf8')).token === token) rmSync(paths.lock, { force: true }); } catch { /* already gone */ } } };
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      let holder: { pid?: number; at?: string } | null = null;
      try { holder = JSON.parse(readFileSync(paths.lock, 'utf8')); } catch { holder = null; }
      if (holder === null) {
        // Torn file (a writer died halfway): held until it is older than a few seconds.
        let age = 0; try { age = Date.now() - statSync(paths.lock).mtimeMs; } catch { continue; }
        if (age < TORN_LOCK_MS) throw new MvLocked({ pid: -1, at: 'unknown' }, paths.lock);
      } else if (typeof holder.pid !== 'number' || holder.pid === deps.pid || deps.pidAlive(holder.pid)) throw new MvLocked({ pid: holder.pid ?? -1, at: holder.at ?? 'unknown' }, paths.lock);
      const stale = `${paths.lock}.stale-${token}`;
      try { renameSync(paths.lock, stale); rmSync(stale, { force: true }); tookOver = { pid: holder?.pid ?? -1, at: holder?.at ?? 'unknown' }; } catch { /* another process won the race */ }
    }
  }
  throw new MvLocked({ pid: -1, at: 'unknown' }, paths.lock);
}
/** Read-only view of run.lock for `mv status`: who holds it and whether that process is still alive. */
export function inspectRunLock(paths: RunPaths, deps: MvDeps): { held: boolean; pid: number | null; at: string | null; alive: boolean | null } {
  if (!existsSync(paths.lock)) return { held: false, pid: null, at: null, alive: null };
  try { const lock = JSON.parse(readFileSync(paths.lock, 'utf8')); return { held: true, pid: lock.pid ?? null, at: lock.at ?? null, alive: typeof lock.pid === 'number' ? lock.pid === deps.pid || deps.pidAlive(lock.pid) : null }; }
  catch { return { held: true, pid: null, at: null, alive: null }; }
}

// ---- shot ledgers ----------------------------------------------------------------------------------------------------------------

export function newShotLedger(shot: Pick<MVShotV2, 'id' | 'performance'>, inputHash: string): MVShotLedger {
  return MVShotLedger.parse({ schema: 'mv-shot-ledger-v1', shot_id: shot.id, performance: shot.performance, input_hash: inputHash, keyframe: { status: 'pending', paid: false },
    attempts: [], versions: [], selected: null, blocked: null, state: 'planned' });
}
export const hasShotLedger = (paths: RunPaths, shot: string): boolean => existsSync(paths.shotLedger(shot));
export function readShotLedger(paths: RunPaths, shot: string): MVShotLedger {
  if (!existsSync(paths.shotLedger(shot))) throw new MvRefusal('MV_NO_SHOT_LEDGER', `镜头 ${shot} 没有 ledger.json`, '先运行 acp mv plan 冻结方案。', {}, 'init');
  return MVShotLedger.parse(readJsonFile(paths.shotLedger(shot)));
}
/** Writes the ledger with its informational `state` recomputed from the same facts. */
export function writeShotLedger(paths: RunPaths, ledger: MVShotLedger): MVShotLedger {
  const next = MVShotLedger.parse({ ...ledger, state: deriveShotState(ledger) });
  writeJsonAtomic(paths.shotLedger(ledger.shot_id), next);
  return next;
}
export const listShotIds = (paths: RunPaths): string[] => existsSync(paths.shots) ? readdirSync(paths.shots, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(paths.shotLedger(e.name))).map(e => e.name) : [];
/** Shot ids in plan order (the frozen plan's order), falling back to directory order. */
export function orderedShotIds(paths: RunPaths): string[] {
  const dirs = listShotIds(paths);
  if (!existsSync(paths.planCurrent)) return dirs.sort();
  try {
    const plan = readFrozenPlan(paths);
    return plan.shots.map(shot => shot.id).filter(id => dirs.includes(id)).concat(dirs.filter(id => !plan.shots.some(shot => shot.id === id)));
  } catch { return dirs.sort(); }
}
export const readInvalidated = (paths: RunPaths, shot: string): Array<z.infer<typeof InvalidatedVersions>[number]> => existsSync(paths.invalidated(shot)) ? InvalidatedVersions.parse(readJsonFile(paths.invalidated(shot))) : [];

/** Next version number of a shot: monotonic across invalidated versions and invalid outputs, so a v<k> directory is never reused. */
export function nextVersionNumber(paths: RunPaths, ledger: MVShotLedger): number {
  const used = [0, ...ledger.versions.map(v => v.version), ...ledger.attempts.map(a => a.version ?? 0), ...readInvalidated(paths, ledger.shot_id).map(v => v.version.version)];
  return Math.max(...used) + 1;
}

// ---- frozen plan ------------------------------------------------------------------------------------------------------------------

export function readFrozenPlan(paths: RunPaths): MVDirectionPlanV2 {
  if (!existsSync(paths.planCurrent)) throw new MvRefusal('MV_NO_PLAN', '这次运行还没有冻结的导演方案', '先运行 acp mv plan --plan-file <v2 方案>。', {}, 'plan_needed');
  const current = readJsonFile(paths.planCurrent);
  return MVDirectionPlanV2.parse(readJsonFile(join(paths.root, current.path)));
}
export const readPlanCurrent = (paths: RunPaths): { version: number; sha256: string; path: string } | null => existsSync(paths.planCurrent) ? readJsonFile(paths.planCurrent) : null;

/** Hash of everything that makes a shot's generation input (design 1.5): prompt + keyframe + drive audio + deliver window + aspect (the seed belongs to the attempt). */
export function shotInputHash(shot: MVShotV2, aspect: string, source: MVSourceLock): string {
  const stem = shot.lip_drive.track === 'song_mix' ? source.master : shot.lip_drive.track === 'song_vocal' ? source.vocal : shot.lip_drive.track === 'none' ? source.instrumental : null;
  return canonicalSha({
    prompt_sha256: shot.h3_prompt.sha256,
    ...(shot.video_revision ? { video_revision: shot.video_revision } : {}),
    keyframe: { route: 'supplied', sha256: shot.keyframe.ref.sha256 },
    references: shot.references.map(ref => ref.sha256).sort(),
    drive: { track: shot.lip_drive.track, stem_sha256: stem?.sha256 ?? null, start_sample: shot.lip_drive.start_sample, duration_samples: shot.lip_drive.duration_samples },
    deliver: shot.deliver, handles: shot.handles, aspect_ratio: aspect,
  });
}

// ---- submissions ----------------------------------------------------------------------------------------------------------------------

export const readSubmission = (paths: RunPaths, shot: string, attempt: number): MvSubmission => {
  const file = paths.submission(shot, attempt);
  if (!existsSync(file)) throw new MvRefusal('MV_NO_SUBMISSION', `镜头 ${shot} 第 ${attempt} 次没有 submission.json`, '先运行 acp mv prepare。', {}, 'init');
  return MvSubmission.parse(readJsonFile(file));
};
export const writeSubmission = (paths: RunPaths, submission: MvSubmission): void => writeJsonAtomic(paths.submission(submission.shot_id, submission.attempt), MvSubmission.parse(submission));

// ---- phase bookkeeping -------------------------------------------------------------------------------------------------------------------

const GENERATION_PHASES: ReadonlySet<MVPhase> = new Set<MVPhase>(['plan_frozen', 'prepared', 'generating', 'rework_needed', 'shots_settled', 'reconcile_required', 'blocked']);
export function blockedShotReason(ids: string[], successes: Record<string, number>): string {
  const capped = ids.filter(id => (successes[id] ?? 0) >= MV_CAPS.shot_video_successful_versions), other = ids.filter(id => !capped.includes(id));
  return [capped.length ? `镜头 ${capped.join('、')} 历史成功版本已达上限，本运行没有可用产物；需在页面点名不认可后返修，新建运行不会清空次数` : '',
    other.length ? `镜头 ${other.join('、')} 本运行没有可用产物，已停止；先核对服务器成功次数与失败回执` : ''].filter(Boolean).join('；');
}
/** Recomputes shot progress; a pending explicit shot rework also reopens an unconfirmed sample. */
export function refreshRunState(paths: RunPaths, deps: MvDeps, state: MVRunState, serverSuccesses: Record<string, number> = {}): MVRunState {
  const ids = orderedShotIds(paths);
  if (!ids.length) return state;
  const shots: MVRunState['shots'] = {};
  const nexts: Record<string, ReturnType<typeof shotNextAction>> = {};
  for (const id of ids) {
    let ledger = readShotLedger(paths, id);
    // A cap-only stop before this run submitted anything can recover when the server records a page rejection.
    if (ledger.blocked && !ledger.attempts.length && !ledger.versions.length && serverSuccesses[id] !== undefined && serverSuccesses[id]! < MV_CAPS.shot_video_successful_versions) {
      ledger = { ...ledger, blocked: null }; writeShotLedger(paths, ledger);
      timeline(paths, deps, 'generating', 'server_cap_reopened', { shot: id, server_video_successes: serverSuccesses[id] });
    }
    shots[id] = { state: deriveShotState(ledger), selected_version: ledger.selected?.version ?? null };
    nexts[id] = shotNextAction(ledger, { server_video_successes: serverSuccesses[id] ?? null });
  }
  let phase = state.phase, blocked: string | null = state.blocked_reason;
  const kinds = ids.map(id => nexts[id]!.action);
  if (GENERATION_PHASES.has(state.phase) || ['assembled', 'qc_done', 'awaiting_sample_confirmation'].includes(state.phase) && kinds.some(kind => kind !== 'done')) {
    const active = kinds.filter(kind => kind !== 'done');
    if (kinds.includes('blocked')) { phase = 'blocked'; blocked = blockedShotReason(ids.filter(id => nexts[id]!.action === 'blocked'), serverSuccesses); }
    else if (kinds.includes('reconcile')) { phase = 'reconcile_required'; blocked = null; }
    else if (kinds.some(kind => ['submit', 'poll', 'fetch', 'syncnet', 'review'].includes(kind))) { phase = 'generating'; blocked = null; }
    else if (kinds.includes('authorize')) { phase = active.every(kind => kind === 'authorize') ? 'prepared' : 'generating'; blocked = null; }
    else if (kinds.includes('agent_rework')) { phase = 'rework_needed'; blocked = null; }
    else if (!active.length) { phase = 'shots_settled'; blocked = null; }
    else if (ids.every(id => readShotLedger(paths, id).attempts.length === 0)) { phase = 'plan_frozen'; blocked = null; }
    else { phase = 'generating'; blocked = null; }
  }
  const same = phase === state.phase && blocked === state.blocked_reason && JSON.stringify(shots) === JSON.stringify(state.shots);
  if (same) return state;
  const next = writeState(paths, deps, state, { phase, shots, blocked_reason: blocked });
  if (phase !== state.phase) timeline(paths, deps, phase, 'phase', { from: state.phase });
  return next;
}
