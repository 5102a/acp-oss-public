/** Local, evidence-bound song diagnostics. Never finalizes a SongVersion. */
import { createHash, randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { measureMusicAudio } from '../media/music-audio-postprocess.ts';
import { compareLyrics } from './lyrics-fidelity.ts';
import { LocalOmpAgentAdapter, verifyNativeAudioReceiptBundle, parseLocalOmpJsonl, NATIVE_AUDIO_MAX_SOURCE_BYTES } from '@acp/adapter-agent-omp';
import { MUSIC_AGENT_DIMENSIONS, musicDimensionsForVersion, musicRubricReviewsLyrics } from '@acp/contract';
import { parseMusicReviewV2, readMusicRubric, musicReviewPrompt } from './song-quality-rubric.ts';
import { readMusicReviewJSON } from './music-review-json.ts';
import {requireFrozenCreationChecks} from './music-dimensions.ts';
import {intentLineCheckSpecs,lineCheckInstructions,lineCheckSpec,requireLineChecks,type LineCheckSpec} from './song-prescreen.ts';
import {verifyRetiredMusicReview,musicReviewReopenEligibility,musicReviewReopenedBy} from './music-review-retirement.ts';
import {completedMusicNativeError} from './music-review-native-error.ts';
import {assertNoMusicReviewUpgrade} from './music-review-repair.ts';
import {GATEWAY_FILES,GATEWAY_LISTENING_TRANSPORT,LISTENING_PROFESSIONAL_PREFIX,LISTENING_TIME_FORMAT_SUFFIX,QWEN_LISTENING_MODEL,computeDualListening,dualSummaryRows,gatewayReplyText,isDualListeningPlan,listeningModelOf,musicRecheckPrompt,parseRecheckReply,questionsSha256,reviewEvidenceFiles,saveGatewayRawResponse,verifyGatewayExchange,type ListeningModel} from './song-dual-listening.ts';
export {retireUnobservedMusicReview} from './music-review-retirement.ts';
export { musicRubricCatalog, initializeMusicRubric, buildMusicQualityReport, prepareHumanMusicSample, recordHumanMusicSample, exportMusicRubricStandards } from './song-quality-rubric.ts';
export { auditSongStore } from './song-evaluation-audit.ts';
export { auditSongDevelopment, auditGenerationQuality, MUSIC_GENERATION_QUALITY_POLICY } from './song-development-audit.ts';
// dual_model_consensus_v1: the CLI picks the secondary reviewer transport (the local gateway reviewer, checked only when a secondary review runs) and reads a review's model.
export { localSecondaryAudioReviewer } from '../media/omni-gateway-reviewer.ts';
export { listeningModelOf } from './song-dual-listening.ts';

export const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const read = (path: string): any => JSON.parse(readFileSync(path, 'utf8'));
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2), { flag: 'wx' });
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }
const isSha = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const id = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(x);
export const DIMENSIONS = ['melody', 'vocal_naturalness', 'arrangement', 'structure', 'emotion'] as const;
type Track = { id: string; path: string; sha256: string; song_id: string; version_id: string; material_id: string | null; role: 'source' | 'master' | 'candidate'; brief: unknown; lyrics: string; parent_sha256?: string; lyrics_acceptance?: 'exact_lyrics' | 'perceptual_intelligibility'; listening_acceptance?: 'whole_song_first_v1' };
type Manifest = { schema: 'song-evaluation-v1'; project_id: string; tracks: Track[]; provenance: { path: string; sha256: string }[]; target_lufs: number; peak_ceiling_dbtp: number };
function load(root: string): { manifest: Manifest; sha: string } {
  const raw = readFileSync(join(root, 'manifest.json')); const manifest = JSON.parse(raw.toString()) as Manifest;
  validateManifest(manifest);
  for (const item of [...manifest.tracks, ...manifest.provenance]) check(hash(readFileSync(item.path)) === item.sha256, `SOURCE_CHANGED: ${item.path}`);
  return { manifest, sha: hash(raw) };
}
export function validateManifest(m: Manifest) {
  check(m?.schema === 'song-evaluation-v1' && id(m.project_id), 'Invalid evaluation manifest');
  check(Array.isArray(m.tracks) && m.tracks.length > 0 && m.tracks.length <= 30, 'Expected 1..30 tracks');
  check(new Set(m.tracks.map(t => t.id)).size === m.tracks.length, 'Duplicate track id');
  check(Number.isFinite(m.target_lufs) && m.target_lufs >= -30 && m.target_lufs <= -14, 'Invalid listening loudness target');
  check(Number.isFinite(m.peak_ceiling_dbtp) && m.peak_ceiling_dbtp <= 0 && m.peak_ceiling_dbtp >= -6, 'Invalid peak ceiling');
  check(Array.isArray(m.provenance) && m.provenance.every(p => typeof p.path === 'string' && isSha(p.sha256)), 'Invalid provenance');
  for (const t of m.tracks) check(id(t.id) && id(t.song_id) && id(t.version_id) && typeof t.path === 'string' && isSha(t.sha256) && ['source','master','candidate'].includes(t.role) && typeof t.lyrics === 'string' && (!t.parent_sha256 || isSha(t.parent_sha256)), 'Invalid track');
  for (const t of m.tracks) check(t.lyrics_acceptance===undefined||['exact_lyrics','perceptual_intelligibility'].includes(t.lyrics_acceptance),'Invalid explicit lyrics acceptance policy');
  for (const t of m.tracks) check(t.listening_acceptance===undefined||t.listening_acceptance==='whole_song_first_v1','Invalid explicit whole-song acceptance policy');
}
function ff(bin: string, args: string[], maxBuffer = 16 * 1024 * 1024) {
  return execFileSync(bin, args, { windowsHide: true, timeout: 120000, maxBuffer });
}
export async function prepareSongEvaluation(input: { manifest: Manifest; output_dir: string }) {
  validateManifest(input.manifest); const root = resolve(input.output_dir);
  check(!existsSync(root), 'Evaluation directory exists; reuse it with qc/listen/report, never overwrite');
  const manifest = structuredClone(input.manifest);
  for (const item of [...manifest.tracks, ...manifest.provenance]) { item.path = resolve(item.path); check(hash(readFileSync(item.path)) === item.sha256, 'Input hash mismatch'); }
  mkdirSync(root, { recursive: true }); save(join(root, 'manifest.json'), manifest);
  return { root, manifest_sha256: hash(readFileSync(join(root, 'manifest.json'))), next: 'music-eval qc --run-dir <root>' };
}
/** PCM statistics are observations, not aesthetic judgments. Float decoding avoids integer clipping. */
export function pcmStats(pcm: Buffer, channels: number, rate: number) {
  check(pcm.length > 0 && pcm.length % (4 * channels) === 0, 'Invalid decoded PCM');
  const frames = pcm.length / (4 * channels), sums = Array(channels).fill(0), squares = Array(channels).fill(0);
  let maximum = 0, nearFullScale = 0, nonfinite = 0, silenceStart: number | null = null;
  const silence: Array<{ start: number; end: number }> = [];
  for (let frame = 0; frame < frames; frame++) {
    let framePeak = 0;
    for (let c = 0; c < channels; c++) {
      const v = pcm.readFloatLE((frame * channels + c) * 4);
      if (!Number.isFinite(v)) { nonfinite++; continue; }
      maximum = Math.max(maximum, Math.abs(v)); framePeak = Math.max(framePeak, Math.abs(v));
      if (Math.abs(v) >= 0.999) nearFullScale++;
      sums[c] += v; squares[c] += v * v;
    }
    if (framePeak < 0.001) { if (silenceStart === null) silenceStart = frame; }
    else if (silenceStart !== null) { if (frame - silenceStart >= rate * 0.5) silence.push({ start: silenceStart / rate, end: frame / rate }); silenceStart = null; }
  }
  if (silenceStart !== null && frames - silenceStart >= rate * 0.5) silence.push({ start: silenceStart / rate, end: frames / rate });
  const tail = Math.min(frames, Math.round(rate * 0.02)); let tailSquare = 0;
  for (let i = (frames - tail) * channels; i < frames * channels; i++) tailSquare += pcm.readFloatLE(i * 4) ** 2;
  return { frames, duration_sec: frames / rate, pcm_sha256: hash(pcm), nonfinite_samples: nonfinite, sample_peak: maximum, near_full_scale_samples: nearFullScale, dc: sums.map(n => n / frames), channel_rms: squares.map(n => Math.sqrt(n / frames)), silence_windows: silence, tail_20ms_rms: Math.sqrt(tailSquare / (tail * channels)) };
}
export async function runSongQC(root: string) {
  root=resolve(root);
  const { manifest, sha } = load(root); check(!existsSync(join(root, 'qc.json')), 'QC already exists; report reads the original run');
  const tracks = [];
  for (const t of manifest.tracks) {
    try {
      const probe = JSON.parse(ff('ffprobe', ['-v','error','-show_streams','-show_format','-of','json',t.path]).toString());
      const streams = probe.streams.filter((s: any) => s.codec_type === 'audio'); check(streams.length === 1, 'Expected exactly one audio stream');
      const stream = streams[0], channels = Number(stream.channels), rate = Number(stream.sample_rate);
      check(channels >= 1 && channels <= 2 && rate >= 8000 && rate <= 192000, 'Unsupported audio format');
      const pcm = ff('ffmpeg', ['-v','error','-nostdin','-xerror','-i',t.path,'-map','0:a:0','-f','f32le','-c:a','pcm_f32le','pipe:1'], 256 * 1024 * 1024);
      const stats = pcmStats(pcm, channels, rate), loudness = await measureMusicAudio(t.path);
      const flags: string[] = [];
      if (loudness.true_peak_dbtp > manifest.peak_ceiling_dbtp) flags.push('true_peak_above_delivery_ceiling');
      if (stats.near_full_scale_samples) flags.push('near_full_scale_requires_listening');
      if (stats.silence_windows.some(w => w.start > 1 && w.end < stats.duration_sec - 1)) flags.push('internal_silence_requires_context');
      if (stats.tail_20ms_rms > 0.01) flags.push('active_tail_possible_truncation');
      if (stats.channel_rms.some(v => v < 1e-6)) flags.push('silent_channel');
      if (stats.dc.some(v => Math.abs(v) > 0.01)) flags.push('dc_offset');
      check(hash(readFileSync(t.path)) === t.sha256, 'Source changed during QC');
      tracks.push({ id: t.id, source_sha256: t.sha256, status: stats.nonfinite_samples || stats.sample_peak === 0 ? 'failed' : 'measured', codec: stream.codec_name, sample_rate: rate, channels, bits: Number(stream.bits_per_raw_sample || stream.bits_per_sample || 0), ...stats, loudness, flags });
    } catch (e) { tracks.push({ id: t.id, source_sha256: t.sha256, status: 'failed', error: String(e) }); }
  }
  const result = { schema: 'song-qc-v1', manifest_sha256: sha, created_at: new Date().toISOString(), ffmpeg: ff('ffmpeg',['-version']).toString().split('\n')[0], silence_policy: '-60 dBFS all-channel peak, >=0.5s; heuristic only', tracks };
  save(join(root,'qc.json'), result); return result;
}
function qcFor(root: string, sha: string): any {
  const qc = read(join(root,'qc.json')); check(qc.manifest_sha256 === sha, 'QC manifest mismatch'); return qc;
}
export async function prepareListening(root: string) {
  root=resolve(root);
  const { manifest, sha } = load(root), qc = qcFor(root,sha), out = join(root,'listening');
  check(!existsSync(out), 'Listening pack exists'); check(qc.tracks.every((t: any) => t.status === 'measured'), 'QC failed');
  // One common target lowered for every track if needed; never use a limiter to match loudness.
  const commonTarget = Math.min(manifest.target_lufs, ...qc.tracks.map((t: any) => t.loudness.integrated_lufs + manifest.peak_ceiling_dbtp - t.loudness.true_peak_dbtp - 0.1));
  mkdirSync(out); const shuffled = [...manifest.tracks];
  for (let i = shuffled.length - 1; i > 0; i--) { const j = randomInt(i + 1); [shuffled[i],shuffled[j]] = [shuffled[j]!,shuffled[i]!]; }
  const items = [];
  for (const [i,t] of shuffled.entries()) {
    const q = qc.tracks.find((v: any) => v.id === t.id), label = `sample_${i+1}`, path = join(out,`${label}.wav`), gain = commonTarget - q.loudness.integrated_lufs;
    ff('ffmpeg',['-v','error','-nostdin','-n','-i',t.path,'-map','0:a:0','-map_metadata','-1','-af',`volume=${gain}dB`,'-c:a','pcm_s16le',path]);
    const measured = await measureMusicAudio(path);
    check(Math.abs(measured.integrated_lufs-commonTarget) <= 0.2 && measured.true_peak_dbtp <= manifest.peak_ceiling_dbtp + 0.1, 'Listening loudness validation failed');
    const pcm = ff('ffmpeg',['-v','error','-i',path,'-f','f32le','-c:a','pcm_f32le','pipe:1'],256*1024*1024);
    check(pcm.length / (4*q.channels) === q.frames, 'Listening audio lost samples');
    items.push({ label, track_id: t.id, path, sha256: hash(readFileSync(path)), original_sha256: t.sha256, gain_db: gain, duration_sec: q.duration_sec, measured });
  }
  const map = { schema: 'song-listening-pack-v1', manifest_sha256: sha, common_target_lufs: commonTarget, randomized: true, transform: 'constant_gain_only_pcm16', items };
  save(join(root,'listening-map.private.json'),map);
  writeFileSync(join(out,'README.txt'),'匿名试听文件已匹配响度。请先不查看映射表与创作要求，听完整首，再比较；允许平局或均不喜欢。模型意见与真人偏好分别记录。\n',{flag:'wx'});
  return { directory: out, count: items.length, common_target_lufs: commonTarget };
}
export function comparePCM(a: Buffer,b: Buffer) {
  check(a.length===b.length && a.length>0 && a.length%4===0,'PCM alignment mismatch');let aa=0,ab=0,bb=0;
  for(let i=0;i<a.length;i+=4){const x=a.readFloatLE(i),y=b.readFloatLE(i);check(Number.isFinite(x)&&Number.isFinite(y),'Nonfinite PCM');aa+=x*x;ab+=x*y;bb+=y*y;}
  check(aa>0&&bb>0,'Silent PCM comparison');const gain=ab/aa;let error=0;
  for(let i=0;i<a.length;i+=4)error+=(b.readFloatLE(i)-gain*a.readFloatLE(i))**2;
  return {linear_gain:gain,gain_db:gain>0?20*Math.log10(gain):null,relative_residual_rms:Math.sqrt(error/bb),correlation:ab/Math.sqrt(aa*bb),method:'aligned_full_float_PCM_least_squares_gain',interpretation:'接近零的残差表示接近恒定增益变化，不证明混音/音乐质量提升。'};
}
export function compareSongDerivatives(root:string){
  root=resolve(root);
  const {manifest,sha}=load(root),qc=qcFor(root,sha),pairs=[];
  for(const t of manifest.tracks.filter(t=>t.parent_sha256)){
    const parent=manifest.tracks.find(p=>p.sha256===t.parent_sha256);check(parent,'Missing parent audio');
    const a=qc.tracks.find((x:any)=>x.id===parent.id),b=qc.tracks.find((x:any)=>x.id===t.id);
    check(a?.status==='measured'&&b?.status==='measured'&&a.sample_rate===b.sample_rate&&a.channels===b.channels&&a.frames===b.frames,'Compare requires identical rate/channels/frame count');
    const decode=(p:string)=>ff('ffmpeg',['-v','error','-nostdin','-xerror','-i',p,'-map','0:a:0','-f','f32le','-c:a','pcm_f32le','pipe:1'],256*1024*1024);
    pairs.push({parent_id:parent.id,track_id:t.id,...comparePCM(decode(parent.path),decode(t.path))});
  }
  const result={schema:'song-derivative-comparison-v1',manifest_sha256:sha,pairs};save(join(root,'derivative-comparison.json'),result);return result;
}
function listeningMap(root: string, sha: string): any {
  const map = read(join(root,'listening-map.private.json')); check(map.manifest_sha256 === sha, 'Listening manifest mismatch');
  for (const item of map.items) check(hash(readFileSync(item.path)) === item.sha256, 'Listening audio changed');
  return map;
}
export function parseListeningReply(text: string, labels: string[], durations: Record<string,number>, mode: string): any {
  const data = readMusicReviewJSON(text).value;
  if(data.schema==='song-listening-review-v2')return parseMusicReviewV2(text,labels,durations,mode as 'blind'|'brief'|'pair');
  check(data.schema === 'song-listening-review-v1' && Array.isArray(data.tracks), 'Invalid listening schema');
  check(data.tracks.length === labels.length && new Set(data.tracks.map((x: any)=>x.label)).size === labels.length, 'Incomplete or duplicate coverage');
  for (const t of data.tracks) {
    check(labels.includes(t.label) && ['observed','cannot_judge'].includes(t.state) && typeof t.summary === 'string' && t.summary.length > 0, 'Invalid listening track');
    check(Array.isArray(t.coverage) && t.coverage.every((w: any)=> Array.isArray(w) && w.length===2 && Number.isFinite(w[0]) && Number.isFinite(w[1]) && w[0]>=0 && w[1]>w[0] && w[1]<=durations[t.label]!+0.1), 'Invalid observation windows');
    const windows = [...t.coverage].sort((a,b)=>a[0]-b[0]); let end = 0;
    for (const w of windows) { if(t.state==='observed')check(w[0] <= end + 0.1, 'Coverage gap'); end = Math.max(end,w[1]); }
    if(t.state==='observed')check(windows.length>0 && end >= durations[t.label]! - 0.1, 'Incomplete whole-song coverage');
    for (const d of DIMENSIONS) {
      const v = t.dimensions?.[d]; check(v && typeof v.reason === 'string' && v.reason.length > 0 && (t.state === 'cannot_judge' ? v.score === null : Number.isInteger(v.score) && v.score>=1 && v.score<=5), `Invalid ${d} score`);
    }
    check(typeof t.heard_lyrics === 'string' && Array.isArray(t.issues), 'Missing lyrics/issues');
    check(t.issues.every((v: any)=> Number.isFinite(v.start) && Number.isFinite(v.end) && v.start>=0 && v.end>v.start && v.end<=durations[t.label]!+0.1 && ['major','minor'].includes(v.severity) && typeof v.description==='string' && v.description.length>0), 'Invalid issue timestamp');
    if (mode === 'brief') check(t.fit && (t.state==='cannot_judge' ? t.fit.score===null : Number.isInteger(t.fit.score) && t.fit.score>=1 && t.fit.score<=5) && typeof t.fit.reason==='string' && t.fit.reason.length>0, 'Missing or invalid brief fit');
    else check(t.fit === null, 'Blind review cannot claim brief fit');
  }
  check(data.preference === null || mode==='pair' && ['tie','neither',...labels].includes(data.preference), 'Invalid preference');
  check(data.preference===null || data.tracks.every((t:any)=>t.state==='observed'),'Cannot judge audio cannot carry pair preference');
  return data;
}
export function validateReviewTextBinding(intent:any,session:any,prompt:string,reply:string) {
  check(['blind','brief','pair','recheck'].includes(intent.mode) && prompt.includes(`\n本次模式：${intent.mode}。`),'Review mode changed');
  const lyricComparison=prompt.includes('\n本次为明确提供原歌词的内容复核，不是盲审。');
  check(lyricComparison===(intent.compare_lyrics===true)&&(!lyricComparison||intent.mode==='brief'),'Lyric comparison disclosure changed');
  check(hash(prompt)===intent.prompt_sha256 && session.session_id===intent.session_id,'Review prompt/session changed');
  check(session.messages.length===2 && session.messages[0].role==='user' && session.messages[0].content===prompt && session.messages[1].role==='assistant' && session.messages[1].content===reply,'Review reply or prompt differs from session');
  const receipt=session.messages[1].metadata.local_omp_process_receipt,fullPrompt=`专业角色：独立音乐制作听审员\n\n${prompt}`;
  check(receipt.session_id===session.session_id && receipt.project_id===session.project_id && receipt.stdin_sha256===hash(fullPrompt) && receipt.stdout_sha256===hash(receipt.stdout_jsonl),'Review process text binding changed');
  return {receipt,fullPrompt};
}
function verifyReviewText(dir:string,intent:any,session:any) {
  const prompt=readFileSync(join(dir,'prompt.txt'),'utf8'),reply=readFileSync(join(dir,'reply.txt'),'utf8'),{receipt,fullPrompt}=validateReviewTextBinding(intent,session,prompt,reply);
  const original=read(join(dir,'wire',`${hash(intent.session_id)}.json`));check(JSON.stringify(original)===JSON.stringify(receipt),'Review differs from original process receipt');
  const parsed=parseLocalOmpJsonl(receipt.stdout_jsonl,receipt.provider,receipt.model,fullPrompt,receipt.audio_observations,receipt.api);check(parsed.reply===reply,'Reply differs from raw provider process output');
  if(intent.rubric_sha256){check(['primary','cross'].includes(intent.reviewer_role)&&(intent.mode==='recheck'||prompt.includes(`评审角色：${intent.reviewer_role}。`)),'Reviewer role changed');const rubric=readMusicRubric(resolve(dir,'../..'));check(rubric.sha256===intent.rubric_sha256&&readMusicReviewJSON(reply).value.rubric_sha256===rubric.sha256&&prompt.includes(rubric.sha256),'Review rubric binding changed');}
}
function musicReviewRepair(root:string,sha:string,priorId:string){
  check(id(priorId),'Invalid repair source id');const dir=join(root,'reviews',priorId),intent=read(join(dir,'intent.json'));
  check(existsSync(join(dir,'completed-invalid.json'))&&!existsSync(join(dir,'result.json')),'Repair requires a closed invalid report, never a valid or unknown review');
  const closed=invalidReviewRecord(root,sha,dir,intent);check(JSON.stringify(closed)===JSON.stringify(read(join(dir,'completed-invalid.json'))),'Repair source closure changed');
  check(existsSync(join(dir,'reply.txt')),'Repair requires the original structured report');
  const text=readFileSync(join(dir,'reply.txt'),'utf8'),value=readMusicReviewJSON(text).value;
  check(value.schema==='song-listening-review-v2','Repair requires the original structured report');
  return {intent,text,value,binding:{review_id:priorId,reply_sha256:hash(text),session_id:intent.session_id,score_increase_allowed:false,full_audio_resent:true}};
}
function verifyMusicRepairObservation(root:string,sha:string,intent:any,observation:any){
  if(!intent.repair_of)return;const prior=musicReviewRepair(root,sha,intent.repair_of.review_id);
  check(JSON.stringify(prior.binding)===JSON.stringify(intent.repair_of),'Repair source binding changed');
  check(intent.mode===prior.intent.mode&&intent.reviewer_role===prior.intent.reviewer_role&&listeningModelOf(intent)===listeningModelOf(prior.intent)&&intent.compare_lyrics===prior.intent.compare_lyrics&&intent.rubric_sha256===prior.intent.rubric_sha256&&JSON.stringify(intent.items)===JSON.stringify(prior.intent.items),'Repair role/audio/criteria changed');
  check(readFileSync(join(root,'reviews',intent.review_id,'prompt.txt'),'utf8').endsWith(prior.text),'Repair prompt does not contain own original report');
  assertNoMusicReviewUpgrade(prior.value,observation);
}
type ListeningReviewInput={review_id:string;track_ids:string[];mode:'blind'|'brief'|'pair'|'recheck';compare_lyrics?:boolean;reviewer_role?:'primary'|'cross';repair_from_review_id?:string;reopen_of?:{review_id:string;reason:string};
  /** Recheck mode only (dual_model_consensus_v1): the verified blind pair whose non-common items are asked again, identically to both models. */
  recheck_of?:{gemini:string;qwen:string}};
