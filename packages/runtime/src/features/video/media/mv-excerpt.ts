/** Local deterministic MV assembly and a draft-only UI handoff. Never uploads or publishes. */
import { MVExcerptRequest } from '@acp/contract';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { mediaFileSHA, productionFile } from '../../../media/production-media.ts';
import { escapeFilterOptionValue, stageVerifiedFonts } from './promo-video.ts';

const run = promisify(execFile);
const options = { windowsHide: true, timeout: 600000, maxBuffer: 4_000_000 };
const probe = async (path: string) => JSON.parse((await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], options)).stdout);
export async function renderMVExcerpt(root: string, input: unknown, output: string) {
  const p = MVExcerptRequest.parse(input), base = realpathSync(root);
  const audio = productionFile(base, p.audio.path, p.audio.sha256);
  const paths = p.segments.map(s => productionFile(base, s.source.path, s.source.sha256));
  const subtitles = p.subtitles ? productionFile(base, p.subtitles.path, p.subtitles.sha256) : null;
  for (const font of p.fonts ?? []) productionFile(base, `${p.fonts_dir!.replaceAll('\\', '/').replace(/\/+$/, '')}/${font.file}`, font.sha256);
  const out = resolve(base, output), parent = dirname(out);
  if (!out.startsWith(base + sep) || existsSync(out) || !existsSync(parent) || !(realpathSync(parent) === base || realpathSync(parent).startsWith(base + sep))) throw Error('输出必须为job-root内的新目录');
  const a = await probe(audio), as = a.streams.filter((s: any) => s.codec_type === 'audio');
  if (as.length !== 1 || Number(as[0].channels) !== 2 || Number(as[0].sample_rate) < 44100 || p.audio_start_seconds + p.duration_seconds > Number(a.format.duration) + 0.00001) throw Error('正式音频须单一立体声音轨，且所选窗口完整存在');
  for (let i = 0; i < paths.length; i++) {
    const v = await probe(paths[i]!), streams = v.streams.filter((s: any) => s.codec_type === 'video');
    if (streams.length !== 1 || p.segments[i]!.end_seconds > Number(v.format.duration) + 0.00001) throw Error(`镜头${i + 1}无唯一视频轨或超出源时长`);
  }
  mkdirSync(out);
  const pcm = resolve(out, 'audio-excerpt.wav'), video = resolve(out, 'mv-30s.mp4'), cover = resolve(out, 'cover.jpg');
  try {
    const staged = p.fonts_dir !== undefined ? stageVerifiedFonts(base, p.fonts_dir, p.fonts!, resolve(out, 'fonts')) : undefined;
    const rate = Number(as[0].sample_rate), start = Math.round(p.audio_start_seconds * rate), end = start + Math.round(p.duration_seconds * rate);
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-n', '-i', audio, '-map', '0:a:0', '-af', `atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS`, '-c:a', 'pcm_s24le', pcm], options);
    const args = ['-v', 'error', '-nostdin', '-n'];
    for (const path of paths) args.push('-i', path);
    args.push('-i', pcm);
    const filters = p.segments.map((s, i) => `[${i}:v:0]trim=start=${s.start_seconds}:end=${s.end_seconds},setpts=PTS-STARTPTS,scale=${p.width}:${p.height}:force_original_aspect_ratio=decrease,pad=${p.width}:${p.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${p.fps},format=yuv420p[v${i}]`);
    filters.push(`${paths.map((_, i) => `[v${i}]`).join('')}concat=n=${paths.length}:v=1:a=0[joined]`);
    let final = '[joined]';
    if (subtitles) {
      filters.push(`[joined]subtitles=filename=${escapeFilterOptionValue(subtitles)}${staged ? `:fontsdir=${escapeFilterOptionValue(staged.dir)}` : ''}[captioned]`); final = '[captioned]';
    }
    args.push('-filter_complex', filters.join(';'), '-map', final, '-map', `${paths.length}:a:0`, '-t', String(p.duration_seconds),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(p.fps), '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', video);
    await run('ffmpeg', args, options);
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-i', video, '-f', 'null', '-'], options);
    const actual = await probe(video), vs = actual.streams.filter((s: any) => s.codec_type === 'video'), aud = actual.streams.filter((s: any) => s.codec_type === 'audio');
    if (vs.length !== 1 || aud.length !== 1 || vs[0].width !== p.width || vs[0].height !== p.height || Math.abs(Number(actual.format.duration) - p.duration_seconds) > 1 / p.fps + 0.025) throw Error('成片尺寸、单一音轨或时长核验失败');
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-n', '-i', video, '-frames:v', '1', '-q:v', '2', cover], options);
    const ref = (path: string) => ({ path, sha256: mediaFileSHA(path) });
    const handoff = { schema: 'douyin-mv-ui-handoff-v1', platform: 'douyin', mode: 'draft_only', publish: false,
      purpose: p.purpose, video: ref(video), cover: ref(cover), title: p.title, artist: p.artist,
      post_copy: p.post_copy, topic_candidates: p.topics, ai_label_required: true,
      official_music: { query: `${p.title} ${p.artist}`, state: 'must_select_and_verify_in_visible_ui', auto_add_second_audio: false },
      publish_readiness: false, human_media_review: 'not_performed_by_renderer', activity_enrollment: 'not_confirmed',
      forbidden_actions: ['public_publish', 'contract_acceptance', 'modify_existing_song_or_authorization'],
      next: 'Chrome正常创作者中心→新视频→上传此文件→填写文案和封面→AI标识→核对正式歌曲→仅存草稿；不点击发布' };
    writeFileSync(resolve(out, 'douyin-draft-handoff.json'), JSON.stringify(handoff, null, 2) + '\n');
    const receipt = { schema: 'music-mv-excerpt-receipt-v1', request: p, video: ref(video), cover: ref(cover), pcm: ref(pcm),
      ...(staged ? { fonts: { dir: 'fonts', files: staged.fonts } } : {}),
      verified: { full_decode: true, one_audio_track: true, dimensions: true, duration: true, sources_sha_verified: true },
      actual_duration_seconds: Number(actual.format.duration), source_audio_samples: { rate, start, end },
      audio_processing: 'one sample-trimmed source audio; original video audio discarded; final AAC encoding; no gain/speed/loop',
      paid_inference: false, external_submission: false, content_review: 'pending_human_review', handoff: 'douyin-draft-handoff.json' };
    writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n'); return receipt;
  } catch (error) {
    writeFileSync(resolve(out, 'failure.json'), JSON.stringify({ error: String(error), request: p }, null, 2)); throw error;
  }
}
