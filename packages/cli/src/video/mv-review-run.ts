/** native_av review through the Runtime (wraps `media-review run` / `get`): the shared building block of the window review (C1) and the shot / assembly reviews (C2).
 * A review is never replayed: when a run's outcome is unknown the run is looked up (node-runs since the start time) and, failing that, left for `mv reconcile`. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type MVReviewVerdict } from '@acp/contract/video';

import { RuntimeUnavailable } from '../runtime-retry.ts';
import { downloadMaterial, errorCode, errorStatus, errorText, isTransportError, sha256Hex, type Json, type MvDeps } from './mv-core.ts';
import { ledgerEvent, type RunPaths } from './mv-ledger.ts';

export const NATIVE_AV_CHECKS = ['identity', 'costume', 'action', 'hands_props', 'continuity', 'framing', 'audio_quality', 'audio_content', 'av_sync'] as const;
export const OMP_LOCK_RELATIVE = ['local-omp-process-receipts', 'native-state.lock'] as const;
export const ompLockPath = (deps: MvDeps): string => join(deps.paths.dataDir, ...OMP_LOCK_RELATIVE);

export interface ReviewReport { node_run_id: string; report_material_id: string; report: Json; report_sha256: string }
export interface Judgement { verdict: MVReviewVerdict; final_fail_checks: number; consensus_score: number | null; non_pass: string[] }

/** Fetches and validates the dual-model report of a finished judge run (v3/v4 reports carry the final checks). */
export async function fetchReviewReport(deps: MvDeps, nodeRunId: string): Promise<ReviewReport | { invalid: string }> {
  const run = await deps.api.getNodeRun(nodeRunId);
  if (run.status !== 'succeeded') return { invalid: `审查运行 ${nodeRunId} 的状态是 ${run.status}` };
  let outputs: Json = {};
  try { outputs = JSON.parse(run.outputs_json ?? '{}'); } catch { return { invalid: '审查运行的输出无法解析' }; }
  if (!outputs.verdict) return { invalid: '审查运行没有报告输出（verdict）' };
  const bytes = await downloadMaterial(deps.api, outputs.verdict);
  let report: Json;
  try { report = JSON.parse(bytes.toString('utf8')); } catch { return { invalid: '审查报告不是 JSON' }; }
  if (typeof report.schema !== 'string' || !['acp-native-av-review-v3', 'acp-native-av-review-v4'].includes(report.schema)) return { invalid: `审查报告 schema 不是双模型 v3/v4：${String(report.schema)}` };
  if (report.execution_status !== 'succeeded' || !['pass', 'review', 'fail', 'cannot_judge'].includes(report.verdict)) return { invalid: '审查报告不完整（execution_status 或 verdict）' };
  if (!report.dual_model?.final_checks || typeof report.dual_model.final_checks !== 'object') return { invalid: '审查报告缺少 dual_model.final_checks' };
  return { node_run_id: nodeRunId, report_material_id: outputs.verdict, report, report_sha256: sha256Hex(bytes) };
}

/**
 * The verdict of a report. With `only` (e.g. the two audio checks of a window review) the verdict is computed from those final checks alone:
 * every one pass -> pass, any fail -> fail, otherwise (unresolved / missing) -> review. Without it the report's own verdict is used and every non-pass check counts.
 */
export function judge(report: Json, only?: readonly string[]): Judgement {
  const checks: Json = report.dual_model?.final_checks ?? {};
  const names = (only ?? NATIVE_AV_CHECKS).filter(name => Object.hasOwn(checks, name) || only !== undefined);
  const nonPass = names.filter(name => checks[name] !== 'pass');
  const score = typeof report.score === 'number' && Number.isFinite(report.score) ? Math.min(100, Math.max(0, report.score)) : null;
  let verdict: MVReviewVerdict;
  if (only) verdict = !names.length || names.some(name => checks[name] === undefined) ? 'cannot_judge' : names.every(name => checks[name] === 'pass') ? 'pass' : names.some(name => checks[name] === 'fail') ? 'fail' : 'review';
  else verdict = report.verdict as MVReviewVerdict;
  return { verdict, final_fail_checks: nonPass.length, consensus_score: score, non_pass: nonPass };
}