/** Everything a review needs before any transport: identity checks, retirement/reopen/repair rules, the frozen prompt and the reply validator.
 * Both models share it, so the Gemini and the Qwen review of one mode get the identical prompt text (only the role line differs). */
export function planListeningReview(root:string,input:ListeningReviewInput,model:ListeningModel){
  const {manifest,sha}=load(root), map=listeningMap(root,sha);
  check(id(input.review_id) && ['blind','brief','pair','recheck'].includes(input.mode), 'Invalid review identity/mode');
  check(input.compare_lyrics===undefined||typeof input.compare_lyrics==='boolean','Invalid lyric comparison flag');
  check(!input.compare_lyrics||input.mode==='brief','Expected lyrics may only be supplied in an explicitly marked comparison review, never blind/pair');
  check(Array.isArray(input.track_ids) && input.track_ids.length>0 && input.track_ids.length<=2 && new Set(input.track_ids).size===input.track_ids.length, 'Expected 1..2 distinct tracks');
  check(input.mode!=='pair' || input.track_ids.length===2, 'Pair requires two tracks');
  check((input.mode==='recheck')===(input.recheck_of!==undefined)&&(input.mode!=='recheck'||!input.repair_from_review_id&&id(input.recheck_of!.gemini)&&id(input.recheck_of!.qwen)),'recheck_of {gemini,qwen} belongs to recheck mode only; a recheck is never a repair');
  // A retired unknown review blocks the same audio unless it was already reopened, or this
  // call explicitly reopens it (once, with a reason, after the wait) as the same kind of review.
  const reopen=input.reopen_of?musicReviewReopenEligibility(root,input.reopen_of.review_id):null;
  if(input.reopen_of){check(typeof input.reopen_of.reason==='string'&&input.reopen_of.reason.trim().length>=10,'Reopen needs an explicit reason');check(reopen!.reopened_by.length===0,'Retired review was already reopened');check(reopen!.eligible,`Retired review may be reopened after ${reopen!.eligible_at}`);
   check(reopen!.intent.mode===input.mode&&reopen!.intent.compare_lyrics===(input.compare_lyrics===true)&&(reopen!.intent.reviewer_role??'primary')===(input.reviewer_role??'primary')&&listeningModelOf(reopen!.intent)===model&&JSON.stringify(reopen!.intent.recheck_of?.reviews??null)===JSON.stringify(input.recheck_of??null)&&JSON.stringify([...reopen!.intent.items.map((i:any)=>i.track_id)].sort())===JSON.stringify([...input.track_ids].sort()),'Reopen must repeat the same review mode, role and audio');}
  // The block is per model: an unknown Gemini call says nothing about a Qwen call and vice versa.
  for(const name of existsSync(join(root,'reviews'))?readdirSync(join(root,'reviews')):[]){if(existsSync(join(root,'reviews',name,'retired-unobserved.json'))){const retired=verifyRetiredMusicReview(root,name);check(name===input.reopen_of?.review_id||musicReviewReopenedBy(root,name).length>0||listeningModelOf(read(join(root,'reviews',name,'intent.json')))!==model||!input.track_ids.some(id=>retired.audio_sha256.includes(manifest.tracks.find(t=>t.id===id)?.sha256)),'Unknown retired observer blocks the same audio; reopen it explicitly with reopen_of after the wait');}}
  const items = map.items.filter((x: any)=>input.track_ids.includes(x.track_id)); check(items.length===input.track_ids.length,'Unknown track');
  const rubric=readMusicRubric(root),reviewerRole=input.reviewer_role??'primary';check(['primary','cross'].includes(reviewerRole),'Invalid reviewer role');
  // v7 plans do not review lyrics (user 2026-10-18): a lyrics-comparison Brief would ask for diction evidence the frozen rubric no longer has.
  const lyricReview=musicRubricReviewsLyrics(rubric.plan.rubric_version);
  check(!input.compare_lyrics||lyricReview,`评分标准${rubric.plan.rubric_version}的模型听审不审歌词：不能提供原词做比对（compare_lyrics必须为false）；歌词只由独立的读音匹配规则检查`);
  const intentItems=items.map((x:any)=>({label:x.label,track_id:x.track_id,sha256:x.sha256,original_sha256:x.original_sha256}));
  const repair=input.repair_from_review_id?musicReviewRepair(root,sha,input.repair_from_review_id):null;
  if(repair){check(repair.intent.mode===input.mode&&repair.intent.reviewer_role===reviewerRole&&listeningModelOf(repair.intent)===model&&repair.intent.compare_lyrics===(input.compare_lyrics===true)&&repair.intent.rubric_sha256===rubric.sha256,'Repair role/mode/rubric changed');check(JSON.stringify(repair.intent.items)===JSON.stringify(intentItems),'Repair audio changed');}
  const dir=join(root,'reviews',input.review_id);
  check(!existsSync(dir),'Review exists, including unknown submission; reconcile original files, never resubmit');
  const track=(x:any)=>manifest.tracks.find(t=>t.id===x.track_id)!,briefMode=input.mode==='brief';
  const descriptions=items.map((x: any)=>({label:x.label,duration_sec:x.duration_sec,...(lyricReview&&track(x).lyrics_acceptance?{lyrics_acceptance:track(x).lyrics_acceptance}:{}),...(track(x).listening_acceptance?{listening_acceptance:track(x).listening_acceptance,acceptance_guidance:lyricReview?'整体连续听感为主，节奏、响度舒适度、动态与情绪起伏都计入whole_song_listening。局部音色、歌词或偏音小瑕疵仍按实际记2及时间窗，不必为整曲通过改成3；不影响完整体验时whole_song_listening可为3。持续机械念唱、明显伪影、严重串词、拖沓或突兀收尾等重大瑕疵必须在对应维度记1，并说明整体影响，不能藏在局部2分中。':'整体连续听感为主，节奏、响度舒适度、动态与情绪起伏都计入whole_song_listening。局部音色或偏音小瑕疵仍按实际记2及时间窗，不必为整曲通过改成3；不影响完整体验时whole_song_listening可为3。持续机械念唱、明显伪影、拖沓或突兀收尾等重大瑕疵必须在对应维度记1，并说明整体影响，不能藏在局部2分中。歌词不在本次评审范围。'}:{}),...(briefMode?{brief:track(x).brief}:{}),...(input.compare_lyrics?{expected_lyrics:track(x).lyrics}:{})}));
  const durations=Object.fromEntries(items.map((x:any)=>[x.label,x.duration_sec]));
  const lineSpecs=new Map<string,LineCheckSpec>(input.mode!=='recheck'&&(rubric.plan as any).line_checks?items.map((x:any)=>[x.label,lineCheckSpec(root,sha,x.track_id)] as [string,LineCheckSpec]):[]);
  let prompt:string,recheck:{reviews:{gemini:string;qwen:string};questions_sha256:string;keys:string[]}|null=null;
  if(input.mode==='recheck'){
    // Questions are recomputed here from the verified blind pair, never taken from the caller: neutral by construction (criteria text + windows only).
    check(isDualListeningPlan(rubric.plan),'Recheck belongs to the frozen dual_model_consensus_v1 protocol');
    const dual=computeDualListening(root,reportSongEvaluation(root),rubric.plan,rubric.sha256,{blind:input.recheck_of});
    check(dual.blind.gemini===input.recheck_of!.gemini&&dual.blind.qwen===input.recheck_of!.qwen,'Recheck must name the verified blind pair (one gemini, one qwen review)');
    check(dual.questions.length>0,'The blind pair has no non-common item; no recheck is needed');
    const pairTracks=read(join(root,'reviews',input.recheck_of!.gemini,'intent.json')).items.map((x:any)=>x.track_id).sort();
    check(JSON.stringify(pairTracks)===JSON.stringify([...input.track_ids].sort()),'Recheck must cover exactly the audio of the blind pair');
    prompt=musicRecheckPrompt(rubric.plan,rubric.sha256,descriptions,dual.questions);
    recheck={reviews:{gemini:input.recheck_of!.gemini,qwen:input.recheck_of!.qwen},questions_sha256:questionsSha256(dual.questions),keys:dual.questions.map((q:any)=>q.key as string)};
  }else{
    prompt=musicReviewPrompt(rubric.plan,rubric.sha256,input.mode,reviewerRole,descriptions)+(input.compare_lyrics?'\n本次为明确提供原歌词的内容复核，不是盲审。原词只是比较对象，不是实际唱出的证据。必须重新完整听音频；heard_lyrics仍只转录实际听到内容，不照抄原词。逐段对比实际音节和语义，在diction的evidence中列出原词、实际听感、时间窗及分类：识别误差/可接受演唱变化/确认错漏添词/无法判定。同音异字、长音和弱读本身不判错；听到明显不同音节或内容才确认错唱，无法区分必须保留不确定。任何确认错漏词都不得给diction三分。记录未写入原稿的重复与唱段，并在structure和development相关维度解释其音乐功能或冗余。':'' );
    prompt+=LISTENING_TIME_FORMAT_SUFFIX;
    if(lineSpecs.size)prompt+=lineCheckInstructions([...lineSpecs].map(([label,spec])=>({label,spec})),input.compare_lyrics===true);
    if(repair)prompt+='\n这是你自己上一份已闭合、格式无效报告的完整音频重新定位复核，不是从零独立抽样。下面只提供你自己的原稿，不含作者解释或另一位评委意见。重新听全曲，重新确定原稿中不成立的时间窗；所有原有分数禁止提高，issue不得变met，cannot_judge/not_applicable不得改为已通过；无法证实的内容应降低或记cannot_judge。不得猜测、截断或机械夹紧时间数字。输出完整标准JSON，不输出补丁。原稿仅用于定位修复，不作为新的观察证据。原稿：\n'+repair.text;
  }
  const extra={...(lineSpecs.size?{line_checks:Object.fromEntries([...lineSpecs].map(([label,spec])=>[label,spec.sha256]))}:{}),...(repair?{repair_of:repair.binding}:{}),...(reopen?{reopen_of:{review_id:input.reopen_of!.review_id,retirement_sha256:reopen.retirement_sha256,reason:input.reopen_of!.reason.trim(),original_provider_outcome:'unknown'}}:{}),...(recheck?{recheck_of:recheck}:{})};
  const observe=(text:string):any=>{
    if(recheck)return parseRecheckReply(text,recheck.keys,durations,rubric.sha256,rubric.plan);
    const observation=parseListeningReply(text,items.map((x:any)=>x.label),durations,input.mode);
    check(observation.schema==='song-listening-review-v2'&&observation.rubric_sha256===rubric.sha256,'Expected current frozen three-tier rubric');
    requireFrozenCreationChecks(observation,(rubric.plan as any).creation_dimensions,input.mode);
    requireLineChecks(observation,lineSpecs);
    return observation;
  };
  return {manifest,sha,map,items,intentItems,rubric,reviewerRole,dir,prompt,extra,observe};
}
export async function listenSongEvaluation(root: string, input: ListeningReviewInput & { omp_cli: string; omp_cli_sha256: string; omp_agent_dir: string; adapterOptions?: any; beforeSubmit?: () => void }) {
  root=resolve(root);
  const {manifest,sha,items,intentItems,rubric,reviewerRole,dir,prompt,extra,observe}=planListeningReview(root,input,'gemini');
  mkdirSync(join(root,'reviews'),{recursive:true});
  check(items.every((x: any)=>readFileSync(x.path).length<=NATIVE_AUDIO_MAX_SOURCE_BYTES),'Audio exceeds native full-audio capacity');
  mkdirSync(dir);
  if (!input.adapterOptions) throw new Error('Explicit review adapter authorization is required');
  const options = { ...input.adapterOptions, receiptDir: join(dir,'wire'), timeoutMs: input.adapterOptions.timeoutMs ?? 600000 };
  const adapter = new LocalOmpAgentAdapter(options), session=await adapter.createSession(manifest.project_id,'??????');
  const intent={schema:'song-listening-intent-v2',manifest_sha256:sha,rubric_sha256:rubric.sha256,reviewer_role:reviewerRole,review_id:input.review_id,mode:input.mode,compare_lyrics:input.compare_lyrics===true,session_id:session.session_id,items:intentItems,prompt_sha256:hash(prompt),created_at:new Date().toISOString(),retry_on_unknown:false,...extra};
  save(join(dir,'intent.json'),intent);
  writeFileSync(join(dir,'prompt.txt'),prompt,{flag:'wx'});
  try {
    input.beforeSubmit?.();
    const response=await adapter.step({sessionId:session.session_id,projectId:manifest.project_id,input:{text:prompt,context:{professional_role:'独立音乐制作听审员',sop_native_audio:true},attachments:items.map((x:any)=>({material_id:x.label,mime:'audio/wav',bytes_base64:readFileSync(x.path).toString('base64'),sha256:x.sha256,source_sha256:x.sha256,representation:'source_audio' as const}))}});
    const actual=adapter.getSession(session.session_id)!, receipt=actual.messages.at(-1)!.metadata.local_omp_process_receipt as any;
    save(join(dir,'session.json'),actual); writeFileSync(join(dir,'reply.txt'),response.reply_text,{flag:'wx'});
    check(verifyNativeAudioReceiptBundle(receipt,receipt.audio_observations),'Native audio wire proof invalid');
    const observation=observe(response.reply_text);
    verifyMusicRepairObservation(root,sha,intent,observation);
    const result={schema:'song-listening-result-v1',manifest_sha256:sha,mode:input.mode,compare_lyrics:input.compare_lyrics===true,reviewer_kind:'audio_model',human_preference:false,calibrated:false,session_sha256:hash(readFileSync(join(dir,'session.json'))),reply_sha256:hash(response.reply_text),observation};
    save(join(dir,'result.json'),result); return {review_id:input.review_id,status:'observed',observation};
  } catch(e) { save(join(dir,'error.json'),{error:String(e),status:existsSync(join(dir,'reply.txt'))?'response_requires_reconcile':existsSync(join(dir,'wire',`${hash(session.session_id)}.json`))?'unresolved':'not_submitted',retry:false}); throw e; }
}
/** The local gateway's whole-audio reviewer (OmniGatewayReviewer.reviewAudio); injected so tests and the CLI choose the transport. */
export type GatewayAudioReviewer={reviewAudio(input:{text:string;audio:Buffer;mime:'audio/wav';materialId:string},hooks:{beforeUpload:()=>void;beforeRequest:(info:{request_sha256:string;hashed_body?:string;oss_url?:string|null})=>void;onResponse:(info:{status:number;request_id:string|null;request_sha256:string;response_sha256:string;raw_response:string})=>void},opts?:{timeoutMs?:number}):Promise<{value:unknown;proof:any;raw_response:string;raw_bytes?:Buffer}>};
/** Qwen counterpart of listenSongEvaluation (dual_model_consensus_v1): the identical prompt text (role cross), the same listening-map audio bytes as
 * audio/wav through the local gateway, the same parse/validation. Intent and prompt are written before the call; the request, the response and the
 * proof are recorded as they happen, so a call without a recorded response is an unknown outcome (reconciled, never resubmitted). */
