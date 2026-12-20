import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MUSIC_PLATFORM_STATE_LABELS, MusicPipelinePlatformStatus, PlatformError, RecordSongReleaseHistoryInput, SongReleaseHistoryRecord, type MusicPipelinePlatformStatus as Platform } from '@acp/contract';
import { platformStatuses, platformCodeOf, RELEASE_PLATFORM_NAMES } from './music-release-status.ts';

/** Historical delivery is a display checkpoint, never a human approval or permission to submit again. */
export interface SongReleaseHistory {
  schema: 'acp-song-release-history-v1';
  /** The ACP release folder it came from; null when it was recorded from the platform's readback of a release made outside ACP. */
  release_slug: string | null;
  version_id: string;
  status: 'published' | 'submitted';
  observed_at: string;
  platforms: Platform[];
  sources: Array<{ path: string; sha256: string }>;
  /** Who recorded it and why, for a delivery recorded from a platform readback (recordSongReleaseHistory). */
  recorded?: { note: string; user_words: string; recorded_at: string };
}
const delivered = new Set(['published', 'approved', 'under_review', 'submitted']);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const stamp = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export function songReleaseHistory(db: DatabaseSync, songId: string): SongReleaseHistory | null {
  const row = db.prepare("SELECT version_id,detail_json FROM song_events WHERE song_id=? AND kind='history_completed' ORDER BY rowid DESC LIMIT 1").get(songId);
  if (!row) return null;
  const latest = db.prepare('SELECT version_id FROM song_versions WHERE song_id=? ORDER BY version DESC LIMIT 1').get(songId);
  if (row.version_id !== latest?.version_id) return null;
  const value = JSON.parse(String(row.detail_json)) as SongReleaseHistory;
  if (value.schema !== 'acp-song-release-history-v1' || value.version_id !== row.version_id || !stamp(value.observed_at)
    || !['published', 'submitted'].includes(value.status) || !Array.isArray(value.sources) || !value.sources.length
    || !value.sources.every(source => typeof source.path === 'string' && /^[a-f0-9]{64}$/.test(source.sha256))) throw new Error('Invalid historical release checkpoint');
  value.platforms = MusicPipelinePlatformStatus.array().parse(value.platforms);
  if (!value.platforms.some(platform => delivered.has(platform.state))) throw new Error('Historical delivery lacks a delivered platform');
  if ((value.status === 'published') !== value.platforms.some(platform => platform.state === 'published')) throw new Error('Historical delivery status does not match its platforms');
  return value;
}