export type RunLookup = { state: 'none' } | { state: 'running'; node_run_id: string } | { state: 'succeeded'; node_run_id: string } | { state: 'failed'; node_run_id: string } | { state: 'ambiguous'; node_run_ids: string[] };
/** The runs of a judge node created at or after `sinceIso` (prototype: "the node's only run since started_at"). */
export async function findReviewRun(deps: MvDeps, projectId: string, judgeNode: string, sinceIso: string): Promise<RunLookup> {
  const history = await deps.api.listProjectNodeRuns(projectId);
  const since = Date.parse(sinceIso);
  const runs = (history.runs ?? []).filter((run: Json) => run.node_id === judgeNode && Date.parse(run.created_at) >= since - 1000);
  if (!runs.length) return { state: 'none' };
  if (runs.length > 1) return { state: 'ambiguous', node_run_ids: runs.map((run: Json) => run.node_run_id) };
  const run = runs[0]!;
  return { state: run.status === 'succeeded' ? 'succeeded' : run.status === 'running' ? 'running' : 'failed', node_run_id: run.node_run_id };
}

export type ReviewAttempt =
  | { kind: 'completed'; fetched: ReviewReport; started_at: string }
  | { kind: 'technical_failure'; reason: string; code: string | null; started_at: string }
  | { kind: 'unknown'; reason: string; started_at: string; node_run_id: string | null }
  | { kind: 'busy'; reason: string }
  /** The Runtime was draining and refused to start the run (503 RUNTIME_MAINTENANCE): no run exists, so this is neither an attempt nor an unknown outcome. */
  | { kind: 'retry_later'; reason: string };

/**
 * Runs one judge node once. `ledgerId` is the key in ledger.jsonl (started -> finished | unknown). Never called twice for the same unknown outcome:
 * the caller reads the ledger first and goes to `resolveUnknownReview` instead.
 */
export async function runReviewOnce(deps: MvDeps, paths: RunPaths, spec: { projectId: string; judgeNode: string; ledgerId: string; kind: string; meta?: Json }): Promise<ReviewAttempt> {
  if (existsSync(ompLockPath(deps))) return { kind: 'busy', reason: `OMP 状态锁被占用（${ompLockPath(deps)}）：另一项 native_av 审查正在跑，审查只能串行` };
  const startedAt = deps.now();
  ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'started', project_id: spec.projectId, judge_node: spec.judgeNode, ...(spec.meta ?? {}) });
  let nodeRunId: string | null = null;
  try {
    const result = await deps.api.runGraphNodeSync(spec.projectId, spec.judgeNode, {});
    nodeRunId = result.node_run_id ?? null;
  } catch (error) {
    // A drain refuses before anything is created (raw 503 RUNTIME_MAINTENANCE, or the retry budget ran out while it kept saying so): proof that no run exists. The ledger entry is closed as not started.
    if (errorCode(error) === 'RUNTIME_MAINTENANCE' || (error instanceof RuntimeUnavailable && error.reason === 'maintenance')) {
      ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'finished', outcome: 'not_started', code: 'RUNTIME_MAINTENANCE', message: errorText(error) });
      return { kind: 'retry_later', reason: errorText(error) };
    }
    if (errorCode(error) === 'RUNTIME_BUSY') { ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'finished', outcome: 'busy' }); return { kind: 'busy', reason: errorText(error) }; }
    if (isTransportError(error) || errorStatus(error) === null) return unknownOutcome(deps, paths, spec, startedAt, errorText(error));
    // The Runtime answered with an error: no review report exists for this attempt.
    ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'finished', outcome: 'technical_failure', code: errorCode(error), message: errorText(error) });
    return { kind: 'technical_failure', reason: errorText(error), code: errorCode(error), started_at: startedAt };
  }
  if (!nodeRunId) return unknownOutcome(deps, paths, spec, startedAt, '审查运行没有返回 node_run_id');
  const fetched = await fetchReviewReport(deps, nodeRunId).catch(error => ({ invalid: `读取审查报告失败：${errorText(error)}` }));
  if ('invalid' in fetched) {
    ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'finished', outcome: 'technical_failure', node_run_id: nodeRunId, message: fetched.invalid });
    return { kind: 'technical_failure', reason: fetched.invalid, code: null, started_at: startedAt };
  }
  ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'finished', outcome: 'completed', node_run_id: nodeRunId, report_sha256: fetched.report_sha256 });
  return { kind: 'completed', fetched, started_at: startedAt };
}

