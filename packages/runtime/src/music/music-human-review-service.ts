import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { authorizationExpired, MusicHumanReviewReceipt, MusicHumanReviewResult, PlatformError, RecordMusicHumanReviewInput } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { HumanIdentityProvider } from '../sop/service.ts';
import { LocalSopHumanIdentityProvider } from '../bootstrap/sop-human-identity.ts';
import { assertActiveRuntimeHostOwnership } from '../bootstrap/host-heartbeat.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { SongService } from './song-service.ts';
import { reportSongEvaluation, validateManifest } from './song-evaluation.ts';
import { buildHumanMusicSampleReceipt, buildMusicQualityReport } from './song-quality-rubric.ts';
import { containedHumanPath, humanReviewPathKey, verifyMusicHumanReview } from './music-human-review-events.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string, status = 409): never { throw new PlatformError('GRAPH_CONFLICT', message, '保留原review_id与副本；由原目标Runtime核对真实人工身份、音频和冻结报告，不补造人工事件。', status); }
function rejectLinks(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) fail('人工听审目录含链接，不能由Runtime向其他目录写入报告');
    if (entry.isDirectory()) rejectLinks(join(directory, entry.name));
  }
}

export class MusicHumanReviewService {
  constructor(private readonly runtime: RuntimeService, private readonly identityProvider?: HumanIdentityProvider) {}