export async function listenSongEvaluationQwen(root:string,input:ListeningReviewInput&{reviewer:GatewayAudioReviewer;timeout_ms?:number;beforeSubmit?:()=>void}){
  root=resolve(root);
  check(input?.reviewer&&typeof input.reviewer.reviewAudio==='function','Gateway audio reviewer missing');
  const {sha,map,items,intentItems,rubric,reviewerRole,dir,prompt,extra,observe}=planListeningReview(root,input,'qwen');
  check(items.length===1,'The gateway audio review takes exactly one track per request');
  check(input.timeout_ms===undefined||Number.isFinite(input.timeout_ms)&&input.timeout_ms>0,'Invalid gateway timeout');
  const audio=readFileSync(items[0].path);check(hash(audio)===items[0].sha256,'Listening audio changed');
  mkdirSync(join(dir,'gateway'),{recursive:true});const at=(name:string)=>join(dir,name);
  const intent={schema:'song-listening-intent-v2',manifest_sha256:sha,rubric_sha256:rubric.sha256,reviewer_role:reviewerRole,review_id:input.review_id,mode:input.mode,compare_lyrics:input.compare_lyrics===true,
    model:QWEN_LISTENING_MODEL,reviewer_kind:'audio_model',transport:GATEWAY_LISTENING_TRANSPORT,wire_text:'professional_role_prefixed',items:intentItems,prompt_sha256:hash(prompt),created_at:new Date().toISOString(),retry_on_unknown:false,...extra};
  save(at('intent.json'),intent);writeFileSync(at('prompt.txt'),prompt,{flag:'wx'});
  const hooks={
    beforeUpload:()=>{input.beforeSubmit?.();save(at(GATEWAY_FILES.upload),{schema:'music-gateway-upload-v1',review_id:input.review_id,audio_sha256:items[0].sha256,bytes:audio.length,started_at:new Date().toISOString()});},
    // hashed_body + oss_url: the exact text the reviewer hashed (with the temp-OSS url, which exists nowhere else), so the request hash stays recomputable (verifyGatewayRequestWire).
    beforeRequest:(info:{request_sha256:string;hashed_body?:string;oss_url?:string|null})=>{input.beforeSubmit?.();save(at(GATEWAY_FILES.request),{schema:'music-gateway-request-v1',review_id:input.review_id,request_sha256:info.request_sha256,
      ...(typeof info.hashed_body==='string'?{hashed_body:info.hashed_body,oss_url:info.oss_url??null}:{}),owner_pid:process.pid,started_at:new Date().toISOString()});},
    onResponse:(info:{status:number;request_id:string|null;request_sha256:string;response_sha256:string;raw_response:string})=>save(at(GATEWAY_FILES.response),{schema:'music-gateway-response-v1',review_id:input.review_id,request_sha256:info.request_sha256,status:info.status,request_id:info.request_id,response_sha256:info.response_sha256,raw_response:info.raw_response,received_at:new Date().toISOString()})};
  let out:{value:unknown;proof:any;raw_response:string;raw_bytes?:Buffer};
  try{out=await input.reviewer.reviewAudio({text:LISTENING_PROFESSIONAL_PREFIX+prompt,audio,mime:'audio/wav',materialId:items[0].label},hooks,{timeoutMs:input.timeout_ms??900000});}
  catch(e){save(at('error.json'),{error:String(e),status:existsSync(at(GATEWAY_FILES.response))?'response_requires_reconcile':existsSync(at(GATEWAY_FILES.request))?'submission_unknown':'not_submitted',retry:false});throw e;}
  try{
    save(at(GATEWAY_FILES.proof),out.proof);
    // The full reply (sha = proof.response_sha256) next to the bounded receipt copy, so a long reply stays bound in full.
    const reply=gatewayReplyText(saveGatewayRawResponse(dir,out.raw_bytes,out.proof)??out.raw_response,out.value);
    writeFileSync(at('reply.txt'),reply.text,{flag:'wx'});save(at(GATEWAY_FILES.reply),{schema:'music-gateway-reply-v1',review_id:input.review_id,source:reply.source,reply_sha256:hash(reply.text)});
    verifyGatewayExchange(dir,intent,map.items);
    const observation=observe(reply.text);
    verifyMusicRepairObservation(root,sha,intent,observation);
    const result={schema:'song-listening-result-v1',manifest_sha256:sha,mode:input.mode,compare_lyrics:input.compare_lyrics===true,reviewer_kind:'audio_model',model:QWEN_LISTENING_MODEL,human_preference:false,calibrated:false,gateway_sha256:gatewayFileHashes(dir),reply_sha256:hash(reply.text),observation};
    save(at('result.json'),result);return {review_id:input.review_id,status:'observed',observation};
  }catch(e){if(!existsSync(at('error.json')))save(at('error.json'),{error:String(e),status:'response_requires_reconcile',retry:false});throw e;}
}
const gatewayFileHashes=(dir:string)=>Object.fromEntries((['request','response','proof','reply',...(existsSync(join(dir,GATEWAY_FILES.response_raw))?['response_raw'] as const:[])] as const).map(k=>[k,hash(readFileSync(join(dir,GATEWAY_FILES[k])))]));
/** Gateway closure files in canonical order (only those that exist). */
const gatewayClosureNames=(dir:string)=>['intent.json','prompt.txt','error.json',...[GATEWAY_FILES.upload,GATEWAY_FILES.request,GATEWAY_FILES.response,GATEWAY_FILES.response_raw,GATEWAY_FILES.proof,GATEWAY_FILES.reply,'reply.txt'].filter(n=>existsSync(join(dir,n)))];
/** A completed Qwen exchange, verified by its gateway proof; plus the same prompt mode/role/rubric binding Gemini reviews carry. */
function completedGatewayReview(root:string,sha:string,dir:string,intent:any){
  check(intent.manifest_sha256===sha,'Review is not a verified completed response');
  const map=listeningMap(root,sha),{prompt,text}=verifyGatewayExchange(dir,intent,map.items);
  check(['blind','brief','pair','recheck'].includes(intent.mode)&&prompt.includes(`\n本次模式：${intent.mode}。`),'Review mode changed');
  const lyricComparison=prompt.includes('\n本次为明确提供原歌词的内容复核，不是盲审。');check(lyricComparison===(intent.compare_lyrics===true)&&(!lyricComparison||intent.mode==='brief'),'Lyric comparison disclosure changed');
  check(['primary','cross'].includes(intent.reviewer_role)&&(intent.mode==='recheck'||prompt.includes(`评审角色：${intent.reviewer_role}。`)),'Reviewer role changed');
  check(readMusicRubric(root).sha256===intent.rubric_sha256&&prompt.includes(intent.rubric_sha256),'Review rubric binding changed');
  return {map,text};
}
function recheckObservation(root:string,intent:any,text:string,map:any){
  check(intent.recheck_of&&Array.isArray(intent.recheck_of.keys)&&intent.recheck_of.keys.length>0,'Recheck intent lost its questions');
  return parseRecheckReply(text,intent.recheck_of.keys,Object.fromEntries(intent.items.map((i:any)=>[i.label,map.items.find((x:any)=>x.label===i.label)?.duration_sec])),intent.rubric_sha256,readMusicRubric(root).plan);
}
/** Gateway replies carry the same content checks as listen(), including the frozen rubric identity. */
function gatewayObservation(root:string,sha:string,intent:any,text:string,map:any){
  const observation=validReviewObservation(root,sha,intent,text,map);
  if(intent.mode!=='recheck')check(observation.schema==='song-listening-review-v2'&&observation.rubric_sha256===intent.rubric_sha256,'Expected current frozen three-tier rubric');
  return observation;
}
function gatewayInvalidRecord(root:string,sha:string,dir:string,intent:any){
  check(!existsSync(join(dir,'result.json'))&&existsSync(join(dir,'error.json'))&&existsSync(join(dir,GATEWAY_FILES.response)),'Cannot close an accepted, still-running or unanswered review as invalid');
  let validationError='';
  if(existsSync(join(dir,GATEWAY_FILES.proof))&&existsSync(join(dir,'reply.txt'))&&existsSync(join(dir,GATEWAY_FILES.reply))){
    try{const {map,text}=completedGatewayReview(root,sha,dir,intent);gatewayObservation(root,sha,intent,text,map);}catch(error){validationError=String(error);}
    check(validationError.length>0,'The reply is valid; reconcile it as observed instead');
  }else validationError=`网关回复不可用（没有音频证明或回复）：${String(read(join(dir,'error.json')).error??'').slice(0,2000)}`;
  return {schema:'song-completed-invalid-review-v1',state:'completed_invalid',review_id:intent.review_id,manifest_sha256:sha,closure:Object.fromEntries(gatewayClosureNames(dir).map(name=>[name,hash(readFileSync(join(dir,name)))])),validation_error:validationError,accepted_observation:false,can_start_new_explicit_attempt:true,model_calls:0,original_reply_unchanged:true};
}
/** A gateway call answered with a non-2xx status: closed, known, no review; a new explicit attempt may follow. */
function completedGatewayError(root:string,sha:string,dir:string,intent:any){
  check(intent.manifest_sha256===sha&&!existsSync(join(dir,'result.json'))&&existsSync(join(dir,'error.json')),'Gateway error closure needs the original error record');
  const response=read(join(dir,GATEWAY_FILES.response)),request=read(join(dir,GATEWAY_FILES.request));
  check(response.schema==='music-gateway-response-v1'&&request.schema==='music-gateway-request-v1'&&response.request_sha256===request.request_sha256&&Number.isInteger(response.status)&&(response.status<200||response.status>=300),'Not a closed gateway error response');
  return {schema:'music-completed-gateway-error-v1',state:'completed_gateway_error',review_id:intent.review_id,manifest_sha256:sha,http_status:response.status,error_message:String(read(join(dir,'error.json')).error??'').slice(0,2000),
    closure:Object.fromEntries(gatewayClosureNames(dir).map(name=>[name,hash(readFileSync(join(dir,name)))])),valid_review:false,can_start_new_explicit_attempt:true,model_calls:0,upstream_execution_or_cost_not_inferred:true};
}
function reconcileGatewayReview(root:string,sha:string,dir:string,intent:any){
  const reviewId=intent.review_id,keep=(file:string,record:any)=>{if(existsSync(file))check(JSON.stringify(read(file))===JSON.stringify(record),'Stored closure changed');else save(file,record);return record;};
  if(!existsSync(join(dir,GATEWAY_FILES.request)))return keep(join(dir,'reconciliation.json'),{schema:'song-review-reconciliation-v1',state:'not_submitted',review_id:reviewId,reason:'网关请求记录不存在：调用在发出请求前失败（输入校验或上传），原错误保留。',can_start_new_explicit_attempt:true});
  if(!existsSync(join(dir,GATEWAY_FILES.response)))return {review_id:reviewId,state:'submission_unknown',can_start_new_explicit_attempt:false,model_calls:0,reason:'网关请求已发出但没有响应记录：提供方结果未知，绝不自动重提；原进程结束后可按退役规则（reconcile retire_unobserved）处理。'};
  const response=read(join(dir,GATEWAY_FILES.response));
  if(!(Number.isInteger(response.status)&&response.status>=200&&response.status<300))return keep(join(dir,'completed-gateway-error.json'),completedGatewayError(root,sha,dir,intent));
  const invalidPath=join(dir,'completed-invalid.json');let observation:any,text='';
  try{const done=completedGatewayReview(root,sha,dir,intent);text=done.text;observation=gatewayObservation(root,sha,intent,text,done.map);}
  catch{if(existsSync(invalidPath))return closedInvalidReview(root,sha,dir).closed;const closed=gatewayInvalidRecord(root,sha,dir,intent);save(invalidPath,closed);return closed;}
  const prior=existsSync(invalidPath)?closedInvalidReview(root,sha,dir):null,revalidated=prior?{completed_invalid_sha256:prior.closure_sha256,prior_validation_error:prior.closed.validation_error,original_reply_unchanged:true}:null;
  if(!existsSync(join(dir,'result.json')))save(join(dir,'result.json'),{schema:'song-listening-result-v1',manifest_sha256:sha,mode:intent.mode,compare_lyrics:intent.compare_lyrics===true,reviewer_kind:'audio_model',model:QWEN_LISTENING_MODEL,human_preference:false,calibrated:false,gateway_sha256:gatewayFileHashes(dir),reply_sha256:hash(text),observation,...(revalidated?{revalidated_from_invalid:revalidated}:{})});
  return {review_id:reviewId,state:'observed',can_start_new_explicit_attempt:false,model_calls:0,reason:'Rebuilt from the verified original gateway response; no model re-submission.',...(revalidated?{revalidated_from_invalid:revalidated}:{})};
}
/** Reconcile persisted evidence only. This command never makes a provider request. */
function completedReview(root:string,sha:string,dir:string,intent:any){
  const receipt=read(join(dir,'wire',`${hash(intent.session_id)}.json`));
  check(receipt.status==='verified'&&intent.manifest_sha256===sha,'Review is not a verified completed response');
  const session=read(join(dir,'session.json')),actual=session.messages.at(-1)?.metadata?.local_omp_process_receipt,map=listeningMap(root,sha);
  verifyReviewText(dir,intent,session);
  check(session.session_id===intent.session_id&&JSON.stringify(receipt)===JSON.stringify(actual)&&verifyNativeAudioReceiptBundle(actual,actual.audio_observations),'Completed review receipt mismatch');
  check(intent.items.length===actual.audio_observations.length,'Completed review audio count mismatch');
  for(const item of intent.items){const mapped=map.items.find((x:any)=>x.label===item.label),observed=actual.audio_observations.find((x:any)=>x.material_id===item.label);check(mapped?.track_id===item.track_id&&mapped?.sha256===item.sha256&&mapped?.original_sha256===item.original_sha256&&observed?.source_sha256===item.sha256,'Completed review audio binding mismatch');}
  return {session,receipt,map,text:readFileSync(join(dir,'reply.txt'),'utf8')};
}
function validReviewObservation(root:string,sha:string,intent:any,text:string,map:any){
  if(intent.mode==='recheck')return recheckObservation(root,intent,text,map);
  const observation=parseListeningReply(text,intent.items.map((x:any)=>x.label),Object.fromEntries(map.items.map((x:any)=>[x.label,x.duration_sec])),intent.mode);
  if(existsSync(join(root,'quality-plan-v2.json'))){const plan=readMusicRubric(root).plan;requireFrozenCreationChecks(observation,plan.creation_dimensions,intent.mode);requireLineChecks(observation,intentLineCheckSpecs(root,sha,intent,plan));}
  verifyMusicRepairObservation(root,sha,intent,observation);return observation;
}
function invalidReviewRecord(root:string,sha:string,dir:string,intent:any){
  if(listeningModelOf(intent)==='qwen')return gatewayInvalidRecord(root,sha,dir,intent);
  check(!existsSync(join(dir,'result.json'))&&existsSync(join(dir,'error.json')),'Cannot close an accepted or still-running review as invalid');
  const {map,text}=completedReview(root,sha,dir,intent);let validationError='';
  try{validReviewObservation(root,sha,intent,text,map);}
  catch(error){validationError=String(error);}
  check(validationError.length>0,'The reply is valid; reconcile it as observed instead');
  const closure=Object.fromEntries(['intent.json','session.json','reply.txt','prompt.txt','error.json',`wire/${hash(intent.session_id)}.json`].map(name=>[name,hash(readFileSync(join(dir,name)))]));
  return {schema:'song-completed-invalid-review-v1',state:'completed_invalid',review_id:intent.review_id,manifest_sha256:sha,closure,validation_error:validationError,accepted_observation:false,can_start_new_explicit_attempt:true,model_calls:0,original_reply_unchanged:true};
}
/** A stored invalid closure is verified by its file hashes, not by re-running the
 * current validator: validator fixes must not crash reports or silently flip verdicts.
 * A reply the current validator accepts is surfaced for explicit reconcile. */
