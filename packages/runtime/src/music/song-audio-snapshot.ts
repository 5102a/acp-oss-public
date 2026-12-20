import type { SongMaterialIdentity } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';

/** Legacy cover attachment must not invalidate audio evidence; every other field stays exact. */
export function songAudioSnapshotMatches(payload: { assets: (SongMaterialIdentity & { role: string })[] }, expected: string, verifyCover: (cover: SongMaterialIdentity) => void): boolean {
  if (snapshotHash(payload) === expected) return true;
  const covers = payload.assets.filter(asset => asset.role === 'cover');
  if (!covers.length || snapshotHash({ ...payload, assets: payload.assets.filter(asset => asset.role !== 'cover') }) !== expected) return false;
  covers.forEach(verifyCover);
  return true;
}
