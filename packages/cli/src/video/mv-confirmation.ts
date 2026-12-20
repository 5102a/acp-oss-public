/** `acp mv confirmation` (read the user's decision on the proposed MV) and `acp mv approve` (human-only: refuses with exit 22 and sends nothing).
 * The user confirms or rejects ON THE SONG PIPELINE PAGE; the CLI only reads those decisions through the SDK method listMVConfirmations (deps.api.video).
 * Nothing in the CLI writes a decision: the only Runtime calls here are those reads and the page-state read used to learn the proposal when no run_root is given. */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { MVProposal, type SongMVConfirmation } from '@acp/contract/video';

import { HUMAN_ONLY_FIX } from '../command-spec.ts';
import { MvLocked, done, flagString, readJsonFile, requireFlag, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, readState, runPaths, setPhase, stateExists } from './mv-ledger.ts';
import { proposalFiles } from './mv-propose.ts';

const SCHEMA = 'mv-confirmation-result-v1';

/** The newest decision on exactly these MV bytes (the list is oldest first); decisions on other bytes are ignored. */
export function latestDecision(records: readonly SongMVConfirmation[], mvSha256: string): SongMVConfirmation | null {
  return records.filter(record => record.mv_sha256 === mvSha256).at(-1) ?? null;
}
export const recordView = (record: SongMVConfirmation) => ({ confirmation_id: record.confirmation_id, decision: record.decision, note: record.note, created_at: record.created_at, mv_sha256: record.mv_sha256, proposal_digest: record.proposal_digest, version_id: record.version_id });

export async function runMvConfirmation(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const songId = requireFlag(flags, 'song'), runRootArg = flagString(flags, 'run-root'), runRoot = runRootArg ? resolve(runRootArg) : null;
  let proposal: { mv_sha256: string; proposal_digest: string; source: 'run_root' | 'page' } | null = null;
  if (runRoot && existsSync(proposalFiles(runRoot).proposal)) { const local = MVProposal.parse(readJsonFile(proposalFiles(runRoot).proposal)); proposal = { mv_sha256: local.mv.sha256, proposal_digest: local.proposal_digest, source: 'run_root' }; }
  else if (!runRoot) {
    // No run_root: the page's own state is the proposal (read-only GET of the song's pipeline detail).
    const detail = await deps.api.music.pipelineSong(songId);
    if (detail?.mv?.mv_sha256) proposal = { mv_sha256: detail.mv.mv_sha256, proposal_digest: detail.mv.proposal_digest, source: 'page' };
  }
  if (!proposal) return { schema: SCHEMA, ok: true, state: 'no_proposal', exit_code: 21, song_id: songId, decision: null, next: { actor: 'cli', action: 'mv_propose', detail: '还没有提议给页面的 MV：先 acp mv propose（或 acp mv auto），再等用户在页面确认。' } };
  const records = await deps.api.video.listMVConfirmations(songId), latest = latestDecision(records, proposal.mv_sha256);
  const track = (phase: 'confirmed' | 'user_rejected' | 'awaiting_human_confirmation', blocked: string | null) => {
    // Best effort: keep mv-state.json in step with the page; a run another process is driving is left alone.
    if (!runRoot || !stateExists(runPaths(runRoot))) return;
    const paths = runPaths(runRoot);
    try { const lock = acquireRunLock(paths, deps); try { const state = readState(paths); if (state.phase !== phase && ['proposed', 'awaiting_human_confirmation', 'user_rejected', 'confirmed'].includes(state.phase)) setPhase(paths, deps, state, phase, { blocked_reason: blocked }, `confirmation_${phase}`); } finally { lock.release(); } }
    catch (error) { if (!(error instanceof MvLocked)) throw error; }
  };
  const common = { song_id: songId, proposal: { mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest, source: proposal.source }, decisions_on_this_mv: records.filter(r => r.mv_sha256 === proposal!.mv_sha256).length };
  if (!latest) { track('awaiting_human_confirmation', null); return { schema: SCHEMA, ok: true, state: 'awaiting_human_confirmation', exit_code: 21, ...common, decision: null, next: { actor: 'user', action: 'confirm_mv_on_page', detail: '用户还没有在页面上确认这版 MV：等他点「确认 MV」或「不认可」。Agent 不会也不能替他确认。' } }; }
  if (latest.decision === 'approve') { track('confirmed', null); return { schema: SCHEMA, ok: true, state: 'confirmed', exit_code: 0, ...common, decision: 'approve', record: recordView(latest), next: done({ actor: 'cli', action: 'mv_attach', detail: '用户已确认：acp mv attach --run-root <R> --slug <slug>（放进发行目录的 video/，写旁路文件，不改发行清单）。' }) }; }
  track('user_rejected', `用户不认可这版 MV：${latest.note ?? ''}`);
  return { schema: SCHEMA, ok: false, state: 'user_rejected', exit_code: 2, code: 'MV_USER_REJECTED', message: `用户在页面上不认可这版 MV：${latest.note ?? '（无备注）'}`, fix: '按用户的备注返修（acp mv rework / acp mv assemble --pick …），再提议新的版本。', ...common, decision: 'reject', note: latest.note, record: recordView(latest),
    next: { actor: 'agent', action: 'rework_after_rejection', detail: `用户的备注：${latest.note ?? ''}。按备注返修后重新组装、QC、审查并提议；同一个文件不会再被提议。` } };
}

/** `mv approve`: documents in the contract that confirming an MV is the user's page button. Exit 22, no request. */
export async function runMvApprove(_flags: Flags, _deps: MvDeps): Promise<MvResult> {
  return { schema: 'mv-approve-result-v1', ok: false, state: 'human_only', code: 'AGENT_POLICY_VIOLATION', message: 'acp mv approve 是 human_only 命令：确认 MV 只能由用户在歌曲流水线页面点「确认 MV」，CLI 一律拒绝执行（没有发出任何请求）',
    fix: HUMAN_ONLY_FIX['mv approve'] ?? '确认 MV 只能由用户在歌曲流水线页面操作。', exit_code: 22, next: { actor: 'user', action: 'confirm_mv_on_page', detail: '请用户在歌曲流水线页面观看 MV 后点「确认 MV」或「不认可」；Agent 用 acp mv confirmation 只读查看结果。' } };
}