function closedInvalidReview(root:string,sha:string,dir:string){
  const path=join(dir,'completed-invalid.json'),closed=read(path),intent=read(join(dir,'intent.json')),gateway=listeningModelOf(intent)==='qwen';
  const names=gateway?gatewayClosureNames(dir):['intent.json','session.json','reply.txt','prompt.txt','error.json',`wire/${hash(intent.session_id)}.json`];
  check(closed.schema==='song-completed-invalid-review-v1'&&closed.state==='completed_invalid'&&closed.manifest_sha256===sha&&closed.review_id===intent.review_id&&typeof closed.validation_error==='string'&&closed.validation_error.length>0&&closed.accepted_observation===false&&closed.can_start_new_explicit_attempt===true&&closed.model_calls===0&&closed.original_reply_unchanged===true
    &&JSON.stringify(Object.keys(closed.closure))===JSON.stringify(names)&&names.every(name=>existsSync(join(dir,name))&&hash(readFileSync(join(dir,name)))===closed.closure[name]),'Completed-invalid review evidence changed');
  let revalidates=false;
  if(gateway){try{const {map,text}=completedGatewayReview(root,sha,dir,intent);gatewayObservation(root,sha,intent,text,map);revalidates=true;}catch{}}
  else{const {map,text}=completedReview(root,sha,dir,intent);try{validReviewObservation(root,sha,intent,text,map);revalidates=true;}catch{}}
  return {closed,closure_sha256:hash(readFileSync(path)),revalidates};
}
export function reconcileSongReview(root: string, reviewId: string) {
  check(id(reviewId),'Invalid review id'); const {sha}=load(root),dir=join(root,'reviews',reviewId),intent=read(join(dir,'intent.json'));
  check(intent.manifest_sha256===sha,'Intent manifest mismatch');
  check(existsSync(join(dir,'error.json')) || existsSync(join(dir,'result.json')), 'Review may still be running');
  if(listeningModelOf(intent)==='qwen')return reconcileGatewayReview(root,sha,dir,intent);
  const processPath=join(dir,'wire',`${hash(intent.session_id)}.json`);
  if(!existsSync(processPath)) {
    const result={schema:'song-review-reconciliation-v1',state:'not_submitted',review_id:reviewId,reason:'Adapter process intent absent; adapter writes it synchronously before spawning OMP. Original error retained.',can_start_new_explicit_attempt:true};
    save(join(dir,'reconciliation.json'),result);return result;
  }
  const receipt=read(processPath);
  if(receipt.status==='submission_unknown'&&receipt.exit_code===0&&receipt.execution_diagnostic?.terminal_close_observed===true){const closed=completedMusicNativeError(root,reviewId),file=join(dir,'completed-native-error.json');if(existsSync(file))check(JSON.stringify(read(file))===JSON.stringify(closed),'Native error closure changed');else save(file,closed);return closed;}
  if(receipt.status==='verified' && existsSync(join(dir,'session.json')) && existsSync(join(dir,'reply.txt'))) {
    const session=read(join(dir,'session.json')),actual=session.messages.at(-1)?.metadata?.local_omp_process_receipt,map=listeningMap(root,sha);
    verifyReviewText(dir,intent,session);
    check(session.session_id===intent.session_id && JSON.stringify(receipt)===JSON.stringify(actual) && verifyNativeAudioReceiptBundle(actual,actual.audio_observations),'Reconciliation receipt mismatch');
    check(intent.items.length===actual.audio_observations.length,'Reconciliation audio count mismatch');
    for(const item of intent.items){const mapped=map.items.find((x:any)=>x.label===item.label),observed=actual.audio_observations.find((x:any)=>x.material_id===item.label);check(mapped?.track_id===item.track_id&&mapped?.sha256===item.sha256&&mapped?.original_sha256===item.original_sha256&&observed?.source_sha256===item.sha256,'Reconciliation audio binding mismatch');}
    const text=readFileSync(join(dir,'reply.txt'),'utf8'),invalidPath=join(dir,'completed-invalid.json');let observation:any;
    try{observation=validReviewObservation(root,sha,intent,text,map);}
    catch(error){if(existsSync(invalidPath))return closedInvalidReview(root,sha,dir).closed;const closed=invalidReviewRecord(root,sha,dir,intent);save(invalidPath,closed);return closed;}
    // The current validator accepts a reply an earlier validator closed as invalid:
    // keep the closure file and record the revalidation explicitly in the result.
    const prior=existsSync(invalidPath)?closedInvalidReview(root,sha,dir):null,revalidated=prior?{completed_invalid_sha256:prior.closure_sha256,prior_validation_error:prior.closed.validation_error,original_reply_unchanged:true}:null;
    if(!existsSync(join(dir,'result.json')))save(join(dir,'result.json'),{schema:'song-listening-result-v1',manifest_sha256:sha,mode:intent.mode,compare_lyrics:intent.compare_lyrics===true,reviewer_kind:'audio_model',human_preference:false,calibrated:false,session_sha256:hash(readFileSync(join(dir,'session.json'))),reply_sha256:hash(text),observation,...(revalidated?{revalidated_from_invalid:revalidated}:{})});
    return {review_id:reviewId,state:'observed',can_start_new_explicit_attempt:false,model_calls:0,reason:'Rebuilt from verified original response; no model re-submission.',...(revalidated?{revalidated_from_invalid:revalidated}:{})};
  }
  return {review_id:reviewId,state:receipt.status,can_start_new_explicit_attempt:false,reason:'Provider submission evidence exists; inspect original turn. No automatic replay.'};
}
/** Read-only evidence report. Model text is never a release certificate. */
export function reportSongEvaluation(root: string) {
  root=resolve(root);
  const {manifest,sha}=load(root),qc=qcFor(root,sha),map=existsSync(join(root,'listening-map.private.json'))?listeningMap(root,sha):null;
  const reviews:any[]=[]; const unresolved:any[]=[];const failed_reviews:any[]=[];const rechecks:any[]=[];
  for(const name of existsSync(join(root,'reviews'))?readdirSync(join(root,'reviews')):[]) {
    const dir=join(root,'reviews',name); if(!existsSync(join(dir,'result.json'))) {if(existsSync(join(dir,'completed-native-error.json'))){const closed=completedMusicNativeError(root,name);check(JSON.stringify(read(join(dir,'completed-native-error.json')))===JSON.stringify(closed),'Native error closure changed');failed_reviews.push(closed);continue;} if(existsSync(join(dir,'retired-unobserved.json'))){const retired=verifyRetiredMusicReview(root,name),reopen=musicReviewReopenEligibility(root,name);unresolved.push({review_id:name,state:'provider_outcome_unknown',local_attempt_state:retired.local_attempt_state,can_start_new_explicit_attempt:reopen.eligible,reopened_by:reopen.reopened_by,reopen_eligible_at:reopen.eligible_at,distinct_revision_may_proceed:true,closure_sha256:hash(readFileSync(join(dir,'retired-unobserved.json')))});continue;}if(existsSync(join(dir,'completed-gateway-error.json'))){const closed=completedGatewayError(root,sha,dir,read(join(dir,'intent.json')));check(JSON.stringify(read(join(dir,'completed-gateway-error.json')))===JSON.stringify(closed),'Gateway error closure changed');failed_reviews.push(closed);continue;}if(existsSync(join(dir,'completed-invalid.json'))){const {closed,revalidates}=closedInvalidReview(root,sha,dir);failed_reviews.push(revalidates?{...closed,revalidation_available:'当前校验器接受同一原回复；运行reconcile显式登记，原闭合文件保留'}:closed);continue;}const reconciled=existsSync(join(dir,'reconciliation.json'))?read(join(dir,'reconciliation.json')):null,submitted=(i:any)=>existsSync(listeningModelOf(i)==='qwen'?join(dir,GATEWAY_FILES.request):join(dir,'wire',`${hash(i.session_id)}.json`));unresolved.push({review_id:name,state:reconciled?.state==='not_submitted'&&!submitted(read(join(dir,'intent.json')))?'not_submitted':'pending_or_unresolved'});continue; }
    const result=read(join(dir,'result.json')),intent=read(join(dir,'intent.json')),model=listeningModelOf(intent);
    if(model==='qwen'){
      // Qwen reviews are verified by their gateway proof (audio sha = intent item sha, recorded request/response sha, accepted returned_model).
      const {text}=completedGatewayReview(root,sha,dir,intent);
      check(result.manifest_sha256===sha&&result.model===QWEN_LISTENING_MODEL&&hash(text)===result.reply_sha256&&JSON.stringify(result.gateway_sha256)===JSON.stringify(gatewayFileHashes(dir)),'Review binding changed');
    }else{
    const session=read(join(dir,'session.json')),receipt=session.messages.at(-1)?.metadata?.local_omp_process_receipt;
    verifyReviewText(dir,intent,session);
    check(result.manifest_sha256===sha && intent.manifest_sha256===sha && intent.session_id===session.session_id && hash(readFileSync(join(dir,'session.json')))===result.session_sha256 && hash(readFileSync(join(dir,'reply.txt')))===result.reply_sha256,'Review binding changed');
    check(verifyNativeAudioReceiptBundle(receipt,receipt?.audio_observations??[]) && receipt.audio_observations.length===intent.items.length,'Unverified audio review');
    for(const item of intent.items) { const mapped=map?.items.find((x:any)=>x.label===item.label); const observed=receipt.audio_observations.find((x:any)=>x.material_id===item.label); check(mapped && mapped.track_id===item.track_id && mapped.sha256===item.sha256 && mapped.original_sha256===item.original_sha256 && observed?.source_sha256===item.sha256,'Review audio mismatch'); }
    }
    const replyText=readFileSync(join(dir,'reply.txt'),'utf8'),observation=intent.mode==='recheck'?recheckObservation(root,intent,replyText,map):parseListeningReply(replyText,intent.items.map((x:any)=>x.label),Object.fromEntries(map.items.map((x:any)=>[x.label,x.duration_sec])),intent.mode);
    check(JSON.stringify(observation)===JSON.stringify(result.observation),'Observation differs from actual reply');
    verifyMusicRepairObservation(root,sha,intent,observation);
    if(intent.mode!=='recheck'&&existsSync(join(root,'quality-plan-v2.json'))){const plan=readMusicRubric(root).plan;requireFrozenCreationChecks(observation,plan.creation_dimensions,intent.mode);requireLineChecks(observation,intentLineCheckSpecs(root,sha,intent,plan));}
    const prior=existsSync(join(dir,'completed-invalid.json'))?closedInvalidReview(root,sha,dir):null;
    check(!prior||!result.revalidated_from_invalid||result.revalidated_from_invalid.completed_invalid_sha256===prior.closure_sha256,'Revalidation binding changed');
    const revalidated=prior?result.revalidated_from_invalid??{completed_invalid_sha256:prior.closure_sha256,prior_validation_error:prior.closed.validation_error,recorded_in_result:false}:null;
    // A recheck answers neutral questions, it is not a song review: listed separately, read only by the dual-model consensus.
    if(intent.mode==='recheck'){rechecks.push({review_id:name,mode:'recheck',model,reviewer_role:intent.reviewer_role,reviewer_kind:'audio_model',calibrated:false,recheck_of:intent.recheck_of,...(revalidated?{revalidated_from_invalid:revalidated}:{}),observation});continue;}
    // v7 listening does not transcribe lyrics: no auxiliary transcript comparison (v1-v6 reviews keep it unchanged).
    const lyricFreeListening=observation.schema==='song-listening-review-v2'&&!musicRubricReviewsLyrics(observation.rubric_version);
    reviews.push({review_id:name,mode:intent.mode,compare_lyrics:intent.compare_lyrics===true,reviewer_kind:'audio_model',...(model==='qwen'?{model:QWEN_LISTENING_MODEL,transport:GATEWAY_LISTENING_TRANSPORT}:{}),calibrated:false,...(intent.repair_of?{repair_of:intent.repair_of}:{}),...(revalidated?{revalidated_from_invalid:revalidated}:{}),observation,tracks:intent.items.map((item:any)=>{const track=manifest.tracks.find(t=>t.id===item.track_id)!;const heard=observation.tracks.find((t:any)=>t.label===item.label).heard_lyrics;return {track_id:item.track_id,label:item.label,lyrics_auxiliary:lyricFreeListening?null:compareLyrics({document_id:'evaluation-lyrics',revision:1,language:'Chinese',origin:'authored',sections:[{section_id:'full',label:'Full',lines:track.lyrics.split(/\r?\n/).filter(Boolean).map((text,i)=>({line_id:`line-${i+1}`,text}))}],source_refs:[]},heard)};})});
  }
  for(const attempt of [...unresolved,...failed_reviews]){
    const dir=join(root,'reviews',attempt.review_id),intent=read(join(dir,'intent.json'));
    const wire=intent.session_id?`wire/${hash(intent.session_id)}.audio`:null;
    const requestPath=existsSync(join(dir,GATEWAY_FILES.request))?join(dir,GATEWAY_FILES.request):wire?join(dir,`${wire}-request.json`):null,responsePath=existsSync(join(dir,GATEWAY_FILES.response))?join(dir,GATEWAY_FILES.response):wire?join(dir,`${wire}-response.json`):null;
    const request=requestPath&&existsSync(requestPath)?read(requestPath):null,response=responsePath&&existsSync(responsePath)?read(responsePath):null;
    Object.assign(attempt,{track_ids:(intent.items??[]).map((item:any)=>item.track_id),mode:intent.mode,session_id:intent.session_id??null,request_id:response?.request_id??request?.request_id??intent.request_id??null,request_sha256:request?.request_sha256??request?.payload_sha256??null});
  }
  const parent_checks=manifest.tracks.filter(t=>t.parent_sha256).map(t=>{const parent=manifest.tracks.find(p=>p.sha256===t.parent_sha256),a=qc.tracks.find((x:any)=>x.id===t.id),b=parent&&qc.tracks.find((x:any)=>x.id===parent.id);return {track_id:t.id,parent_track_id:parent?.id??null,duration_preserved:a?.status==='measured'&&b?.status==='measured'?a.frames/a.sample_rate===b.frames/b.sample_rate:null,content_identity:'not_inferred_from_equal_duration'};});
  const storeAudit=existsSync(join(root,'store-audit.json'))?read(join(root,'store-audit.json')):null;
  check(!storeAudit||storeAudit.manifest_sha256===sha,'Store audit manifest mismatch');
  const derivative=existsSync(join(root,'derivative-comparison.json'))?read(join(root,'derivative-comparison.json')):null;
  check(!derivative||derivative.manifest_sha256===sha,'Comparison manifest mismatch');
  const disagreements=reviews.flatMap(r=>r.tracks.filter((t:any)=>t.lyrics_auxiliary&&!t.lyrics_auxiliary.exact).map((t:any)=>({review_id:r.review_id,track_id:t.track_id,edit_distance:t.lyrics_auxiliary.edit_distance,edits:t.lyrics_auxiliary.edits,state:'auxiliary_transcription_difference_not_confirmed_singing_error'})));
  const review_states=reviews.flatMap(r=>r.observation.tracks.map((t:any)=>({review_id:r.review_id,label:t.label,state:t.state})));
  // Dual-model protocol only: the consensus over the verified pair (recomputed; a pinned dual-consensus.json must equal it).
  const dualPlan=existsSync(join(root,'quality-plan-v2.json'))&&isDualListeningPlan(read(join(root,'quality-plan-v2.json'))),plan=dualPlan?readMusicRubric(root):null;
  const dual=dualPlan?computeDualListening(root,{manifest_sha256:sha,reviews,rechecks},plan!.plan,plan!.sha256):null,dualSummary=dual?{...dualSummaryRows(dual,plan!.plan),missing:dual.missing,blind:dual.blind,recheck:dual.recheck,brief:dual.brief}:null;
  const result={schema:'song-evaluation-report-v1',manifest_sha256:sha,created_at:new Date().toISOString(),scope:'existing_artifacts_diagnostic',quality:qc.tracks,parent_checks,reviews,...(rechecks.length?{rechecks}:{}),...(dualSummary?{dual_consensus:dualSummary}:{}),unresolved,failed_reviews,review_states,lyric_observation_differences:disagreements,store_audit:storeAudit,derivative_comparison:derivative,
    decision:'diagnostic_only_not_release_approval',human_preference:'not_measured',reference_similarity:'not_measured_without_reference',lyrics_gate:'existing_runtime_gate_remains_authoritative',
    process:{distinct_song_count:new Set(manifest.tracks.map(t=>t.song_id)).size,audio_count:manifest.tracks.length,first_pass_rate:null,budget_success_rate:null,accepted_song_cost:null,edit_hit_rate:null,reason:'既有选定工件存在选择偏差；缺完整尝试/费用/修改实验与真人偏好，不能计算流程成功率或宣称新流程更优。'}};
  // Derived report can be regenerated; all source observations remain immutable.
  writeFileSync(join(root,'report.json'),JSON.stringify(result,null,2));
  const lines=['# 原创歌曲评测报告','',`生成时间：${result.created_at}`, '', '范围：现有工件诊断；不改变选版、歌词门禁或正式定稿。','', '| 音频 | 秒 | LUFS | dBTP | 技术提示 |','|---|---:|---:|---:|---|',...qc.tracks.map((t:any)=>`| ${t.id} | ${t.duration_sec?.toFixed(3)??'未知'} | ${t.loudness?.integrated_lufs??'未知'} | ${t.loudness?.true_peak_dbtp??'未知'} | ${(t.flags??[t.error]).join('；')} |`),'','## 真实音频模型审查','', '以下是完整音频输入后的模型意见，尚未以真人偏好校准。'];
  for(const r of reviews) {const v2=r.observation.schema==='song-listening-review-v2';lines.push('',`### ${r.review_id}（${r.mode}${r.model?`，${r.model}`:''}，${v2?'三档':'历史五分制'}）`);if(r.revalidated_from_invalid)lines.push('',`曾被旧校验器闭合为无效（${r.revalidated_from_invalid.prior_validation_error}），当前校验器接受同一原回复；原闭合文件SHA ${r.revalidated_from_invalid.completed_invalid_sha256}保留。`);for(const t of r.observation.tracks){lines.push('',`**${t.label}**：${t.summary}`,...(v2?musicDimensionsForVersion(r.observation.rubric_version):DIMENSIONS).map(d=>`- ${d}：${t.dimensions[d].score??t.dimensions[d].state??'无法判断'}/${v2?3:5}；${t.dimensions[d].reason}`));if(t.fit)lines.push(`- 创作要求符合度：${t.fit.score}/5；${t.fit.reason}`);for(const issue of t.issues??[])lines.push(`- ${issue.start}–${issue.end} 秒 [${issue.severity}] ${issue.description}`);}if(r.observation.preference)lines.push(`模型比较偏好：${r.observation.preference}（非真人投票）`); }
  lines.push('','## 流程结论','',result.process.reason,`未闭合审查：${unresolved.filter(x=>x.state!=='not_submitted').length}；已确认未提交的历史失败：${unresolved.filter(x=>x.state==='not_submitted').length}。真人听感、参考旋律/声线相似度、可控修改效果尚未测量。`);
  if(dualSummary){lines.push('','## 双模型共识（reviewer-primary + reviewer-secondary）','',`状态：${dualSummary.state}；共同项${dualSummary.counts.common}，复核后一致${dualSummary.counts.consensus}，复核后撤回${dualSummary.counts.withdrawn}，未达成共识${dualSummary.counts.disputed}。${dualSummary.missing.length?`缺：${dualSummary.missing.join('；')}`:''}`);
    for(const r of dualSummary.final_issues)lines.push(`- 最终问题 ${r.label}（${r.key}）：${r.final_tier}；${r.status==='common'?'两模型盲审一致':'复核后一致'}（Gemini ${r.gemini}${r.gemini_recheck?`→${r.gemini_recheck}`:''}，Qwen ${r.qwen}${r.qwen_recheck?`→${r.qwen_recheck}`:''}）`);
    for(const r of dualSummary.disputed)lines.push(`- 未达成共识 ${r.label}（${r.key}）：Gemini ${r.gemini}${r.gemini_recheck?`→${r.gemini_recheck}`:''}，Qwen ${r.qwen}${r.qwen_recheck?`→${r.qwen_recheck}`:''}；交用户听审判断，不是最终结论`);}
  for(const r of failed_reviews)lines.push(r.state==='completed_native_error'?`- ${r.review_id}：原生客户端已闭合错误、没有评审正文；单列completed_native_error，不计有效审查。错误：${r.error_message}。`:r.state==='completed_gateway_error'?`- ${r.review_id}：网关返回HTTP ${r.http_status}，没有评审正文；单列completed_gateway_error，不计有效审查。`:`- ${r.review_id}：真实原回复已返回但校验失败；单列completed_invalid，不计入有效审查、不代表音乐通过。原回复SHA：${r.closure['reply.txt']}。`);
  for(const r of unresolved)lines.push(`- ${r.review_id}：${r.state}；${r.state==='not_submitted'?'已确认未提交':'请求结果尚未闭合，不代表未请求或已通过，不自动重投'}${r.request_id?`；原请求ID：${r.request_id}`:''}${r.request_sha256?`；原请求SHA：${r.request_sha256}`:''}。`);
  if(storeAudit){lines.push('','## 当前平台只读核验','');for(const s of storeAudit.songs){lines.push(`- ${s.song_id}：${s.version_count}个版本（不等于生成次数），历史歌词报告：${s.lyrics?.verdict??'缺少'}，本轮未重跑R2T2。`,`- 平台历史音频审查状态：${s.native_review_status_counts.map((x:any)=>`${x.status}=${x.count}`).join('，')}；与本评测批次的闭合状态分别统计。`);}for(const f of storeAudit.findings)lines.push(`- ${f.track_id} / ${f.code}：${f.detail}`);}
  if(derivative){lines.push('','## 派生音频实测','');for(const p of derivative.pairs)lines.push(`- ${p.parent_id} → ${p.track_id}：拟合恒定增益 ${p.gain_db?.toFixed(3)} dB，去除该增益后相对残差RMS ${p.relative_residual_rms}。${p.interpretation}`);}
  if(disagreements.length){lines.push('','## 辅助歌词差异与不确定性','', '以下字符差异来自真实听审转录，包括括号注释；不等于已确认唱错，不覆盖历史R2T2门禁。');for(const d of disagreements)lines.push(`- ${d.review_id}/${d.track_id}：编辑距离${d.edit_distance}；${d.edits.map((e:any)=>`${e.kind} ${JSON.stringify(e.expected)}→${JSON.stringify(e.observed)}`).join('，')}`);}
  lines.push('','## 评测有效性限制','', dualPlan?'两模型（reviewer-primary、reviewer-secondary）各自盲审，非共同项由两模型中立定向复核；评分未经过真人校准，不能当作独立听众样本。仍不一致的项为未达成共识，交用户听审判断。短歌结构评价不能外推到多段完整长歌。':!reviews.length?`${unresolved.length||failed_reviews.length?'本轮没有已完成且有效的模型听审；已有请求状态见上文。':'本轮未请求模型听审。'}技术测量不代表听感通过，最终决定由真实用户给出。`:'独立会话使用同一模型，评分未经过真人校准，不能当作独立听众样本。短歌结构评价不能外推到多段完整长歌。新旧歌词观察或局部瑕疵判断不一致时，保留分歧并进行有界复核。');
  writeFileSync(join(root,'report.md'),lines.join('\n'));return result;
}