  async record(raw: unknown, credential: string): Promise<MusicHumanReviewResult> {
    const input = RecordMusicHumanReviewInput.parse(raw), store = this.runtime.getStore();
    const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (store.schemaMode !== 'versioned' || typeof file !== 'string' || !file) fail('人工观察要求目标Runtime的持久版本化数据库');
    if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_human_review_events'").get()) fail('人工观察事件迁移0049尚未应用');
    const root = realpathSync(dirname(file)), run = containedHumanPath(root, input.run_dir), runKey = humanReviewPathKey(run);
    if (!statSync(run).isDirectory()) fail('人工观察run_dir不是目录');
    if (humanReviewPathKey(input.data_root) !== humanReviewPathKey(root) || humanReviewPathKey(file) !== humanReviewPathKey(join(root, 'acp.sqlite'))) fail('人工观察data_root与目标主库不一致');
    const owned = () => { try { assertActiveRuntimeHostOwnership(file); } catch { fail('目标数据库没有有效Runtime宿主心跳'); } }; owned();
    input.data_root = root; input.run_dir = run;
    const frozen = () => {
      if (humanReviewPathKey(containedHumanPath(root, run)) !== runKey) fail('人工观察目录的物理归属变化');
      rejectLinks(run);
      for (const [name, expected] of [['manifest.json', input.manifest_sha256], ['quality-plan-v2.json', input.rubric_sha256]]) {
        const path = containedHumanPath(run, join(run, name!)); if (sha(readFileSync(path)) !== expected) fail(`人工观察冻结来源SHA变化：${name}`);
      }
    }; frozen();
    const manifest = JSON.parse(readFileSync(join(run, 'manifest.json'), 'utf8')); validateManifest(manifest);
    const track = manifest.tracks.find((t: { id: string }) => t.id === input.input.track_id); if (!track) fail('人工观察轨道不存在');
    const songs = new SongService(this.runtime), version = songs.getVersion(track.song_id, track.version_id);
    if (version.project_id !== manifest.project_id || this.runtime.getProject(version.project_id).status !== 'active' ||
      !version.assets.some(a => ['audio', 'master', 'original_audio'].includes(a.role) && a.material_id === track.material_id && a.sha256 === track.sha256)) fail('人工观察不是目标项目当前确切版本音频');
    const audio = this.runtime.readMaterialV2Bytes(track.material_id), descriptor = this.runtime.getMaterialV2(track.material_id);
    if (descriptor.sha256 !== track.sha256 || (descriptor.project_id !== null && descriptor.project_id !== version.project_id) || descriptor.type_id !== 'audio' ||
      sha(audio.bytes) !== track.sha256 || audio.bytes.length !== descriptor.size_bytes || sha(readFileSync(track.path)) !== track.sha256) fail('人工观察音频身份或实际字节变化');
    const storage = containedHumanPath(root, this.runtime.getMaterialStorageRoot()), binding = { project_id: version.project_id, song_id: track.song_id, version_id: track.version_id,
      track_id: track.id, audio_sha256: track.sha256, closure_sha256: input.input.closure_sha256 };
    const identity = await (this.identityProvider ?? new LocalSopHumanIdentityProvider(root)).authenticate(credential, version.project_id, input.input.closure_sha256);
    if (!identity || identity.kind !== 'human' || !identity.subject_id || !identity.auth_event_id || authorizationExpired(identity.expires_at, Date.now())) fail('缺少可信真实人工身份', 403);
    owned(); frozen();
    if (sha(this.runtime.readMaterialV2Bytes(track.material_id).bytes) !== track.sha256 || sha(readFileSync(track.path)) !== track.sha256) fail('鉴权期间人工观察源音频变化');
    const requestHash = snapshotHash(input);
    const existing = () => store.db.prepare('SELECT * FROM music_human_review_events WHERE run_root=? AND review_id=?').get(runKey, input.input.review_id);
    const read = (row: NonNullable<ReturnType<typeof existing>>) => {
      if (row.request_sha256 !== requestHash) fail('同一人工review_id已绑定其他请求');
      const receipt = verifyMusicHumanReview(run, JSON.parse(this.runtime.readMaterialV2Bytes(String(row.receipt_material_id)).bytes.toString('utf8')), binding, root);
      if (receipt.identity.subject_id !== identity.subject_id) fail('人工review_id属于另一身份');
      return { receipt, receipt_material: { material_id: String(row.receipt_material_id), sha256: String(row.receipt_sha256) } };
    };
    const prior = existing();
    let recorded: ReturnType<typeof read>, replayed = Boolean(prior);
    if (prior) recorded = read(prior);
    else {
      const report = buildMusicQualityReport(run, reportSongEvaluation(run), { dataRoot: root });
      if (report.closure_sha256 !== input.input.closure_sha256) fail('人工观察closure已过期');
      const receipt = buildHumanMusicSampleReceipt(run, report, input.input, Object.freeze({ ...identity }));
      recorded = store.transaction(() => {
        owned(); if (authorizationExpired(identity.expires_at, Date.now()) || this.runtime.getProject(version.project_id).status !== 'active') fail('人工身份已过期或项目已停用', 403);
        const raced = existing(); if (raced) { replayed = true; return read(raced); }
        const bytes = Buffer.from(JSON.stringify(receipt, null, 2)), material = this.runtime.registerMaterial({ project_id: version.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable',
          metadata_json: { music_human_review_event: receipt.identity.auth_event_id }, bytes_base64: bytes.toString('base64') });
        store.db.prepare('INSERT INTO music_human_review_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(receipt.identity.auth_event_id, version.project_id, track.song_id, track.version_id,
          humanReviewPathKey(root), runKey, receipt.review_id, track.id, track.sha256, receipt.closure_sha256, requestHash, material.material_id, material.sha256, storage, new Date().toISOString());
        return { receipt, receipt_material: { material_id: material.material_id, sha256: material.sha256 } };
      });
    }
    let copyError: string | null = null;
    for (const directory of [join(root, 'music-quality', 'human-events'), join(run, 'human-reviews')]) {
      try {
        // Check each existing ancestor before mkdir so a symlink cannot redirect a compatible copy outside its Runtime.
        let ancestor = directory; while (!existsSync(ancestor)) ancestor = dirname(ancestor); containedHumanPath(root, ancestor);
        mkdirSync(directory, { recursive: true }); containedHumanPath(root, directory);
        const id = directory === join(run, 'human-reviews') ? recorded.receipt.review_id : recorded.receipt.identity.auth_event_id, path = join(directory, `${id}.json`);
        if (existsSync(path)) {
          containedHumanPath(directory, path);
          if (snapshotHash(MusicHumanReviewReceipt.parse(JSON.parse(readFileSync(path, 'utf8')))) !== snapshotHash(recorded.receipt)) fail('既有人工副本不同，不覆盖');
        } else {
          // Publish complete bytes without replacing another writer's file.
          const temporary = join(directory, `.${id}.${randomUUID()}.tmp`);
          try { writeFileSync(temporary, JSON.stringify(recorded.receipt, null, 2), { flag: 'wx' }); linkSync(temporary, path); }
          finally { if (existsSync(temporary)) unlinkSync(temporary); }
        }
      } catch { copyError = '真实人工事件已提交；兼容副本缺失、损坏或越界，使用原review_id对账，不生成新事件。'; }
    }
    return MusicHumanReviewResult.parse({ ...recorded, state: copyError ? 'recorded_copy_pending' : 'recorded', copy_error: copyError, replayed });
  }
}