export function planSongReleaseHistory(db: DatabaseSync, releasesDir: string) {
  const items: Array<{ song_id: string; title: string; revision: number; event_id: string; history: SongReleaseHistory }> = [];
  const skipped: Array<{ slug: string; reason: string }> = [];
  const ledgerPath = join(releasesDir, 'distribution-ledger.json');
  const ledger = existsSync(ledgerPath) ? read(ledgerPath) : null;
  if (ledger && (ledger.schema !== 'music-distribution-ledger-v1' || !Array.isArray(ledger.works))) throw new Error('Invalid release ledger');
  for (const entry of readdirSync(releasesDir, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    const slug = entry.name;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(slug)) continue;
    const manifestPath = ['metadata/release_manifest.json', 'release_manifest.json'].map(path => join(releasesDir, slug, path)).find(existsSync);
    if (!manifestPath) continue;
    const manifest = read(manifestPath), binding = manifest.acp_binding;
    if (!binding?.song_id || !binding.version_id) { skipped.push({ slug, reason: '没有歌曲及版本绑定' }); continue; }
    const song = db.prepare("SELECT song_id,revision,json_extract(brief_json,'$.title') title FROM songs WHERE song_id=?").get(binding.song_id);
    const version = db.prepare('SELECT version_id,content_sha256 FROM song_versions WHERE song_id=? ORDER BY version DESC LIMIT 1').get(binding.song_id);
    if (!song || !version || version.version_id !== binding.version_id || binding.version_sha256 && binding.version_sha256 !== version.content_sha256) {
      skipped.push({ slug, reason: '历史发行包与当前版本不匹配' }); continue;
    }
    const sources = [{ path: relative(releasesDir, manifestPath).replaceAll('\\', '/'), sha256: hash(readFileSync(manifestPath)) }];
    const states = new Map(platformStatuses(join(releasesDir, slug), []).filter(p => p.state !== 'not_started').map(p => [p.platform, p]));
    const absorb = (platform: string, state: string, at: string | null, workId: string | null = null, url: string | null = null) => {
      const code = platformCodeOf(platform), current = states.get(code);
      if (!at || state === 'not_observed' || !(state in MUSIC_PLATFORM_STATE_LABELS) || current?.updated_at && current.updated_at > at) return;
      const parsed = MusicPipelinePlatformStatus.parse({ platform: code, name: RELEASE_PLATFORM_NAMES[code] ?? code, state,
        label: MUSIC_PLATFORM_STATE_LABELS[state as keyof typeof MUSIC_PLATFORM_STATE_LABELS], updated_at: at, needs_user: false, user_action: null,
        platform_work_id: workId, source_url: url, note: '历史发行记录迁移；未新增提交或授权' });
      states.set(code, parsed);
    };
    const work = ledger?.works.find((w: { song_id?: string; slug?: string }) => w.song_id === song.song_id && w.slug === slug);
    if (work) {
      sources.push({ path: 'distribution-ledger.json', sha256: hash(readFileSync(ledgerPath)) });
      for (const [platform, value] of Object.entries(work.platforms ?? {}) as Array<[string, any]>) {
        const observation = value.latest_observation;
        absorb(platform, value.status, stamp(observation?.observed_at), observation?.platform_work_id ?? null, observation?.source_url ?? null);
      }
    }
    const observationPath = join(releasesDir, slug, 'metadata/tencent-publication-observation.json');
    if (existsSync(observationPath)) {
      const observation = read(observationPath);
      if (observation.slug !== slug || observation.platform !== 'tencent') throw new Error(`Publication observation mismatch: ${slug}`);
      absorb('tencent', observation.state === 'submitted_pending_platform_review' ? 'under_review' : observation.state,
        stamp(observation.created_at), observation.platform_work_id ?? null, observation.source_url ?? null);
      sources.push({ path: `${slug}/metadata/tencent-publication-observation.json`, sha256: hash(readFileSync(observationPath)) });
    }
    for (const folder of ['platform-receipts', 'distribution-events']) {
      const directory = join(releasesDir, slug, 'metadata', folder);
      if (existsSync(directory)) for (const name of readdirSync(directory).filter(name => name.endsWith('.json')).sort()) {
        sources.push({ path: `${slug}/metadata/${folder}/${name}`, sha256: hash(readFileSync(join(directory, name))) });
      }
    }
    const platforms = [...states.values()].sort((a, b) => a.platform.localeCompare(b.platform));
    if (!platforms.some(p => delivered.has(p.state))) { skipped.push({ slug, reason: '尚无已交付或已发布记录' }); continue; }
    const history: SongReleaseHistory = { schema: 'acp-song-release-history-v1', release_slug: slug, version_id: binding.version_id,
      status: platforms.some(p => p.state === 'published') ? 'published' : 'submitted', observed_at: platforms.map(p => p.updated_at).filter((at): at is string => at !== null).sort().at(-1)!, platforms, sources };
    items.push({ song_id: String(song.song_id), title: String(song.title), revision: Number(song.revision), history,
      event_id: `songev_history_${hash(JSON.stringify([song.song_id, history]))}` });
  }
  return { items, skipped };
}

/**
 * A release made outside ACP, recorded from the platform's own readback (docs/product-spec.md 2.5): the platforms already have the song the user finalized.
 * Only the user's finalized version, which is also the newest version, can be recorded; every readback file must sit under the release folder with the given
 * sha256. It writes one history_completed event (the same checkpoint a migrated release has) and nothing else: no finalization, authorization or submission.
 * The event id covers the version, the platforms and the evidence, so the same record again is already_recorded.
 */