/** dual_model_consensus_v1: aligns the verified blind pair; when it has non-common items and no recheck pair was observed yet, says so (the caller runs
 * the recheck pair); otherwise writes evaluation/dual-consensus.json once (a later call must recompute the identical record). Never calls a model. */
export function writeDualListeningConsensus(root:string,input:{blind?:{gemini:string;qwen:string};recheck?:{gemini:string;qwen:string}|null}={}){
  root=resolve(root);const rubric=readMusicRubric(root);check(isDualListeningPlan(rubric.plan),'The frozen evaluation plan is not dual_model_consensus_v1');
  const dual=computeDualListening(root,reportSongEvaluation(root),rubric.plan,rubric.sha256,{blind:input.blind,recheck:input.recheck});
  if(dual.state==='incomplete')throw Error(`双模型盲审不完整：${dual.missing.join('；')}`);
  const rows=dualSummaryRows(dual,rubric.plan);
  if(dual.state==='recheck_required')return {state:'recheck_required' as const,blind:dual.blind,recheck:dual.recheck,questions:dual.questions.length,missing:dual.missing,counts:rows.counts};
  const path=join(root,'dual-consensus.json');if(!existsSync(path))save(path,dual.record);
  return {state:'complete' as const,path,sha256:hash(readFileSync(path)),blind:dual.blind,recheck:dual.recheck,questions:dual.questions.length,verdict:rows.verdict,counts:rows.counts};
}

