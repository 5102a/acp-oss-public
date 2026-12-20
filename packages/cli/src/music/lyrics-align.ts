import { machineConfig } from '../machine-config.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MusicLyricsAlignmentRequest, ResolveMusicLyricsRequest } from '@acp/contract/music';
import { PlatformError } from '@acp/contract';
import { HttpCreativePlatformApi } from '@acp/sdk/client';
import { LYRICS_ALIGN_RESULT_SCHEMA, Refusal, lyricsAlignArgs, type LyricsAlignArgs, type LyricsAlignResult } from '@acp/runtime/lyrics-tools';
export * from '@acp/runtime/lyrics-tools';

export async function runMusicLyricsAlign(flags: Record<string, string | boolean>, options: { baseUrl: string }): Promise<LyricsAlignResult> {
  let args: LyricsAlignArgs;
  try { args = lyricsAlignArgs(flags); } catch (e) {
    if (e instanceof Refusal) return { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: null, missing: [e.missing], message: e.message, external_submission: false };
    throw e;
  }
  const root = realpathSync(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : machineConfig().dataDir);
  if (args.resolve !== undefined) {
    if (!args.slug) return { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: null, missing: ['slug'], message: '需要 --slug <发行目录名>', external_submission: false };
    const releases = typeof flags['releases-dir'] === 'string' ? realpathSync(flags['releases-dir']) : machineConfig().releasesDir;
    const resolution = resolve(args.resolve), source = join(releases, args.slug, 'metadata/release_manifest.json');
    if (!existsSync(source)) return { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: args.slug, missing: ['manifest'], message: '发行目录没有 metadata/release_manifest.json', external_submission: false };
    if (!existsSync(resolution)) return { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: args.slug, missing: ['resolution'], message: '用户裁决文件不存在', external_submission: false };
    const request = ResolveMusicLyricsRequest.parse({ data_root: root, releases_dir: releases, slug: args.slug, attempt: args.attempt,
      manifest_sha256: createHash('sha256').update(readFileSync(source)).digest('hex'), resolution_path: resolution, resolution_sha256: createHash('sha256').update(readFileSync(resolution)).digest('hex') });
    const response = await new HttpCreativePlatformApi({ baseUrl: options.baseUrl }).music.resolveLyrics(request, process.env.ACP_SOP_HUMAN_TOKEN ?? '');
    if (response.state === 'recorded_copy_pending') throw new PlatformError('INTERNAL_ERROR', '人工裁决已记录，兼容副本或清单结果待对账', '保留同一裁决文件和原尝试，不能创建替代裁决或直接改文件。', 500);
    return response.result;
  }
  const releases = typeof flags['releases-dir'] === 'string' ? realpathSync(flags['releases-dir']) : machineConfig({ ...process.env, ACP_DATA_DIR: root }).releasesDir;
  if (args.finishRun) args.finishRun = realpathSync(args.finishRun);
  const source = args.finishRun ? join(args.finishRun, 'finish.json') : join(releases, args.slug!, 'metadata', 'release_manifest.json');
  const request = MusicLyricsAlignmentRequest.parse({ data_root: root, releases_dir: releases, args, source_sha256: createHash('sha256').update(readFileSync(source)).digest('hex') });
  return (await new HttpCreativePlatformApi({ baseUrl: options.baseUrl }).music.alignLyrics(request)).result;
}
