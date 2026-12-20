import { machineConfig } from '../config/machine.ts';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { constants as osConstants, homedir, setPriority } from 'node:os';
import { createConnection } from 'node:net';
import { MusicLyricsAlignmentRequest, MusicLyricsAlignmentResponse, PlatformError, SongMaterialIdentity } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import { assertRuntimeAcceptingNewWork, isRuntimeDraining } from '../runtime-maintenance.ts';
import { assertSopReviewAgent, loadSopReviewAgent } from '../bootstrap/sop-review-agent.ts';
import { assertMusicModelHost, beginMusicModelReview } from './music-model-boundary.ts';
import { SongService } from './song-service.ts';
import { MusicPipelineService } from './music-pipeline-service.ts';
import { asrScript, prehumanAttemptPaths, runLyricsAlign, type LyricsAlignDeps } from './lyrics-alignment-run.ts';
import { assertLocalNativeAudioReady, localNativeAudioTransport, NATIVE_AUDIO_REPORTED_MODEL_IDS } from './native-audio-review-service.ts';
import { localSecondaryAudioReviewer } from '../media/omni-gateway-reviewer.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { verifyMusicLyricsResolution } from './music-lyrics-resolution-events.ts';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string): never { throw new PlatformError('VALIDATION_FAILED', message, '保留原对齐attempt与逐请求日志，核对目标Runtime和来源；不重放unknown。', 422); }
function contained(root: string | string[], path: string): string {
  const actual = realpathSync(path);
  const inside = (base: string) => { const rest = relative(base, actual); return !(rest === '..' || rest.startsWith('..' + sep) || isAbsolute(rest)); };
  if (!(Array.isArray(root) ? root : [root]).some(inside)) fail('歌词对齐目录越过目标 Runtime');
  return actual;
}
/** The folders this Runtime owns: its data root, and the release folder it was started with (ACP_RELEASES_DIR, which may sit beside the data root). */
function ownedRoots(root: string): { roots: string[]; releases: string } {
  const configured = process.env.ACP_RELEASES_DIR;
  let releases = join(root, 'releases');
  try { if (configured) releases = realpathSync(configured); } catch { /* a configured folder that does not exist yet adds nothing */ }
  return { roots: releases === join(root, 'releases') ? [root] : [root, releases], releases };
}
/** A copied run may contain links; model work must not write through one into another Runtime. */
function rejectLinks(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) fail('歌词对齐目录含符号链接或junction，请先显式迁移真实文件');
    if (entry.isDirectory()) rejectLinks(join(directory, entry.name));
  }
}
const portOpen = (port: number) => new Promise<boolean>(done => { const socket = createConnection({ host: '127.0.0.1', port }); const end = (ok: boolean) => { socket.destroy(); done(ok); }; socket.setTimeout(3000, () => end(false)); socket.once('connect', () => end(true)); socket.once('error', () => end(false)); });
type Options = { assertOwned?: () => void; authorize?: (projectId: string) => void; asr?: LyricsAlignDeps['asr']; models?: LyricsAlignDeps['models'] };

export class MusicLyricsAlignmentService {
  constructor(private readonly runtime: RuntimeService, private readonly options: Options = {}) {}