/** What a score revision cites from a verified evaluation run (music-score-revision reaches evaluation code only through this module): the files
 * that bind the named review (Gemini session receipt or Qwen gateway records) and, for runs frozen under dual_model_consensus_v1, the consensus
 * of the verified pair for the track. Legacy runs: dual is null and the evidence files are the historical five. */
export function revisionListeningBasis(root:string,report:any,trackId:string,reviewId:string|null){
  root=resolve(root);
  const evidence_files=reviewId?reviewEvidenceFiles(read(join(root,'reviews',reviewId,'intent.json')),join(root,'reviews',reviewId)):[];
  // The raw plan decides first, so a legacy run reads nothing more than before.
  if(!reviewId||!existsSync(join(root,'quality-plan-v2.json'))||!isDualListeningPlan(read(join(root,'quality-plan-v2.json'))))return {evidence_files,dual:null};
  const rubric=readMusicRubric(root),dual=computeDualListening(root,report,rubric.plan,rubric.sha256);
  return {evidence_files,dual:{state:dual.state,blind:dual.blind,brief:dual.brief,recheck:dual.recheck,cells:dual.tracks[trackId]?.cells??null,
    record_sha256:existsSync(join(root,'dual-consensus.json'))?hash(readFileSync(join(root,'dual-consensus.json'))):null}};
}

