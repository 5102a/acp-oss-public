import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { authorizationExpired, PlatformError, ResolveMusicLyricsRequest, ResolveMusicLyricsResponse } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { HumanIdentityProvider } from '../sop/service.ts';
import { LocalSopHumanIdentityProvider } from '../bootstrap/sop-human-identity.ts';
import { assertActiveRuntimeHostOwnership } from '../bootstrap/host-heartbeat.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { SongService } from './song-service.ts';
import { SongHumanAcceptanceService } from './song-human-acceptance-service.ts';
import { containedHumanPath, humanReviewPathKey } from './music-human-review-events.ts';
import { verifyMusicLyricsResolution } from './music-lyrics-resolution-events.ts';
import { LYRICS_ALIGN_RESULT_SCHEMA, runLyricsAlignResolve, type LyricsAlignResult } from './lyrics-alignment-run.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string, status = 409): never { throw new PlatformError('GRAPH_CONFLICT', message, '保留同一裁决、原尝试和文件SHA；通过目标Runtime核对真实人工身份，不创建替代事件。', status); }
function rejectLinks(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) fail('歌词裁决目录含链接，不能越过目标Runtime');
    if (entry.isDirectory()) rejectLinks(join(directory, entry.name));
  }
}

export class MusicLyricsResolutionService {
  constructor(private readonly runtime: RuntimeService, private readonly identityProvider?: HumanIdentityProvider) {}

