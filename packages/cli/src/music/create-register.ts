/** Registering a creative freeze with the Runtime (docs/product-spec.md 1.2): `acp music-create freeze` creates the song when this run has none (project_id and song_id
 * are kept in <run_root>/creative/song.json) and POSTs the freeze: the brief and lyrics exactly as frozen, the consensus basis, the unresolved objections and the
 * sha256 of the freeze receipt (<creative>/freeze-receipt.json, written without timestamps so the same freeze has the same bytes). Both calls are idempotent by key,
 * so a rerun after a lost answer or a Runtime restart returns the original song and freeze; a changed dossier or lyrics is a new receipt, so a new key and the next revision. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformError } from '@acp/contract';
import { SongBrief, verifyCreativeEvidence, type MusicSongCreated, type SongCreativeFreeze } from '@acp/contract/music';
import type { HttpCreativePlatformApi } from '@acp/sdk';

import { creativeBriefSha256 } from './creative-consensus.ts';
import { collectFreezeEvidence } from './create-evidence.ts';
import { type Target, designOf, isIdea, storedIdeaDesign } from './create-core.ts';
import { jsonText, localIsoSeconds, pathKey, readJson, rel, sha256, sha256File, tryReadJson, writeFileAtomic, writeJsonAtomic } from './create-util.ts';

/** What registration needs from the SDK client (the real client is passed by `acp`; tests pass a fake). */
export type FreezeApi = Pick<HttpCreativePlatformApi, 'registerMaterial'> & { music: Pick<HttpCreativePlatformApi['music'], 'createSong' | 'freezeCreative' | 'songProduction'> };

export const SONG_FILE = 'song.json', FREEZE_RECEIPT_FILE = 'freeze-receipt.json', REGISTRATION_FILE = 'freeze-registration.json';
export interface SongRecord { schema: 'music-create-song-v1'; project_id: string; song_id: string; title: string; created: boolean; registered_at: string }
export interface Registration {
  schema: 'music-create-freeze-registration-v1'; project_id: string; song_id: string; revision: number; freeze_id: string; freeze_sha256: string; receipt_sha256: string;
  dossier_sha256: string; lyrics_sha256: string; registered_at: string;
}
/** The song of this run (revisions share the first version's). */
export const songOf = (target: Target): SongRecord | null => { const song = tryReadJson(join(target.rootCreative, SONG_FILE)); return song?.song_id && song?.project_id ? song : null; };
export const registrationOf = (target: Target): Registration | null => { const r = tryReadJson(join(target.creative, REGISTRATION_FILE)); return r?.freeze_sha256 && r?.song_id ? r : null; };
/** The registration when it describes the frozen dossier and lyrics that are in the directory now; null otherwise (nothing registered, or the files changed since). */
export function currentRegistration(target: Target): Registration | null {
  const registration = registrationOf(target), frozen = join(target.creative, 'creative-dossier.json'), lyrics = join(target.creative, 'lyrics.txt');
  if (!registration || !existsSync(frozen) || !existsSync(lyrics)) return null;
  return registration.dossier_sha256 === sha256File(frozen) && registration.lyrics_sha256 === sha256File(lyrics) ? registration : null;
}
export const autoArgs = (registration: Pick<Registration, 'project_id' | 'song_id'>): string => `music-workspace auto ${registration.project_id} --song ${registration.song_id}`;
export const autoCommand = (registration: Pick<Registration, 'project_id' | 'song_id'>): string => `acp ${autoArgs(registration)}`;

/** The song brief of a frozen dossier: what the Runtime stores with the song and every render must carry. */
export function briefOfDossier(target: Target, frozen: any): SongBrief {
  const base = designOf(target), idea = isIdea(base) ? storedIdeaDesign(target) : null;
  const quarter = (frozen.sections ?? []).map((section: any) => section?.quarter_bpm).find((value: unknown) => Number.isInteger(value));
  const bpm = frozen.source_records?.idea?.bpm ?? idea?.bpm ?? (Number.isInteger(base.bpm) ? base.bpm : quarter ?? null);
  const theme = [frozen.intent, frozen.central_conceit].filter((part: unknown) => typeof part === 'string' && part.trim()).join(' ').slice(0, 4000);
  return SongBrief.parse({
    title: frozen.title, theme: theme || String(frozen.title), language: idea?.idea.language ?? 'zh',
    kind: frozen.kind ?? 'sung', style: frozen.generation_input.style, structure: (frozen.sections ?? []).map((section: any) => String(section?.id ?? '')).filter(Boolean).slice(0, 64),
    bpm, key: null, target_duration_seconds: null, duration_intent: 'full_song', acceptance_notes: [],
  });
}
const objectionText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 2000);