  async align(raw: unknown): Promise<MusicLyricsAlignmentResponse> {
    const input = MusicLyricsAlignmentRequest.parse(raw), store = this.runtime.getStore();
    input.args.modelReview ??= false;
    const database = store.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')?.file;
    if (typeof database !== 'string' || !database || store.schemaMode !== 'versioned') fail('歌词对齐要求目标 Runtime 的持久版本化数据库');
    const root = realpathSync(dirname(database));
    if (realpathSync(input.data_root) !== root) fail('data_root 与目标 Runtime 不一致');
    input.data_root = root;
    const own = ownedRoots(root);
    const releases = input.args.finishRun ? own.releases : contained(own.roots, input.releases_dir);
    const target = input.args.finishRun ? contained(own.roots, input.args.finishRun) : contained(releases, join(releases, input.args.slug!));
    if (input.args.finishRun) input.args.finishRun = target;
    input.releases_dir = releases;
    rejectLinks(target);
    const source = input.args.finishRun ? join(target, 'finish.json') : join(target, 'metadata', 'release_manifest.json');
    if (sha(readFileSync(source)) !== input.source_sha256) fail('对齐来源文件SHA变化');
    const owned = this.options.assertOwned ?? (() => assertMusicModelHost(database)); owned();
    const songs = new SongService(this.runtime);
    let projectId: string | null = null, songId: string | null = null, versionId: string | null = null, versionSha: string | null = null, request: SongMaterialIdentity | null = null;
    let release: (() => void) | undefined;
    const authorize = () => {
      if (!projectId || this.runtime.getProject(projectId).status !== 'active') fail('对齐项目缺失或不是活动状态');
      if (this.options.authorize) this.options.authorize(projectId);
      else if (input.args.modelReview) assertSopReviewAgent(root, projectId, loadSopReviewAgent(root), 'native_av');
      // Alignment resolves its song through the existing domain reader before any attempt or model call.
      release ??= beginMusicModelReview(store, `alignment:${target}`, projectId);
    };
    const guard = () => { owned(); authorize(); assertRuntimeAcceptingNewWork(store, '歌词片段听审'); };
    const beforeAttempt = (attempt: number, existing: boolean) => {
      owned(); authorize();
      if (!existing) assertRuntimeAcceptingNewWork(store, '歌词对齐尝试');
      const key = sha(`alignment\0${target}\0${attempt}`);
        const policyPath = input.args.finishRun ? join(target, 'lyrics-align', 'alignment-review-policy.json') : join(target, 'metadata', 'lyrics-alignment', 'alignment-review-policy.json');
        // Omitting an already frozen policy flag must not turn an old attempt into a different request.
        const requestHash = snapshotHash({ target, attempt, song_id: songId, version_id: versionId, version_sha256: versionSha,
          review_round_limit: input.args.reviewRoundLimit ?? (existsSync(policyPath) ? 2 : null) });
        const previous = store.db.prepare("SELECT detail_json FROM song_events WHERE event_id=? AND kind='music_model_requested'").get(`songev_align_${key}`);
        if (previous) {
          const prior = JSON.parse(String(previous.detail_json));
          if (prior.request_sha256 !== requestHash) fail('对齐attempt已绑定其他版本或参数');
          request = SongMaterialIdentity.parse(prior.request_material);
          const original = this.runtime.readMaterialV2Bytes(request.material_id).bytes;
          if (sha(original) !== request.sha256) fail('原对齐请求CAS变化');
          const completedEvidence = input.args.finishRun ? prehumanAttemptPaths(target, attempt).evidence : join(target, 'metadata', `lyrics-alignment-dual-attempt-${attempt}.json`);
          if (!existsSync(completedEvidence) && (JSON.parse(original.toString('utf8')).args.modelReview ?? true) !== input.args.modelReview) fail('未完成attempt的模型审核模式已冻结；不得换模式覆盖原请求');
        } else store.transaction(() => {
          const material = this.runtime.registerMaterial({ project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable',
            bytes_base64: Buffer.from(JSON.stringify(input)).toString('base64'), metadata_json: { music_alignment_request: key } });
          request = { material_id: material.material_id, sha256: material.sha256 };
          store.db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(`songev_align_${key}`, songId, songs.get(songId!).revision, 'music_model_requested', versionId,
            JSON.stringify({ request_sha256: requestHash, request_material: request, model_review_required: input.args.modelReview === true }), new Date().toISOString());
        });
    };
    const http: LyricsAlignDeps['http'] = {
      get: async path => {
        const match = /^\/songs\/([^/]+)(?:\/versions\/([^/]+))?$/.exec(path);
        if (!match) fail('不支持的歌词对齐领域读取');
        const song = songs.get(decodeURIComponent(match[1]!));
        if (songId && songId !== song.song_id) fail('同一次对齐不能切换歌曲');
        songId = song.song_id; projectId = song.project_id; authorize();
        if (!match[2]) return song;
        const version = songs.getVersion(song.song_id, decodeURIComponent(match[2])); versionId = version.version_id;
        versionSha = version.content_sha256;
        return version;
      },
      download: async id => {
        const descriptor = this.runtime.getMaterialV2(id), bytes = this.runtime.readMaterialV2Bytes(id).bytes;
        if (!projectId || (descriptor.project_id !== null && descriptor.project_id !== projectId) || bytes.length !== descriptor.size_bytes || sha(bytes) !== descriptor.sha256) fail('对齐素材的项目或实际SHA不一致');
        return bytes;
      },
      put: async (path, body) => {
        const expected = `/music/pipeline/runs/align:${songId}:${versionId}`;
        if (path !== expected) fail('对齐摘要不属于当前歌曲版本');
        return new MusicPipelineService(this.runtime).upsertRun(path.slice('/music/pipeline/runs/'.length), body);
      },
    };
    try {
      const result = await runLyricsAlign(input.args, { http, releasesDir: releases, beforeAttempt, beforeSubmit: guard,
        verifyResolution: (path, binding) => { verifyMusicLyricsResolution(target, readFileSync(contained(target, path)), binding, root); },
        asr: this.options.asr ?? (async observation => {
          guard();
          const file = join(dirname(observation.output_path), `request-${process.pid}-${Date.now()}.json`);
          mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(observation), 'utf8');
          try {
            await new Promise<void>((done, reject) => {
              const child = execFile(machineConfig().python, ['-X', 'utf8', asrScript, file], { encoding: 'utf8', windowsHide: true, timeout: 3600000, maxBuffer: 16 * 1024 * 1024 },
                (error, _stdout, stderr) => error ? reject(new Error(`本地Whisper观察失败：${String(stderr || error).slice(-600)}`)) : done());
              try { if (child.pid !== undefined) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort, same existing ASR priority */ }
            });
          } finally { if (existsSync(file)) unlinkSync(file); }
        }),
        models: async () => {
          owned(); authorize();
          if (isRuntimeDraining(store)) return { gemini: async () => { guard(); throw new Error('unreachable'); }, qwen: { reviewAudio: async () => { guard(); throw new Error('unreachable'); } }, identities: NATIVE_AUDIO_REPORTED_MODEL_IDS };
          if (this.options.models) return this.options.models();
          if (process.env.ACP_AV_DUAL_MODEL !== 'qwen-omni-gateway') fail('目标Runtime未启用Qwen双模型听审');
          await assertLocalNativeAudioReady();
          const configuredPort = Number(process.env.ACP_NATIVE_AUDIO_PORT ?? '');
          const cfgPath = process.env.ACP_NATIVE_AUDIO_CONFIG?.trim();
          const port = Number.isSafeInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535
            ? configuredPort
            : (cfgPath && existsSync(cfgPath) ? Number(/^port:\s*(\d+)/m.exec(readFileSync(cfgPath, 'utf8'))?.[1]) : NaN);
          if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !(await portOpen(port))) fail('本地音频评审代理未就绪，未发出模型请求');
          return { gemini: localNativeAudioTransport, qwen: localSecondaryAudioReviewer(), identities: NATIVE_AUDIO_REPORTED_MODEL_IDS };
        },
      });
      const response = MusicLyricsAlignmentResponse.parse({ request_material: request, result });
      if (request && songId && versionId) store.transaction(() => {
        const bytes = Buffer.from(JSON.stringify(response)), eventId = `songev_align_result_${sha(bytes)}`;
        if (store.db.prepare('SELECT 1 FROM song_events WHERE event_id=?').get(eventId)) return;
        const material = this.runtime.registerMaterial({ project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable', bytes_base64: bytes.toString('base64'), metadata_json: {} });
        store.db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(eventId, songId, songs.get(songId!).revision, 'music_model_result', versionId,
          JSON.stringify({ request_material: request, result_material: { material_id: material.material_id, sha256: material.sha256 } }), new Date().toISOString());
      });
      return response;
    } finally { release?.(); }
  }
}
