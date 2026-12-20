import { machineConfig } from '../config/machine.ts';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MusicHumanReviewReceipt, PlatformError } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';

export const musicHumanDataRoot = () => machineConfig().dataDir;
export const humanReviewPathKey = (path: string) => { try { const actual = realpathSync(path); return process.platform === 'win32' ? actual.toLowerCase() : actual; } catch { return fail(); } };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(): never { throw new PlatformError('GRAPH_CONFLICT', '人工听审缺少可信 Runtime 事件或绑定已变化', '保留旧副本；由原目标 Runtime 对账真实鉴权事件，不能用两份匹配文件建立人工权威。', 409); }
export function containedHumanPath(root: string, path: string): string {
  let actual: string; try { actual = realpathSync(path); } catch { return fail(); }
  const rest = relative(root, actual);
  if (rest === '..' || rest.startsWith('..' + sep) || isAbsolute(rest)) fail();
  return actual;
}
export type HumanReviewBinding = { project_id: string; song_id: string; version_id: string; track_id: string; audio_sha256: string; closure_sha256: string };

/** Synchronous CLI readers consult the actual append-only database and CAS, never the compatible JSON copy as authority. */
export function verifyMusicHumanReview(runRoot: string, raw: unknown, binding: HumanReviewBinding, dataRoot = musicHumanDataRoot()): MusicHumanReviewReceipt {
  let db: DatabaseSync | undefined;
  try {
    const root = realpathSync(dataRoot), run = containedHumanPath(root, runRoot), file = containedHumanPath(root, join(root, 'acp.sqlite'));
    if (humanReviewPathKey(dirname(file)) !== humanReviewPathKey(root)) fail();
    const receipt = MusicHumanReviewReceipt.parse(raw);
    db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare('SELECT * FROM music_human_review_events WHERE auth_event_id=?').get(receipt.identity.auth_event_id);
    if (!row || row.data_root !== humanReviewPathKey(root) || row.run_root !== humanReviewPathKey(run) || row.review_id !== receipt.review_id || row.track_id !== receipt.track_id || receipt.closure_sha256 !== binding.closure_sha256) fail();
    for (const [key, value] of Object.entries(binding)) if (row[key] !== value) fail();
    const material = db.prepare('SELECT * FROM materials_v2 WHERE material_id=?').get(row.receipt_material_id!);
    if (!material || material.project_id !== binding.project_id || material.sha256 !== row.receipt_sha256 || material.type_id !== 'structured-data') fail();
    const storage = containedHumanPath(root, String(row.material_storage_root)), path = containedHumanPath(storage, join(storage, String(material.storage_object_id)));
    const bytes = readFileSync(path);
    if (bytes.length !== material.size_bytes || sha(bytes) !== row.receipt_sha256 || snapshotHash(MusicHumanReviewReceipt.parse(JSON.parse(bytes.toString('utf8')))) !== snapshotHash(receipt)) fail();
    const version = db.prepare('SELECT song_id,project_id FROM song_versions WHERE version_id=?').get(binding.version_id);
    if (!version || version.song_id !== binding.song_id || version.project_id !== binding.project_id) fail();
    return receipt;
  } catch { return fail(); } finally { db?.close(); }
}
