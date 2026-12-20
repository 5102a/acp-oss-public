import { PromoVideoRequest } from '@acp/contract';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { mediaFileSHA, productionFile } from '../../../media/production-media.ts';

const run = promisify(execFile);

/**
 * A value for a libavfilter option, safe for any path (drive colon, spaces, CJK, quotes, brackets, commas, semicolons).
 * Two escaping levels apply: the option level (`\:` and `\'` inside the value) and the filtergraph level (the whole
 * value is single-quoted, and a quote inside it is written `'\''`). Backslashes become `/` first; Windows accepts that.
 * Returns the quoted token, e.g. `'C\:/music/\'x\'.ass'` as a filter-graph string.
 */
export function escapeFilterOptionValue(value: string): string {
  const optionLevel = value.replaceAll('\\', '/').replaceAll("'", "\\'").replaceAll(':', '\\:');
  return `'${optionLevel.replaceAll("'", "'\\''")}'`;
}

/**
 * Copies the listed font files into `dest` after checking each against its frozen SHA-256, then re-checks the copy.
 * libass scans the whole directory, so rendering from this private directory guarantees that no unlisted font can
 * silently change the picture.
 */
export function stageVerifiedFonts(base: string, fontsDir: string, fonts: ReadonlyArray<{ file: string; sha256: string }>, dest: string): { dir: string; fonts: { file: string; sha256: string }[] } {
  mkdirSync(dest);
  const folder = fontsDir.replaceAll('\\', '/').replace(/\/+$/, '');
  for (const font of fonts) {
    const source = productionFile(base, `${folder}/${font.file}`, font.sha256), target = join(dest, font.file);
    copyFileSync(source, target, fsConstants.COPYFILE_EXCL);
    if (mediaFileSHA(target) !== font.sha256) throw new Error(`字体复制后的 SHA 不一致：${font.file}`);
  }
  return { dir: dest, fonts: fonts.map(font => ({ file: font.file, sha256: font.sha256 })) };
}

/** Deterministic local assembly. ASS cues are already shifted to the requested clip. */
export async function renderPromoVideo(root:string,input:unknown,output:string) {
  const p=PromoVideoRequest.parse(input), base=realpathSync(root);
  const image=productionFile(base,p.image.path,p.image.sha256);
  const audio=productionFile(base,p.audio.path,p.audio.sha256);
  const subtitles=productionFile(base,p.subtitles.path,p.subtitles.sha256);
  // Font references are checked before anything is created, like the other inputs (staging re-verifies the copies).
  if(p.fonts_dir!==undefined&&p.fonts!==undefined) for(const font of p.fonts) productionFile(base,`${p.fonts_dir.replaceAll('\\','/').replace(/\/+$/,'')}/${font.file}`,font.sha256);
  const out=resolve(base,output), parent=dirname(out);
  if(!out.startsWith(base+sep)||existsSync(out)||!existsSync(parent)||!(realpathSync(parent)===base||realpathSync(parent).startsWith(base+sep))) throw new Error('输出须为job-root内的新目录');
  const probe=JSON.parse((await run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',audio],{windowsHide:true})).stdout);
  const streams=probe.streams.filter((s:any)=>s.codec_type==='audio');
  const sourceDuration=Number(probe.format.duration), end=p.end_seconds??sourceDuration;
  if(streams.length!==1||end>sourceDuration+0.00001||end<=p.start_seconds) throw new Error('音频区间无效或音轨不唯一');
  const duration=end-p.start_seconds;
  mkdirSync(out);
  const video=resolve(out,'video.mp4');
  // File paths are execFile arguments, never interpolated into a shell command.
  // libass filter escaping is separate from shell escaping.
  const escaped=subtitles.replaceAll('\\','/').replaceAll(':','\\:').replaceAll("'","'\\''");
  const picture=p.motion==='slow_pullback'
    ? `scale=${p.width*2}:${p.height*2},zoompan=z='max(1,2.2-1.2*on/${Math.max(1,Math.ceil(duration*24)-1)})':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${p.width}x${p.height}:fps=24`
    : `scale=${p.width}:${p.height}`;
  try {
    // Without fonts_dir/fonts the command line below is exactly the legacy one. With them, the verified fonts are
    // staged in out/fonts and libass is pointed at that private directory.
    const staged=p.fonts_dir!==undefined&&p.fonts!==undefined?stageVerifiedFonts(base,p.fonts_dir,p.fonts,resolve(out,'fonts')):undefined;
    const subtitleFilter=staged?`ass=filename=${escapeFilterOptionValue(subtitles)}:fontsdir=${escapeFilterOptionValue(staged.dir)}`:`ass=filename='${escaped}'`;
    await run('ffmpeg',['-v','error','-nostdin','-n','-loop','1','-framerate','24','-i',image,
      '-ss',String(p.start_seconds),'-i',audio,'-t',String(duration),
      '-vf',`${picture},setsar=1,${subtitleFilter}`,
      '-map','0:v:0','-map','1:a:0','-c:v','libx264','-preset','veryfast','-tune','stillimage','-crf','22',
      '-pix_fmt','yuv420p','-r','24','-c:a','aac','-b:a','256k','-ar','48000','-movflags','+faststart',video],{windowsHide:true,timeout:600000,maxBuffer:4000000});
    await run('ffmpeg',['-v','error','-nostdin','-i',video,'-f','null','-'],{windowsHide:true,timeout:300000,maxBuffer:4000000});
    const actual=JSON.parse((await run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',video],{windowsHide:true})).stdout);
    const a=actual.streams.filter((s:any)=>s.codec_type==='audio'),v=actual.streams.filter((s:any)=>s.codec_type==='video');
    if(a.length!==1||v.length!==1||v[0].width!==p.width||v[0].height!==p.height||Math.abs(Number(actual.format.duration)-duration)>0.06) throw new Error('输出轨道、尺寸或时长核验失败');
    const result={schema:'acp-promo-video-v1',request:p,source_duration_seconds:sourceDuration,duration_seconds:duration,
      output:'video.mp4',sha256:mediaFileSHA(video),verified:{full_decode:true,one_audio_track:true,dimensions:true,duration:true},
      audio_processing:'source trim only; AAC lossy encoding; no gain, speed or loop changes',
      content_review:'pending_user_review',paid_inference:false,
      ...(staged?{fonts:{dir:'fonts',files:staged.fonts}}:{})};
    writeFileSync(resolve(out,'receipt.json'),JSON.stringify(result,null,2));
    return result;
  } catch(error) {
    writeFileSync(resolve(out,'failure.json'),JSON.stringify({error:String(error),request:p},null,2));
    throw error;
  }
}
