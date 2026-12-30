import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep, isAbsolute } from 'node:path';
import { MusicListeningReviewRequest, MusicListeningReviewResult, PlatformError, SongMaterialIdentity } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { Store } from '../db.ts';
import { assertActiveRuntimeHostOwnership } from '../bootstrap/host-heartbeat.ts';
import { assertSopReviewAgent, buildReviewAdapterOptions, loadSopReviewAgent } from '../bootstrap/sop-review-agent.ts';
import { assertRuntimeAcceptingNewWork } from '../runtime-maintenance.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { beginProjectWork } from '../projects/write-guard.ts';
import { localSecondaryAudioReviewer } from '../media/omni-gateway-reviewer.ts';
import { SongService } from './song-service.ts';
import { listenSongEvaluation, listenSongEvaluationQwen, planListeningReview, reconcileSongReview, validateManifest, type GatewayAudioReviewer } from './song-evaluation.ts';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const active = new WeakMap<Store, Set<string>>();
export const isMusicModelReviewInFlight=(store:Store,key:string)=>active.get(store)?.has(key)??false;
export const musicModelReviewsInFlight = (store: Store) => active.get(store)?.size ?? 0;
export function assertMusicModelHost(databasePath: string): void {
  try { assertActiveRuntimeHostOwnership(databasePath); }
  catch { throw new PlatformError('GRAPH_CONFLICT', '目标数据库没有当前 Runtime 的有效宿主心跳', '恢复目标 Runtime 的独占宿主身份后，用原请求对账；不绕过宿主发送模型。', 409); }
}
export function beginMusicModelReview(store: Store, key: string, projectId: string): () => void {
  let pending = active.get(store); if (!pending) { pending = new Set(); active.set(store, pending); }
  if (pending.has(key)) fail('同一模型任务仍在 Runtime 进行');
  const releaseProject = beginProjectWork(store, projectId);
  pending.add(key); return () => { pending.delete(key); releaseProject(); };
}
function fail(message: string): never { throw new PlatformError('VALIDATION_FAILED', message, '核对目标 Runtime、原评测目录和来源摘要；未知请求只对账原回执，不重发。', 422); }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const ref = (m: SongMaterialIdentity) => ({ material_id: m.material_id, sha256: m.sha256 });
const inside = (root: string, path: string) => { const r = relative(root, realpathSync(path)); return r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r); };
type Options = { assertOwned?: () => void; authorize?: (projectId: string) => void; gemini?: typeof listenSongEvaluation; qwen?: GatewayAudioReviewer | null; ompAdapters?: { cliPath: string; cliSha256: string; agentDir: string } };

/** Owns existing review files and their original state machine; the CAS request is a durable identity, never a second queue. */
export class MusicModelBoundaryService {
  constructor(private readonly runtime: RuntimeService, private readonly options: Options = {}) {}

