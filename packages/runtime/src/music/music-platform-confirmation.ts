import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ConfirmMusicPlatformInput, PlatformError, type MusicPipelineSongDetail } from '@acp/contract';
import { platformStatuses } from './music-release-status.ts';

/** Append the user's observation to the publisher's existing ledger, so its duplicate guards read the same result as the page. */
export function confirmMusicPlatform(releasesDir: string | null, detail: Pick<MusicPipelineSongDetail, 'song_id' | 'finalization' | 'release' | 'platforms'>, raw: unknown, at: string): void {
  const input = ConfirmMusicPlatformInput.parse(raw);
  const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '刷新歌曲页面，核对版本、发行包和平台状态后再确认。', 409); };
  if (!releasesDir) throw new PlatformError('ADAPTER_UNAVAILABLE', '未配置发行目录', '为 Runtime 配置 ACP_RELEASES_DIR 后再确认。', 503);
  const pkg = detail.release;
  if (detail.finalization?.version_id !== input.version_id || pkg?.version_id !== input.version_id
    || pkg.release_slug !== input.release_slug || pkg.manifest_sha256 !== input.manifest_sha256) conflict('定稿版本或发行包已变化');
  const platform = detail.platforms.find(item => item.platform === input.platform);
  if (!platform) conflict('这个发行包没有该目标平台');
  const root = realpathSync(resolve(releasesDir)), directory = join(root, input.release_slug);
  const contained = (path: string) => {
    const rel = relative(directory, realpathSync(path));
    if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) conflict('发行目录包含指向外部的链接');
  };
  contained(directory);
  const manifest = ['metadata/release_manifest.json', 'manifest.json'].map(path => join(directory, path)).find(existsSync);
  if (!manifest) conflict('找不到发行包清单');
  contained(manifest!);
  const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const manifestBytes = readFileSync(manifest!);
  if (digest(manifestBytes) !== input.manifest_sha256) conflict('发行包清单已变化');
  const binding = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, '')).acp_binding;
  if (binding?.song_id !== detail.song_id || binding?.version_id !== input.version_id) conflict('发行包清单没有绑定当前歌曲和版本');
  const recordId = `human-${digest(JSON.stringify([detail.song_id, input]))}`;
  // Check each existing ancestor before creating children; a linked metadata folder must never send writes outside this release.
  for (const path of [join(directory, 'metadata'), join(directory, 'metadata', 'human-confirmations'), join(directory, 'metadata', 'distribution-events')]) {
    if (existsSync(path)) contained(path);
    else mkdirSync(path);
  }
  const recordPath = join(directory, 'metadata', 'distribution-events', `${recordId}.json`);
  const proofPath = join(directory, 'metadata', 'human-confirmations', `${recordId}.json`);
  if (existsSync(recordPath)) {
    contained(recordPath);
    if (!existsSync(proofPath)) conflict('人工确认凭据缺失，不能视为成功');
    contained(proofPath);
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (record.record_id !== recordId || record.evidence?.sha256 !== digest(readFileSync(proofPath))) conflict('人工确认记录或凭据已损坏');
    return;
  }
  if (platform!.updated_at !== input.expected_updated_at) conflict('平台状态已更新，未覆盖新记录');
  const current = platformStatuses(directory, [input.platform], Date.parse(at)).find(item => item.platform === input.platform);
  if (current?.updated_at && Date.parse(current.updated_at) > Date.parse(input.expected_updated_at ?? '1970-01-01T00:00:00Z')) conflict('平台状态已更新，未覆盖新记录');
  const confirmedAt = new Date(Math.max(Date.parse(at), Date.parse(platform!.updated_at ?? '1970-01-01T00:00:00Z') + 1)).toISOString();
  const proof = { schema: 'acp-human-platform-confirmation-v1', song_id: detail.song_id, ...input, confirmed_by: 'user-web-song-pipeline', confirmed_at: confirmedAt };
  const proofBytes = JSON.stringify(proof, null, 2) + '\n';
  const write = (path: string, bytes: string) => {
    const temporary = `${path}.${process.pid}.tmp`;
    try { writeFileSync(temporary, bytes, { flag: 'wx' }); renameSync(temporary, path); }
    finally { rmSync(temporary, { force: true }); }
  };
  // A failed ledger write can leave the immutable proof behind; reuse it on retry.
  if (existsSync(proofPath)) contained(proofPath);
  else write(proofPath, proofBytes);
  const recorded = JSON.parse(readFileSync(proofPath, 'utf8'));
  if (recorded.song_id !== detail.song_id || recorded.confirmed_by !== 'user-web-song-pipeline' || !Number.isFinite(Date.parse(recorded.confirmed_at))
    || Object.entries(input).some(([key, value]) => recorded[key] !== value)) conflict('已有人工确认凭据与本次请求不符');
  write(recordPath, JSON.stringify({ schema: 'music-publication-observation-v1', slug: input.release_slug, record_id: recordId,
    platform: input.platform, status: input.state, platform_work_id: input.platform_work_id, source_url: input.source_url,
    observed_at: recorded.confirmed_at, recorded_at: recorded.confirmed_at,
    evidence: { path: `metadata/human-confirmations/${recordId}.json`, sha256: digest(readFileSync(proofPath)) },
    confirmation_kind: 'human', note: `用户手动确认：${input.note}`, version_id: input.version_id,
  }, null, 2) + '\n');
}
