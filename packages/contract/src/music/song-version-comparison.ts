import { z } from 'zod';
import { Song, SongVersion } from './song.ts';
import { SongWorkingVersion } from './music-workbench.ts';
import { MusicPipelineLyricsAlignmentReview } from './music-pipeline.ts';

export const SongVersionComparisonQuery = z.object({
  version_ids: z.array(z.string().trim().min(1).max(160)).min(1).max(2)
    .refine(ids => new Set(ids).size === ids.length, '比较版本不得重复'),
}).strict();
export type SongVersionComparisonQuery = z.infer<typeof SongVersionComparisonQuery>;

export const SongVersionComparisonResult = z.object({
  song: Song,
  versions: z.array(z.object({ version: SongVersion, lyrics_alignment_review: MusicPipelineLyricsAlignmentReview.nullable() }).strict()).min(1).max(2),
  working_version: SongWorkingVersion,
}).strict().superRefine((result, ctx) => {
  if (result.working_version.song_id !== result.song.song_id || result.working_version.project_id !== result.song.project_id ||
    new Set(result.versions.map(item => item.version.version_id)).size !== result.versions.length ||
    result.versions.some(({ version, lyrics_alignment_review: align }) => version.song_id !== result.song.song_id || version.project_id !== result.song.project_id ||
      (align && (align.run_key !== `align:${result.song.song_id}:${version.version_id}` || !version.assets.some(asset => asset.role === 'master' && asset.material_id === align.master.material_id && asset.sha256 === align.master.sha256)))))
    ctx.addIssue({ code: 'custom', message: '比较结果的歌曲、版本、工作版或歌词母带身份不一致' });
});
export type SongVersionComparisonResult = z.infer<typeof SongVersionComparisonResult>;
