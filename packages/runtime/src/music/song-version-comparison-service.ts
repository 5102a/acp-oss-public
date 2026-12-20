import { SongVersionComparisonQuery, SongVersionComparisonResult, type MusicPipelineLyricsAlignmentReview, type SongVersion } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import { SongService } from './song-service.ts';
import { SongReleaseChoiceService } from './song-release-choice-service.ts';
import type { SongWorkingVersionService } from './song-working-version-service.ts';

/** Historical timelines apply only to the frozen version and its exact master; missing or mismatched evidence stays unavailable. */
export function songVersionAlignmentReview(runtime: RuntimeService, version: SongVersion): MusicPipelineLyricsAlignmentReview | null {
  const align = new SongReleaseChoiceService(runtime).alignmentRun(version.song_id, version.version_id);
  if (!align || !version.assets.some(asset => asset.role === 'master' && asset.material_id === align.summary.master.material_id && asset.sha256 === align.summary.master.sha256)) return null;
  const lyrics = new Map(version.lyrics?.sections.flatMap(section => section.lines.map(line => [line.line_id, line.text] as const)) ?? []);
  const summary = align.summary;
  for (const line of [...(summary.timeline ?? []), ...summary.disputed, ...summary.low_confidence]) {
    const suffix = `#${line.line_index}`, original = lyrics.get(line.line_id) ?? (line.line_id.endsWith(suffix) ? lyrics.get(line.line_id.slice(0, -suffix.length)) : undefined);
    if (original !== line.text || line.end <= line.start) return null;
  }
  return { run_key: align.run.run_key, attempt: summary.attempt, evidence_sha256: summary.evidence_sha256, state: summary.state,
    master: summary.master, disputed: summary.disputed, updated_at: align.run.updated_at, low_confidence: summary.low_confidence,
    ...(summary.confidence_low_below !== undefined ? { confidence_low_below: summary.confidence_low_below } : {}),
    ...(summary.timeline ? { timeline: summary.timeline } : {}) };
}

/** Read-only comparison; working selection, human listening, finalization and release keep their existing operations. */
export class SongVersionComparisonService {
  constructor(private readonly runtime: RuntimeService, private readonly working: SongWorkingVersionService) {}

  compare(songId: string, raw: unknown): SongVersionComparisonResult {
    const input = SongVersionComparisonQuery.parse(raw), songs = new SongService(this.runtime), song = songs.get(songId);
    const versions = input.version_ids.map(id => songs.getVersion(songId, id));
    return SongVersionComparisonResult.parse({ song,
      versions: versions.map(version => ({ version, lyrics_alignment_review: songVersionAlignmentReview(this.runtime, version) })),
      working_version: this.working.get(songId) });
  }
}
