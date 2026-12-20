import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { type MusicPipelineSongDetail } from '@acp/contract/music';
import { machineConfig } from '../config/machine.ts';
import type { RuntimeService } from '../store.ts';
import { MusicPipelineService } from './music-pipeline-service.ts';

/** Only the exact human approval cited by the current master can start free preparation. */
export function canAutomaticallyPrepareRelease(detail: MusicPipelineSongDetail): boolean {
  const final = detail.finalization, candidate = detail.candidate;
  const accepted = detail.acceptances.find(item => item.acceptance_id === final?.human_acceptance_id);
  return final?.kind === 'human' && final.audio_role === 'master' && !!candidate &&
    final.version_id === candidate.version_id && final.candidate?.material_id === candidate.material_id && final.candidate?.sha256 === candidate.sha256 &&
    accepted?.decision === 'approve' && accepted.version_id === candidate.version_id && accepted.audio_role === 'master' &&
    accepted.candidate.material_id === candidate.material_id && accepted.candidate.sha256 === candidate.sha256 &&
    !detail.release_authorization &&
    !(detail.release?.release_ready === true && detail.release_card?.manifest_matches === true && detail.release_authorize_request);
}

const runFile = promisify(execFile);
async function runPreparation(args: string[]): Promise<unknown> {
  const config = machineConfig();
  const { stdout } = await runFile(process.execPath, ['--import', 'tsx', join(config.repoRoot, 'packages/cli/src/index.ts'), 'music-eval', 'release-prepare', ...args],
    { cwd: config.repoRoot, windowsHide: true, shell: false, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 });
  return JSON.parse(stdout);
}

/** Free local work only: no render, authorization, provider call, platform submission, or new human record. */
export class AutomaticReleasePreparation {
  private readonly active = new Map<string, Promise<void>>();
  private readonly pending = new Set<string>();
  private tail = Promise.resolve();
  constructor(private readonly runtime: RuntimeService, private readonly options: {
    pipeline?: Pick<MusicPipelineService, 'getSong' | 'upsertRun'>;
    run?: (args: string[]) => Promise<unknown>;
  } = {}) {}

  schedule(songId: string): void {
    if (this.active.has(songId)) { this.pending.add(songId); return; }
    // Let the decision response finish before reading and starting the local archive checks.
    const done = this.tail.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(() => this.prepare(songId))
      .catch(error => console.error('[runtime] automatic release preparation failed', { song_id: songId, error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { this.active.delete(songId); if (this.pending.delete(songId)) this.schedule(songId); });
    this.active.set(songId, done);
    this.tail = done;
  }

  async idle(): Promise<void> { while (this.active.size) await Promise.allSettled(this.active.values()); }

  resumeInterrupted(): void {
    const rows = this.runtime.getStore().db.prepare("SELECT song_id FROM music_pipeline_runs WHERE run_key LIKE 'release:auto:%' AND state='running'").all() as Array<{ song_id: string }>;
    for (const row of rows) this.schedule(row.song_id);
  }

  afterLicenseConfirmed(): void {
    const rows = this.runtime.getStore().db.prepare("SELECT song_id FROM music_pipeline_runs WHERE run_key LIKE 'release:auto:%' AND state<>'running' AND json_extract(summary_json,'$.release_ready') IS NOT 1").all() as Array<{ song_id: string }>;
    for (const row of rows) this.schedule(row.song_id);
  }

  private async prepare(songId: string): Promise<void> {
    const pipeline = this.options.pipeline ?? new MusicPipelineService(this.runtime);
    const detail = await pipeline.getSong(songId);
    if (!canAutomaticallyPrepareRelease(detail) || this.runtime.getProject(detail.project_id).status !== 'active') return;
    const row = this.runtime.getStore().db.prepare("SELECT summary_json FROM music_pipeline_runs WHERE song_id=? AND kind='finish' AND json_extract(summary_json,'$.master_version_id')=? ORDER BY updated_at DESC LIMIT 1")
      .get(songId, detail.candidate!.version_id) as { summary_json: string } | undefined;
    const summary = row ? JSON.parse(row.summary_json) : null;
    const runDir = summary?.run_dir;
    const key = `release:auto:${songId}`;
    const publish = (state: string, releaseReady: null | false, message?: string) => pipeline.upsertRun(key, {
      kind: 'release_preflight', project_id: detail.project_id, song_id: songId, version_id: detail.candidate!.version_id, state,
      summary: { release_ready: releaseReady, findings: message ? [{ code: 'automatic_prepare_failed', message, layer: 'release' }] : [] },
    });
    try {
      if (typeof runDir !== 'string' || !isAbsolute(runDir) || !existsSync(join(runDir, 'finish.json')))
        throw new Error('缺少当前母带的原后期记录，无法自动整理发行资料');
      const started = publish('running', null);
      const config = machineConfig();
      const args = ['--song', songId, '--finish-run', runDir, '--base-url', config.runtimeUrl, '--releases-dir', config.releasesDir];
      if (detail.release?.release_slug) args.push('--slug', detail.release.release_slug);
      const result = await (this.options.run ?? runPreparation)(args) as { state?: string; message?: string; preflight?: { ran?: boolean; release_ready?: boolean } };
      if (result.state !== 'prepared' || result.preflight?.ran !== true)
        throw new Error(result.message || '本地发行整理未完成，请查看原后期记录');
      const actual = this.runtime.getStore().db.prepare("SELECT state,summary_json,updated_at FROM music_pipeline_runs WHERE song_id=? AND version_id=? AND kind='release_preflight' AND run_key<>? ORDER BY updated_at DESC LIMIT 1")
        .get(songId, detail.candidate!.version_id, key) as { state: string; summary_json: string; updated_at: string } | undefined;
      if (!actual || actual.updated_at < started.updated_at) throw new Error('发行预检没有读回本次检查记录');
      // Preserve the CLI's actual checklist, including failures, and settle our own restart marker.
      pipeline.upsertRun(key, { kind: 'release_preflight', project_id: detail.project_id, song_id: songId, version_id: detail.candidate!.version_id,
        state: actual.state, summary: JSON.parse(actual.summary_json) });
    } catch (error) {
      publish('failed', false, (error instanceof Error ? error.message : String(error)).slice(0, 600));
    }
  }
}
