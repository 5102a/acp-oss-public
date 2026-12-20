/** A fake Runtime for the song-production CLI tests: the production view is derived from the same rules as the real one
 * (packages/runtime/src/music/song-production-service.ts view()), so the CLI state machine is exercised against realistic transitions.
 * Nothing here opens a socket or starts a process. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '@acp/contract';
import { SongBrief, SongVersion } from '@acp/contract/music';
import type { AutoDeps } from '../../src/music/song-auto.ts';

export const PROJECT = 'proj-song', SONG = 'song-1', CAP = 3;
export const brief = SongBrief.parse({ title: '站台还亮着', theme: '夜归', language: 'zh', style: 'warm acoustic folk' });
export const LYRICS = '[Verse]\n站台还亮着';
export const FREEZE_SHA = 'f'.repeat(64);

export interface FakeVersion { version_id: string; round: number; seed: number | null; region: 'cn' | 'international'; site_reason: string | null; rate: number; weak: number;
  check: null | { state: 'running' | 'done' | 'failed'; pending: number }; master: boolean; mp3: boolean; created: number; node_id: string; job_id: string }
export interface FakeJob { job_id: string; node_id: string; status: string; audio: string; created: number; registered: boolean }

export function songRuntime(t: { after(fn: () => void): void }, options: { rates?: number[]; frozen?: boolean; jobStatus?: 'succeeded' | 'running'; regions?: Array<'cn' | 'international'>; weak?: number[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-song-auto-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rates = options.rates ?? [0.95];
  const st = { freeze: options.frozen === false ? null : { freeze_id: 'frz_1', song_id: SONG, project_id: PROJECT, revision: 1, brief, lyrics: LYRICS, freeze_sha256: FREEZE_SHA, consensus_basis: 'agreed' as const, unresolved_objections: [], creative_receipt_sha256: 'e'.repeat(64), created_at: '2026-10-26T00:00:00.000Z' },
    round: 1, roundOpened: null as null | { by: 'user_reject'; at: string; reasons: string[]; note: string | null }, finalized: null as string | null,
    versions: [] as FakeVersion[], jobs: [] as FakeJob[], renderIndex: 0, clock: 0, finishCalls: [] as any[], checkStarts: [] as string[], sleeps: 0 };
  const ctl = { jobStatus: options.jobStatus ?? 'succeeded', prepareFails: [] as Array<(input: any) => Error | null>, songFails: [] as Array<() => Error | null>, finish: 'awaiting_human_listening' as string,
    finishThrows: null as Error | null, checkFails: 0, onSleep: [] as Array<() => void>, bindings: [{ binding_id: 'cn-route', region: 'cn', simple_candidate_ready: true, reason: 'fixture' }] as any[] };
  const calls = { prepares: 0, submits: 0, completes: 0, quotes: 0, views: 0, production: 0 };
  const prepared: any[] = [];
  const nodes = new Map<string, { project: string; input: any }>();

  const inRound = () => st.versions.filter(version => version.round === st.round);
  const view = () => {
    const round = inRound();
    const pending = st.jobs.filter(job => ['queued', 'running'].includes(job.status) || job.status === 'succeeded' && !job.registered).length;
    const checkOf = (version: FakeVersion) => version.check === null ? null : { song_id: SONG, version_id: version.version_id, state: version.check.state, engine: 'fake-r2t2', audio: 'mix' as const,
      match_rate: version.check.state === 'done' ? version.rate : null, verdict: version.check.state === 'done' ? (version.rate >= 0.9 ? 'pass' as const : 'failed' as const) : null,
      weak_lines: version.check.state === 'done' ? Array.from({ length: version.weak }, (_, i) => ({ line_id: `l${i}`, text: `弱句${i}`, heard: '听成别的', match_rate: 0.5 })) : [], report: null,
      started_at: '2026-10-26T00:00:00.000Z', finished_at: version.check.state === 'done' ? '2026-10-26T00:01:00.000Z' : null, duration_ms: null,
      error: version.check.state === 'failed' ? { code: 'R2T2_FAILED', message: '本机引擎失败', fix: '看日志' } : null };
    const done = (version: FakeVersion) => version.check?.state === 'done';
    const passing = round.find(version => done(version) && version.rate >= 0.9);
    let handover: any = null;
    if (passing) handover = { version_id: passing.version_id, kind: 'pass', match_rate: passing.rate, reason: `第 ${round.indexOf(passing) + 1} 次渲染的发音匹配率 ${Math.round(passing.rate * 1000) / 10}%，达到 90%` };
    else if (round.length >= CAP && round.every(done)) { let best = round[0]!; for (const version of round) if (version.rate >= best.rate) best = version; handover = { version_id: best.version_id, kind: 'best_of', match_rate: best.rate, reason: '3 次渲染都未到 90%，挑匹配率最高的一版' }; }
    const handed = handover ? st.versions.find(version => version.version_id === handover.version_id)! : null;
    let state: string, next: any;
    const command = `acp music-workspace auto ${PROJECT} --song ${SONG}`;
    if (st.finalized) { state = 'finalized'; next = { owner: 'system', action: '已定稿', command: null }; }
    else if (!st.freeze) { state = 'needs_freeze'; next = { owner: 'agent', action: '完成写词评审后 acp music-create freeze', command: null }; }
    else if (pending > 0) { state = 'rendering'; next = { owner: 'agent', action: '渲染进行中', command }; }
    else if (handover) { if (!handed!.master) { state = 'post_production'; next = { owner: 'agent', action: '给交付的版本做母带和 MP3', command }; } else { state = 'awaiting_user'; next = { owner: 'user', action: '在歌曲页面试听后点确认定稿或不认可', command: null }; } }
    else if (round.some(version => !done(version))) { state = 'checking'; next = { owner: 'agent', action: '等本机发音检查完成', command }; }
    else if (round.length === 0) { state = 'ready_to_render'; next = { owner: 'agent', action: '冻结的歌词和风格可以渲染', command }; }
    else { state = 'needs_rework'; next = { owner: 'agent', action: '发音匹配未到 90%，重新渲染', command }; }
    return { schema: 'acp-song-production-v1', song_id: SONG, project_id: PROJECT, title: brief.title, freeze: st.freeze, round: st.freeze ? st.round : 0,
      round_opened: !st.freeze ? null : st.round === 1 ? { by: 'initial', at: st.freeze.created_at, reasons: [], note: null } : st.roundOpened,
      render_cap: CAP, renders_in_round: round.length, renders_in_flight: pending, coins_in_round: round.length * 10, coins_total: st.versions.length * 10,
      versions: st.versions.map(version => ({ version_id: version.version_id, round: version.round, created_at: '2026-10-26T00:00:00.000Z', seed: version.seed, region: version.region, site_reason: version.site_reason,
        coins: 10, check: checkOf(version), master_version_id: version.master ? `${version.version_id}-master` : null,
        mp3: version.master && version.mp3 ? { material_id: `${version.version_id}-mp3`, sha256: 'c'.repeat(64) } : null })),
      handover, finalized_version_id: st.finalized, state, next };
  };
  /** One poll of the Runtime: running checks make progress. */
  const tickChecks = () => { for (const version of st.versions) if (version.check?.state === 'running') { version.check.pending -= 1; if (version.check.pending <= 0) version.check = { state: ctl.checkFails > 0 ? (ctl.checkFails--, 'failed') : 'done', pending: 0 }; } };
  const jobOf = (id: string) => st.jobs.find(job => job.job_id === id)!;

  const api: any = { baseUrl: 'http://127.0.0.1:18799',
    music: {
      async songProduction(song: string) { calls.views++; const refusal = ctl.songFails.shift()?.(); if (refusal) throw refusal; if (song !== SONG) throw new PlatformError('TASK_NOT_FOUND', '没有这首歌', 'x', 404); tickChecks(); return view(); },
      async production() { calls.production++; return { songs: [view()] }; },
      async bindings() { return { bindings: ctl.bindings, unavailable_reason: null }; },
      async prepareSimple(project: string, input: any) {
        calls.prepares++; const refusal = ctl.prepareFails.shift()?.(input); if (refusal) throw refusal;
        const v = view();
        if (v.state === 'needs_freeze') throw new PlatformError('CREATIVE_NOT_FROZEN', '还没有创作冻结', '先 music-create freeze', 409);
        if (input.freeze_sha256 !== FREEZE_SHA || input.song_id !== SONG) throw new PlatformError('CREATIVE_MISMATCH', '不是最新冻结', 'x', 409);
        if (v.renders_in_round + v.renders_in_flight >= CAP) throw new PlatformError('SONG_ROUND_RENDER_CAP', '本轮已满', 'x', 409);
        const node_id = 'music_simple_' + input.idempotency_key.replace(/-/g, '').slice(0, 24); prepared.push(input); nodes.set(node_id, { project, input });
        return { song: { project_id: project, song_id: SONG }, node_id, input, creative_review: 'not_reviewed' }; },
      async completeSimple(project: string, node: string, { job_id }: any) {
        calls.completes++; const job = jobOf(job_id), meta = nodes.get(node);
        const existing = st.versions.find(version => version.node_id === node);
        const register = (): FakeVersion => {
          const index = st.renderIndex++, input = meta!.input;
          const version: FakeVersion = { version_id: `ver-${index + 1}`, round: st.round, seed: input.seed ?? null, region: ctl.bindings.find((b: any) => b.binding_id === input.binding_id)?.region ?? 'cn', site_reason: input.site_reason ?? null,
            rate: rates[Math.min(index, rates.length - 1)]!, weak: options.weak?.[index] ?? 0, check: null, master: false, mp3: false, created: st.clock, node_id: node, job_id };
          st.versions.push(version); job.registered = true; return version;
        };
        const version = existing ?? register();
        return SongVersion.parse({ version_id: version.version_id, song_id: SONG, project_id: project, version: st.versions.indexOf(version) + 1, content_sha256: 'b'.repeat(64), created_at: new Date().toISOString(),
          brief: meta!.input.brief, assets: [{ material_id: job.audio, sha256: 'a'.repeat(64), role: 'audio', label: 'audio', source: 'generated' }],
          usage: { subject: { kind: 'unknown', identity: 'fixture' }, purpose: 'research', description: 'fixture' } }); },
      async startPronunciationCheck(song: string, version: string) {
        st.checkStarts.push(version); const found = st.versions.find(item => item.version_id === version)!;
        if (!found.check || found.check.state === 'failed') found.check = { state: 'running', pending: 2 };
        return { song_id: song, version_id: version, state: found.check.state, engine: 'fake', audio: 'mix', match_rate: null, verdict: null, weak_lines: [], report: null, started_at: '2026-10-26T00:00:00.000Z', finished_at: null, duration_ms: null, error: null }; },
    },
    async listProjectGraphJobs() { return st.jobs.map(job => ({ job_id: job.job_id, project_id: PROJECT, node_id: job.node_id, status: job.status, outputs: { audio: job.audio }, run_ids: [], error: null, created_at: '', updated_at: '', finished_at: null })); },
    async paidQuote() { calls.quotes++; return { paid: false, mode: 'off', confirm_token: 'tok', domain: 'music_render', target_key: SONG, expected_submissions: 1 }; },
    async createPaidAuthorization() { return { would_deny: null }; },
    async submitGraphJob(project: string, node_id: string) {
      calls.submits++;
      const existing = st.jobs.find(job => job.node_id === node_id); if (existing) return graphJob(existing);
      const job: FakeJob = { job_id: 'job_' + randomUUID(), node_id, status: ctl.jobStatus, audio: 'material_' + randomUUID(), created: st.clock, registered: false }; st.jobs.push(job); return graphJob(job); },
    async getGraphJob(id: string) { return graphJob(jobOf(id)); },
    tasks: { async getWorkbenchTask() { return { task: { external_outcome_unknown: false } }; } },
  };
  const graphJob = (job: FakeJob) => ({ job_id: job.job_id, project_id: PROJECT, node_id: job.node_id, status: job.status, run_ids: ['run_x'], outputs: job.status === 'succeeded' ? { audio: job.audio } : {}, error: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), finished_at: null });

  const logs: Array<Record<string, unknown>> = [];
  const deps = (over: Partial<AutoDeps> = {}): AutoDeps => ({
    receiptDir: join(dir, 'receipts'), pollMs: 1000, log: line => logs.push(line),
    now: () => st.clock, sleep: async ms => { st.clock += ms; st.sleeps++; for (const hook of ctl.onSleep.splice(0)) hook(); },
    version: async (_song, versionId) => { const version = st.versions.find(item => item.version_id === versionId)!; return { assets: [{ role: 'audio', label: 'audio', material_id: jobOf(version.job_id).audio, sha256: 'a'.repeat(64) }] } as any; },
    finishDir: (song, versionId) => join(dir, 'post', song, versionId),
    finish: async input => {
      st.finishCalls.push(input); if (ctl.finishThrows) throw ctl.finishThrows;
      if (ctl.finish === 'awaiting_human_listening') { const version = st.versions.find(item => item.version_id === input.version_id)!; version.master = true; version.mp3 = true;
        return { state: ctl.finish, summary: { run_dir: input.run_dir, mp3: { path: join(input.run_dir, 'mp3', 'm.mp3'), sha256: 'c'.repeat(64) }, mp3_asset: { material_id: `${input.version_id}-mp3` } } }; }
      return { state: ctl.finish, summary: { reason: '分轨任务还在跑', next: '稍后继续', blocking_gaps: [{ code: 'mp3_derivation_refused', detail: 'x', next: 'y' }] } };
    },
    ...over });
  return { dir, st, ctl, calls, prepared, api, deps, logs, view, nodes };
}
export type SongRuntime = ReturnType<typeof songRuntime>;