  async resolve(raw: unknown, credential: string): Promise<ResolveMusicLyricsResponse> {
    const input = ResolveMusicLyricsRequest.parse(raw), store = this.runtime.getStore();
    const file = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (store.schemaMode !== 'versioned' || typeof file !== 'string' || !file || !store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='music_lyrics_resolution_events'").get()) fail('歌词裁决要求目标Runtime持久数据库及0050迁移');
    const root = realpathSync(dirname(file));
    if (humanReviewPathKey(input.data_root) !== humanReviewPathKey(root) || humanReviewPathKey(file) !== humanReviewPathKey(join(root, 'acp.sqlite'))) fail('歌词裁决data_root与目标主库不一致');
    const releases = containedHumanPath(root, input.releases_dir), release = containedHumanPath(releases, join(releases, input.slug));
    const resolution = containedHumanPath(root, input.resolution_path), manifestPath = containedHumanPath(release, join(release, 'metadata/release_manifest.json'));
    if (!statSync(release).isDirectory() || !statSync(resolution).isFile()) fail('裁决来源路径类型错误');
    let manifestBytes = readFileSync(manifestPath), manifest = JSON.parse(manifestBytes.toString('utf8'));
    const binding = manifest.acp_binding;
    const resolutionBytes = readFileSync(resolution), resolutionInput = JSON.parse(resolutionBytes.toString('utf8'));
    if (sha(resolutionBytes) !== input.resolution_sha256) fail('裁决原文SHA已变化');
    const evidenceSha = manifest.lyrics_alignment?.evidence?.sha256;
    if (!binding?.song_id || !binding?.version_id || !/^[a-f0-9]{64}$/.test(evidenceSha ?? '')) fail('裁决缺少确切歌曲版本和原尝试');
    const identityBinding = { song_id: binding.song_id, version_id: binding.version_id, human_acceptance_id: binding.human_acceptance_id, audio_sha256: binding.audio_sha256, attempt_evidence_sha256: evidenceSha };
    const requestHash = snapshotHash({ release_root: humanReviewPathKey(release), ...identityBinding, resolution_sha256: input.resolution_sha256 });
    const existing = () => store.db.prepare('SELECT * FROM music_lyrics_resolution_events WHERE release_root=? AND attempt_evidence_sha256=? AND resolution_sha256=?')
      .get(humanReviewPathKey(release), evidenceSha, input.resolution_sha256);
    const owned = () => { try { assertActiveRuntimeHostOwnership(file); } catch { fail('目标数据库没有有效Runtime宿主心跳'); } };
    const frozen = () => {
      owned(); containedHumanPath(root, release); containedHumanPath(root, resolution); rejectLinks(release);
      if (!readFileSync(manifestPath).equals(manifestBytes) || !readFileSync(resolution).equals(resolutionBytes)) fail('裁决期间来源文件变化');
      for (const clip of resolutionInput.clips_played ?? []) if (typeof clip?.file === 'string') containedHumanPath(root, resolve(dirname(resolution), clip.file));
    }; frozen();
    const songs = new SongService(this.runtime), song = songs.get(binding.song_id), version = songs.getVersion(binding.song_id, binding.version_id);
    const current = () => {
      const latest = songs.get(song.song_id), final = latest.finalization;
      if (this.runtime.getProject(song.project_id).status !== 'active' || latest.selected_version_id !== version.version_id || latest.finalized_version_id !== version.version_id || final?.kind !== 'human' ||
          final.human_acceptance_id !== binding.human_acceptance_id || final.candidate.sha256 !== binding.audio_sha256 || !version.assets.some(a => a.material_id === final.candidate.material_id && a.sha256 === binding.audio_sha256 && ['audio', 'master'].includes(a.role))) fail('裁决不是当前已定稿版本的确切母带');
      const accepted = new SongHumanAcceptanceService(this.runtime).latest(version.version_id, final.candidate);
      if (!accepted || accepted.acceptance_id !== binding.human_acceptance_id || accepted.decision !== 'approve') fail('原定稿候选的确认已变化');
      const material = this.runtime.getMaterialV2(final.candidate.material_id), audio = this.runtime.readMaterialV2Bytes(material.material_id).bytes;
      if ((material.project_id !== null && material.project_id !== song.project_id) || material.type_id !== 'audio' || material.sha256 !== binding.audio_sha256 || sha(audio) !== material.sha256 || audio.length !== material.size_bytes) fail('裁决母带CAS身份变化');
    }; current();
    const identity = await (this.identityProvider ?? new LocalSopHumanIdentityProvider(root)).authenticate(credential, song.project_id, requestHash);
    if (!identity || identity.kind !== 'human' || !identity.subject_id || !identity.auth_event_id || authorizationExpired(identity.expires_at, Date.now())) fail('缺少可信真实人工身份', 403);
    const afterAuthentication = readFileSync(manifestPath);
    if (!afterAuthentication.equals(manifestBytes)) {
      const concurrent = existing(), currentManifest = JSON.parse(afterAuthentication.toString('utf8'));
      if (!concurrent || currentManifest.lyrics_alignment?.resolution_evidence?.sha256 !== concurrent.receipt_sha256 || currentManifest.lyrics_alignment?.evidence?.sha256 !== evidenceSha || snapshotHash(currentManifest.acp_binding) !== snapshotHash(binding)) fail('鉴权期间裁决清单变化');
      manifestBytes = afterAuthentication; manifest = currentManifest;
    }
    frozen(); current();
    const prior = existing();
    let recorded: any = null, replayed = Boolean(prior), authorizedForCall = false;
    const read = (row: NonNullable<ReturnType<typeof existing>>) => {
      if (row.request_sha256 !== requestHash) fail('原裁决事件绑定其他来源');
      const value = verifyMusicLyricsResolution(release, this.runtime.readMaterialV2Bytes(String(row.receipt_material_id)).bytes, identityBinding, root);
      if (value.runtime_authority.identity.subject_id !== identity.subject_id) fail('原裁决属于另一人工身份');
      return value;
    };
    if (prior) recorded = read(prior);
    if (sha(manifestBytes) !== input.manifest_sha256 && (!recorded || recorded.runtime_authority.manifest_sha256 !== input.manifest_sha256 ||
        manifest.lyrics_alignment.resolution_evidence?.sha256 !== prior!.receipt_sha256)) fail('裁决清单SHA已变化');
    const storage = containedHumanPath(root, this.runtime.getMaterialStorageRoot());
    let result: LyricsAlignResult;
    try {
      result = await runLyricsAlignResolve({ slug: input.slug, attempt: input.attempt, resolve: resolution }, {
        releasesDir: releases,
        beforeResolutionWrite: () => { owned(); containedHumanPath(root, release); rejectLinks(release); },
        authorizeResolution: record => {
          frozen(); current();
          if (record.audio.sha256 !== binding.audio_sha256 || record.attempt_evidence.sha256 !== evidenceSha || record.user_resolution.copy.sha256 !== input.resolution_sha256) fail('实际裁决与冻结请求不一致');
          const stable = (value: any) => { const { created_at, runtime_authority, ...rest } = value; return snapshotHash(rest); };
          if (recorded) { if (stable(recorded) !== stable(record)) fail('同一裁决的实际音频窗口或决定已变化'); authorizedForCall = true; return recorded; }
          recorded = store.transaction(() => {
            frozen(); current(); if (authorizationExpired(identity.expires_at, Date.now())) fail('人工身份已过期', 403);
            const raced = existing(); if (raced) { replayed = true; const value = read(raced); if (stable(value) !== stable(record)) fail('并发裁决内容不一致'); return value; }
            const receipt = { ...record, runtime_authority: { schema: 'acp-lyrics-resolution-authority-v1', identity, request_sha256: requestHash, manifest_sha256: sha(manifestBytes) } };
            const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n'), material = this.runtime.registerMaterial({ project_id: song.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable', metadata_json: { music_lyrics_resolution_event: identity.auth_event_id }, bytes_base64: bytes.toString('base64') });
            store.db.prepare('INSERT INTO music_lyrics_resolution_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(identity.auth_event_id, song.project_id, song.song_id, version.version_id, humanReviewPathKey(root), humanReviewPathKey(release), binding.audio_sha256, binding.human_acceptance_id, evidenceSha, input.resolution_sha256, requestHash, material.material_id, material.sha256, storage, new Date().toISOString());
            return receipt;
          });
          authorizedForCall = true; return recorded;
        },
      });
    } catch (error) {
      if (!authorizedForCall) throw error;
      result = { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: input.slug, missing: ['resolution_copy_pending'], message: '人工事件已提交，兼容副本或清单尚未完成；仅用同一裁决对账。', external_submission: false };
    }
    return ResolveMusicLyricsResponse.parse({ state: authorizedForCall ? result.state === 'refused' ? 'recorded_copy_pending' : 'recorded' : 'refused',
      auth_event_id: recorded?.runtime_authority.identity.auth_event_id ?? null, replayed, result });
  }
}