export function recordSongReleaseHistory(db: DatabaseSync, releasesDir: string | null, songId: string, raw: unknown, at = new Date().toISOString()): SongReleaseHistoryRecord {
  const input = RecordSongReleaseHistoryInput.parse(raw);
  const bad = (message: string, fix: string): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };
  if (!releasesDir) throw new PlatformError('ADAPTER_UNAVAILABLE', '这个 Runtime 没有配置发行目录', '用配置了 ACP_RELEASES_DIR 的 Runtime 登记；读回文件要在发行目录里。', 503);
  const song = db.prepare('SELECT song_id,revision,finalized_version_id FROM songs WHERE song_id=?').get(songId) as { song_id: string; revision: number; finalized_version_id: string | null } | undefined;
  if (!song) throw new PlatformError('TASK_NOT_FOUND', '歌曲不存在', '使用 acp songs get 能读到的 song_id。', 404);
  const latest = db.prepare('SELECT version_id FROM song_versions WHERE song_id=? ORDER BY version DESC LIMIT 1').get(songId) as { version_id: string } | undefined;
  if (latest?.version_id !== input.version_id) throw new PlatformError('GRAPH_CONFLICT', '这个版本不是这首歌的最新版本', '平台上的发行只能登记到最新版本；先用 acp songs versions 核对平台上那一版是哪个版本。', 409);
  if (song.finalized_version_id !== input.version_id) bad('这个版本还没有经用户确认定稿', '只有用户在歌曲页面确认定稿的版本才能登记平台上的发行；请用户先试听并确认定稿。');
  const root = realpathSync(resolve(releasesDir));
  const sources = input.sources.map(source => {
    const path = source.path.replaceAll('\\', '/');
    if (isAbsolute(path) || path.split('/').includes('..')) bad(`读回文件路径要相对发行目录：${source.path}`, '写成发行目录下的相对路径，例如 <slug>/proof/<file>.json。');
    const file = resolve(root, path);
    if (!existsSync(file) || !statSync(file).isFile()) bad(`发行目录里没有这个读回文件：${path}`, '核对路径；读回文件要先保存在发行目录里。');
    const within = relative(root, realpathSync(file));
    if (isAbsolute(within) || within.startsWith('..')) bad(`读回文件不在发行目录里：${path}`, '读回文件要保存在发行目录里，不能链接到别处。');
    if (hash(readFileSync(file)) !== source.sha256) bad(`读回文件的 SHA 不符：${path}`, '按文件当前内容重新计算 sha256；文件被改过就先查清原因。');
    return { path, sha256: source.sha256 };
  });
  const seen = new Set<string>();
  const platforms = input.platforms.map(item => {
    const code = platformCodeOf(item.platform), observed = new Date(item.observed_at).toISOString();
    if (seen.has(code)) bad(`平台重复：${RELEASE_PLATFORM_NAMES[code] ?? code}`, '每个平台只写一条，用最新的读回。');
    seen.add(code);
    if (Date.parse(observed) > Date.parse(at) + 5 * 60_000) bad('读回时间晚于现在', 'observed_at 写平台读回的实际时间。');
    return MusicPipelinePlatformStatus.parse({ platform: code, name: RELEASE_PLATFORM_NAMES[code] ?? code, state: item.state, label: MUSIC_PLATFORM_STATE_LABELS[item.state],
      updated_at: observed, needs_user: false, user_action: null, platform_work_id: item.platform_work_id, source_url: item.source_url,
      note: `平台读回登记：${input.note}；未新增提交或授权`.slice(0, 400) });
  }).sort((a, b) => a.platform.localeCompare(b.platform));
  const eventId = `songev_history_${hash(JSON.stringify([songId, input.version_id, platforms, sources]))}`;
  const existing = db.prepare("SELECT detail_json FROM song_events WHERE event_id=? AND song_id=? AND kind='history_completed'").get(eventId, songId) as { detail_json: string } | undefined;
  const history: SongReleaseHistory = existing ? JSON.parse(existing.detail_json) : { schema: 'acp-song-release-history-v1', release_slug: null, version_id: input.version_id,
    status: platforms.some(p => p.state === 'published') ? 'published' : 'submitted', observed_at: platforms.map(p => p.updated_at!).sort().at(-1)!, platforms, sources,
    recorded: { note: input.note, user_words: input.user_words, recorded_at: at } };
  if (!existing) db.prepare("INSERT INTO song_events(event_id,song_id,revision,kind,version_id,detail_json,created_at) VALUES(?,?,?,'history_completed',?,?,?)")
    .run(eventId, songId, song.revision, input.version_id, JSON.stringify(history), at);
  return SongReleaseHistoryRecord.parse({ state: existing ? 'already_recorded' : 'recorded', song_id: songId, version_id: history.version_id, event_id: eventId,
    status: history.status, observed_at: history.observed_at, platforms: history.platforms, sources: history.sources });
}

export function applySongReleaseHistory(db: DatabaseSync, releasesDir: string, plan: ReturnType<typeof planSongReleaseHistory>, at = new Date().toISOString()): number {
  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of plan.items) {
      for (const source of item.history.sources) {
        const path = resolve(releasesDir, source.path), within = relative(resolve(releasesDir), path);
        if (isAbsolute(within) || within.startsWith('..') || hash(readFileSync(path)) !== source.sha256) throw new Error('Release evidence changed after the migration plan');
      }
      const song = db.prepare('SELECT revision FROM songs WHERE song_id=?').get(item.song_id);
      const version = db.prepare('SELECT version_id FROM song_versions WHERE song_id=? ORDER BY version DESC LIMIT 1').get(item.song_id);
      if (song?.revision !== item.revision || version?.version_id !== item.history.version_id) throw new Error('Song changed after the migration plan');
      changed += Number(db.prepare("INSERT OR IGNORE INTO song_events(event_id,song_id,revision,kind,version_id,detail_json,created_at) VALUES(?,?,?,'history_completed',?,?,?)")
        .run(item.event_id, item.song_id, item.revision, item.history.version_id, JSON.stringify(item.history), at).changes);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return changed;
}