/** Planned cohort denominator includes failures; unavailable accounting stays null. */
export function benchmarkSongAttempts(input: any) {
  check(input?.schema==='song-benchmark-v1' && Array.isArray(input.tasks) && input.tasks.length>0,'Invalid benchmark');
  check(new Set(input.tasks.map((t:any)=>t.task_id)).size===input.tasks.length,'Duplicate benchmark task');
  let accepted=0,first=0,totalCost=0,totalSeconds=0,costKnown=true,timeKnown=true;const groups:Record<string,any[]>={};
  for(const t of input.tasks){check(id(t.task_id)&&typeof t.workflow==='string'&&Number.isInteger(t.max_attempts)&&t.max_attempts>0&&Array.isArray(t.attempts)&&t.attempts.length<=t.max_attempts,'Invalid budget/task');check(['accepted','failed','pending'].includes(t.outcome),'Invalid outcome');
    check(new Set(t.attempts.map((a:any)=>a.attempt_id)).size===t.attempts.length,'Duplicate attempt');
    for(const a of t.attempts){check(id(a.attempt_id)&&['accepted','rejected','failed','unknown'].includes(a.outcome),'Invalid attempt');check(a.cost===null||Number.isFinite(a.cost)&&a.cost>=0,'Invalid cost');check(a.seconds===null||Number.isFinite(a.seconds)&&a.seconds>=0,'Invalid time');check(typeof a.evidence_path==='string'&&isSha(a.evidence_sha256)&&hash(readFileSync(a.evidence_path))===a.evidence_sha256,'Attempt evidence missing/changed');if(a.cost===null)costKnown=false;else totalCost+=a.cost;if(a.seconds===null)timeKnown=false;else totalSeconds+=a.seconds;}
    check((t.outcome==='accepted')===t.attempts.some((a:any)=>a.outcome==='accepted'),'Task and accepted attempt outcomes disagree');
    if(t.outcome==='accepted')accepted++;if(t.attempts[0]?.outcome==='accepted')first++;(groups[t.workflow]??=[]).push(t);
  }
  return {schema:'song-benchmark-result-v1',evidence_level:'caller_coded_attempt_ledger_with_verified_file_hashes',currency:input.currency??null,planned_tasks:input.tasks.length,accepted_tasks:accepted,pending_tasks:input.tasks.filter((t:any)=>t.outcome==='pending').length,first_pass_rate:first/input.tasks.length,budget_success_rate:accepted/input.tasks.length,total_cost:costKnown?totalCost:null,cost_per_accepted_song:costKnown&&accepted?totalCost/accepted:null,total_attempt_seconds:timeKnown?totalSeconds:null,groups:Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,{tasks:v.length,accepted:v.filter(t=>t.outcome==='accepted').length}])),limitation:'费用与接受标签来自输入账本，文件哈希验证不等于独立审计；缺失费用不按零处理；跨流程胜率需要独立盲评。'};
}