async function unknownOutcome(deps: MvDeps, paths: RunPaths, spec: { projectId: string; judgeNode: string; ledgerId: string; kind: string }, startedAt: string, reason: string): Promise<ReviewAttempt> {
  // One lookup (read-only): the run may well have finished on the Runtime side.
  let lookup: RunLookup = { state: 'none' };
  try { lookup = await findReviewRun(deps, spec.projectId, spec.judgeNode, startedAt); } catch { /* Runtime unreachable: stays unknown */ }
  if (lookup.state === 'succeeded') {
    const fetched = await fetchReviewReport(deps, lookup.node_run_id).catch(() => null);
    if (fetched && !('invalid' in fetched)) {
      ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'reconciled', outcome: 'completed', node_run_id: lookup.node_run_id, report_sha256: fetched.report_sha256 });
      return { kind: 'completed', fetched, started_at: startedAt };
    }
  }
  const nodeRunId = lookup.state === 'running' || lookup.state === 'succeeded' || lookup.state === 'failed' ? lookup.node_run_id : null;
  ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'unknown', reason, node_run_id: nodeRunId, lookup: lookup.state });
  return { kind: 'unknown', reason, started_at: startedAt, node_run_id: nodeRunId };
}

/** Looks an unknown review up once more without ever re-running it (the first step of `mv reconcile --review`). */
export async function resolveUnknownReview(deps: MvDeps, paths: RunPaths, spec: { projectId: string; judgeNode: string; ledgerId: string; kind: string; startedAt: string }): Promise<ReviewAttempt> {
  let lookup: RunLookup;
  try { lookup = await findReviewRun(deps, spec.projectId, spec.judgeNode, spec.startedAt); }
  catch (error) { return { kind: 'unknown', reason: `Runtime 不可读：${errorText(error)}`, started_at: spec.startedAt, node_run_id: null }; }
  if (lookup.state === 'succeeded') {
    const fetched = await fetchReviewReport(deps, lookup.node_run_id).catch(() => null);
    if (fetched && !('invalid' in fetched)) {
      ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'reconciled', outcome: 'completed', node_run_id: lookup.node_run_id, report_sha256: fetched.report_sha256 });
      return { kind: 'completed', fetched, started_at: spec.startedAt };
    }
    return { kind: 'unknown', reason: '找到了成功的审查运行，但报告无效', started_at: spec.startedAt, node_run_id: lookup.node_run_id };
  }
  if (lookup.state === 'failed') {
    ledgerEvent(paths, deps, { id: spec.ledgerId, kind: spec.kind, status: 'reconciled', outcome: 'technical_failure', node_run_id: lookup.node_run_id });
    return { kind: 'technical_failure', reason: `审查运行 ${lookup.node_run_id} 失败`, code: null, started_at: spec.startedAt };
  }
  return { kind: 'unknown', reason: lookup.state === 'running' ? `审查运行 ${lookup.node_run_id} 仍在运行` : lookup.state === 'ambiguous' ? `同一节点有多个运行：${lookup.node_run_ids.join('、')}` : '没有找到这次审查的运行', started_at: spec.startedAt, node_run_id: lookup.state === 'running' ? lookup.node_run_id : null };
}