export interface FreezeRegistered {
  state: 'registered'; project_id: string; song_id: string; song_created: boolean; revision: number; freeze_id: string; freeze_sha256: string; receipt: string; receipt_sha256: string;
  consensus_basis: 'agreed' | 'best_of'; unresolved_objections: number;
}
/** Creates the song when the run has none, then registers the freeze of the dossier in this directory. Every Runtime failure is thrown as it is (nothing local is undone). */
export async function registerFreeze(target: Target, repo: string, api: FreezeApi, now: Date): Promise<FreezeRegistered> {
  const frozenPath = join(target.creative, 'creative-dossier.json'), consensusPath = join(target.consensus, 'creative_consensus.json');
  const frozen = readJson(frozenPath), consensus = frozen.production_intent?.creative_consensus ?? tryReadJson(consensusPath);
  if (!consensus) throw new PlatformError('VALIDATION_FAILED', '冻结档案里没有共识回执', '先 acp music-create consensus，再 freeze', 422);
  const basis: 'agreed' | 'best_of' = consensus.consensus_basis === 'best_of' ? 'best_of' : 'agreed';
  const objections: string[] = Array.isArray(consensus.unresolved_objections) ? consensus.unresolved_objections.map(objectionText) : [];
  const lyrics: string = frozen.generation_input.lyrics, brief = briefOfDossier(target, frozen);

  // The receipt of this freeze: no timestamps, so the same dossier, lyrics and consensus always give the same bytes (and the same idempotency key).
  const receiptPath = join(target.creative, FREEZE_RECEIPT_FILE);
  const receipt = { schema: 'music-create-freeze-receipt-v1', title: frozen.title, revision: target.revision, dossier: { path: rel(frozenPath, repo), sha256: sha256File(frozenPath) },
    lyrics_sha256: sha256(lyrics), style_sha256: sha256(frozen.generation_input.style), brief_sha256: creativeBriefSha256(String(frozen.title), frozen.production_intent?.platform_intent),
    consensus: { path: rel(consensusPath, repo), sha256: existsSync(consensusPath) ? sha256File(consensusPath) : null, basis }, unresolved_objections: objections, song_brief: brief };
  if (!existsSync(receiptPath) || sha256File(receiptPath) !== sha256(jsonText(receipt))) writeJsonAtomic(receiptPath, receipt);
  const receiptSha = sha256File(receiptPath), directory = sha256(pathKey(target.creative)).slice(0, 24);
  const evidence = collectFreezeEvidence(target, repo), bytes = Buffer.from(JSON.stringify(evidence));
  verifyCreativeEvidence(evidence, sha256);
  const creativeProject = designOf(target).runtime_project_id;
  let song = songOf(target);
  if (!song) {
    const created: MusicSongCreated = await api.music.createSong({ idempotency_key: `music-create-song:${sha256(pathKey(target.rootCreative)).slice(0, 24)}`, brief, project_name: String(frozen.title),
      ...(typeof creativeProject === 'string' ? { project_id: creativeProject } : {}) });
    song = { schema: 'music-create-song-v1', project_id: created.project_id, song_id: created.song_id, title: String(frozen.title), created: created.created, registered_at: localIsoSeconds(now) };
    writeJsonAtomic(join(target.rootCreative, SONG_FILE), song);
  }
  if (typeof creativeProject === 'string' && creativeProject !== song.project_id) throw new PlatformError('GRAPH_CONFLICT', '歌曲不属于原创作项目', '保留原创作项目和歌曲，不能复制旧回执到其他项目。', 409);
  const material = await api.registerMaterial({ project_id: song.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project',
    bytes_base64: bytes.toString('base64'), metadata_json: { source: 'song_creative_freeze_evidence', song_id: song.song_id, receipt_sha256: receiptSha } });
  const freeze: SongCreativeFreeze = await api.music.freezeCreative(song.song_id, { idempotency_key: `creative-freeze:${directory}:${target.revision ?? 0}:${receiptSha.slice(0, 16)}`,
    brief, lyrics, consensus_basis: basis, unresolved_objections: objections, creative_receipt_sha256: receiptSha, creative_evidence: { material_id: material.material_id, sha256: material.sha256 } });
  if (freeze.song_id !== song.song_id || freeze.project_id !== song.project_id) throw new PlatformError('GRAPH_CONFLICT', 'Runtime 返回的创作冻结不属于这首歌', `核对 ${rel(join(target.rootCreative, SONG_FILE), repo)} 的 project_id / song_id`, 409);
  const registration: Registration = { schema: 'music-create-freeze-registration-v1', project_id: song.project_id, song_id: song.song_id, revision: freeze.revision, freeze_id: freeze.freeze_id,
    freeze_sha256: freeze.freeze_sha256, receipt_sha256: receiptSha, dossier_sha256: sha256File(frozenPath), lyrics_sha256: sha256(lyrics), registered_at: localIsoSeconds(now) };
  writeFileAtomic(join(target.creative, REGISTRATION_FILE), jsonText(registration));
  return { state: 'registered', project_id: song.project_id, song_id: song.song_id, song_created: song.created, revision: freeze.revision, freeze_id: freeze.freeze_id, freeze_sha256: freeze.freeze_sha256,
    receipt: rel(receiptPath, repo), receipt_sha256: receiptSha, consensus_basis: basis, unresolved_objections: objections.length };
}