  async listen(raw: unknown): Promise<MusicListeningReviewResult> {
    assertZeroPaidAllowed('listening_gateway', 'MusicModelBoundaryService.listen');
    const input = MusicListeningReviewRequest.parse(raw), store = this.runtime.getStore();
    const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (typeof file !== 'string' || !file || store.schemaMode !== 'versioned') fail('听审需要目标 Runtime 的持久版本化数据库');
    const root = realpathSync(dirname(file)), run = realpathSync(input.run_dir);
    if (realpathSync(input.data_root) !== root || !inside(root, run)) fail('评测目录或 data_root 不属于目标 Runtime');
    input.data_root = root; input.run_dir = run;
    for (const [name, expected] of [['manifest.json', input.manifest_sha256], ['listening-map.private.json', input.listening_map_sha256], ['quality-plan-v2.json', input.rubric_sha256]]) {
      const path = join(run, name!); if (!inside(run, path) || sha(readFileSync(path)) !== expected) fail(`听审冻结文件摘要变化：${name}`);
    }
    const manifest = json(join(run, 'manifest.json')); validateManifest(manifest);
    const project = this.runtime.getProject(manifest.project_id), songs = new SongService(this.runtime), map = json(join(run, 'listening-map.private.json'));
    if (map.manifest_sha256 !== input.manifest_sha256 || !Array.isArray(map.items)) fail('试听映射不属于冻结评测清单');
    for (const track of manifest.tracks) {
      const version = songs.getVersion(track.song_id, track.version_id), asset = version.assets.find(a => a.material_id === track.material_id && a.sha256 === track.sha256 && ['audio', 'master', 'original_audio'].includes(a.role));
      if (version.project_id !== project.project_id || !asset) fail('评测轨道不是目标项目版本的确切音频素材');
      const descriptor = this.runtime.getMaterialV2(asset.material_id), bytes = this.runtime.readMaterialV2Bytes(asset.material_id).bytes;
      if (descriptor.sha256 !== asset.sha256 || bytes.length !== descriptor.size_bytes || sha(bytes) !== asset.sha256 || sha(readFileSync(track.path)) !== asset.sha256) fail('评测原音与 Runtime 素材实际字节不一致');
    }
    for (const item of map.items) {
      const track = manifest.tracks.find((t: { id: string }) => t.id === item.track_id);
      if (!track || item.original_sha256 !== track.sha256 || !inside(run, item.path) || sha(readFileSync(item.path)) !== item.sha256) fail('试听副本来源或实际字节变化');
    }
    const key = sha(`${run}\0${input.input.review_id}`), requestHash = sha(JSON.stringify(input));
    const event = store.db.prepare("SELECT detail_json FROM song_events WHERE event_id=? AND kind='music_model_requested'").get(`songev_model_${key}`);
    const prior = event ? JSON.parse(String(event.detail_json)) : null;
    if (prior && prior.request_sha256 !== requestHash) fail('听审编号已绑定其他冻结请求');
    const requestRef = prior ? SongMaterialIdentity.parse(prior.request_material) : null;
    if (requestRef && sha(this.runtime.readMaterialV2Bytes(requestRef.material_id).bytes) !== requestRef.sha256) fail('原听审请求素材字节变化');
    const directory = join(run, 'reviews', input.input.review_id);
    if (existsSync(join(run, 'reviews')) && !inside(run, join(run, 'reviews'))) fail('听审回执目录越过评测目录');
    if (existsSync(directory) && !inside(run, directory)) fail('听审编号目录越过评测目录');
    if (prior || existsSync(directory)) {
      if (!prior) fail('已有历史听审：沿原 reconcile 恢复，不能重新提交相同编号');
      if (active.get(store)?.has(key)) fail('原听审仍在目标 Runtime 进行；等待原回执');
      const reconciliation = existsSync(directory) ? reconcileSongReview(run, input.input.review_id) : { state: 'submission_unknown' };
      if (reconciliation.state !== 'observed') fail(`原听审 ${input.input.review_id} 为 ${reconciliation.state}；未重新提交`);
      const result = json(join(directory, 'result.json'));
      return MusicListeningReviewResult.parse({ request_material: requestRef!, result: { review_id: input.input.review_id, status: 'observed', observation: result.observation } });
    }
    assertRuntimeAcceptingNewWork(store, '音乐模型听审');
    const owned = this.options.assertOwned ?? (() => assertMusicModelHost(file));
    owned();
    if (project.status !== 'active') fail('听审项目不是活动状态');
    const authorize = () => this.options.authorize ? this.options.authorize(project.project_id)
      : assertSopReviewAgent(root, project.project_id, loadSopReviewAgent(root), 'native_av');
    authorize();
    const model = input.input.model;
    const reviewAgent = this.options.gemini ? null : loadSopReviewAgent(root);
    if (!this.options.gemini && !reviewAgent) throw new PlatformError('ADAPTER_UNAVAILABLE', '目标 Runtime 未授权评审模型', '请先在目标 Runtime 配置显式授权的 sop/review-agent.json，再重新发起听审。', 503);
    const reviewAdapterOptions = reviewAgent && model === 'gemini' ? buildReviewAdapterOptions(root, reviewAgent) : null;
    const { model: _model, omp_cli, omp_cli_sha256, omp_agent_dir, ...review } = input.input;
    let qwen = this.options.qwen;
    if (model === 'qwen' && qwen === undefined) {
      if (process.env.ACP_AV_DUAL_MODEL !== 'qwen-omni-gateway') throw new PlatformError('ADAPTER_UNAVAILABLE', '目标 Runtime 未启用 Qwen 听审', '使用目标 Runtime 已授权的双模型配置；不回退到 CLI 直连。', 503);
      qwen = localSecondaryAudioReviewer();
    }
    if (model === 'qwen' && !qwen) fail('目标 Runtime 没有可用 Qwen 听审');
    if (!this.options.gemini && model === 'gemini') {
      if (!reviewAdapterOptions) throw new PlatformError('ADAPTER_UNAVAILABLE', '目标 Runtime 未授权评审模型', '请先在目标 Runtime 配置显式授权的 sop/review-agent.json，再重新发起听审。', 503);
      if ((omp_cli && realpathSync(omp_cli) !== realpathSync(reviewAdapterOptions.cliPath)) || (omp_agent_dir && realpathSync(omp_agent_dir) !== realpathSync(reviewAdapterOptions.agentDir)) ||
        (omp_cli_sha256 && sha(readFileSync(reviewAdapterOptions.cliPath)) !== omp_cli_sha256)) fail('听审 OMP 路径或SHA与目标 Runtime 配置不一致');
    }
    planListeningReview(run, review, model);
    const beforeSubmit = () => { owned(); authorize(); if (this.runtime.getProject(project.project_id).status !== 'active') fail('听审项目已停用'); };
    beforeSubmit(); assertRuntimeAcceptingNewWork(store, '音乐模型听审');
    const track = manifest.tracks.find((t: { id: string }) => review.track_ids.includes(t.id)), song = songs.get(track.song_id);
    const request = store.transaction(() => {
      const material = this.runtime.registerMaterial({ project_id: project.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable',
        bytes_base64: Buffer.from(JSON.stringify(input)).toString('base64'), metadata_json: { music_model_request_key: key, request_sha256: requestHash, run_dir: run, review_id: review.review_id } });
      store.db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(`songev_model_${key}`, song.song_id, song.revision, 'music_model_requested', track.version_id,
        JSON.stringify({ request_sha256: requestHash, request_material: ref(material) }), new Date().toISOString());
      return material;
    });
    const release = beginMusicModelReview(store, key, project.project_id);
    try {
      const result = model === 'qwen' ? await listenSongEvaluationQwen(run, { ...review, reviewer: qwen!, beforeSubmit })
        : await (this.options.gemini ?? listenSongEvaluation)(run, { ...review, adapterOptions: reviewAdapterOptions ?? undefined, omp_cli: reviewAdapterOptions?.cliPath ?? '',
          omp_cli_sha256: this.options.gemini ? omp_cli_sha256 ?? '0'.repeat(64) : reviewAdapterOptions?.cliSha256 ?? '', omp_agent_dir: reviewAdapterOptions?.agentDir ?? '', beforeSubmit });
      const response = MusicListeningReviewResult.parse({ request_material: ref(request), result });
      store.transaction(() => {
        const resultMaterial = this.runtime.registerMaterial({ project_id: project.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable',
          bytes_base64: Buffer.from(JSON.stringify(response)).toString('base64'), metadata_json: { music_model_result_key: key, request_material_id: request.material_id } });
        store.db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(`songev_model_result_${key}`, song.song_id, song.revision, 'music_model_result', track.version_id,
          JSON.stringify({ request_material: ref(request), result_material: ref(resultMaterial) }), new Date().toISOString());
      });
      return response;
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('VALIDATION_FAILED', error instanceof Error ? error.message : String(error), '原请求与回执已保留；先对账相同 review_id，不能重新发起未知请求。', 422);
    } finally { release(); }
  }
}
