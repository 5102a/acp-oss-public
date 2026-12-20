import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@acp/contract';
import { containedHumanPath, humanReviewPathKey, musicHumanDataRoot } from './music-human-review-events.ts';

export type LyricsResolutionBinding = { song_id: string; version_id: string; human_acceptance_id: string; audio_sha256: string; attempt_evidence_sha256: string };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(): never { throw new PlatformError('GRAPH_CONFLICT', '歌词裁决缺少可信 Runtime 人工事件或实际来源已变化', '保留原裁决文件；通过原 Runtime 核对鉴权事件和 CAS，不以两份相同文件建立人工权威。', 409); }

/** Compatible files are evidence copies; only the authenticating database and CAS establish authority. */
export function verifyMusicLyricsResolution(releaseRoot: string, bytes: Buffer, binding: LyricsResolutionBinding, dataRoot = musicHumanDataRoot()): any {
  let db: DatabaseSync | undefined;
  try {
    const root = realpathSync(dataRoot), release = containedHumanPath(root, releaseRoot), file = containedHumanPath(root, join(root, 'acp.sqlite'));
    if (humanReviewPathKey(dirname(file)) !== humanReviewPathKey(root)) fail();
    const record = JSON.parse(bytes.toString('utf8')), authority = record.runtime_authority;
    if (record.schema !== 'acp-lyrics-alignment-resolution-v1' || authority?.schema !== 'acp-lyrics-resolution-authority-v1' || authority.identity?.kind !== 'human' || !authority.identity?.subject_id) fail();
    db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare('SELECT * FROM music_lyrics_resolution_events WHERE auth_event_id=?').get(authority.identity.auth_event_id);
    if (!row || row.data_root !== humanReviewPathKey(root) || row.release_root !== humanReviewPathKey(release) || row.request_sha256 !== authority.request_sha256 ||
        row.resolution_sha256 !== record.user_resolution?.copy?.sha256 || sha(bytes) !== row.receipt_sha256) fail();
    for (const [key, value] of Object.entries(binding)) if (row[key] !== value) fail();
    const material = db.prepare('SELECT * FROM materials_v2 WHERE material_id=?').get(row.receipt_material_id!);
    if (!material || material.project_id !== row.project_id || material.sha256 !== row.receipt_sha256 || material.type_id !== 'structured-data') fail();
    const storage = containedHumanPath(root, String(row.material_storage_root)), path = containedHumanPath(storage, join(storage, String(material.storage_object_id)));
    const canonical = readFileSync(path);
    if (canonical.length !== material.size_bytes || !canonical.equals(bytes)) fail();
    const version = db.prepare('SELECT song_id,project_id FROM song_versions WHERE version_id=?').get(binding.version_id);
    if (!version || version.song_id !== binding.song_id || version.project_id !== row.project_id) fail();
    return record;
  } catch { return fail(); } finally { db?.close(); }
}
