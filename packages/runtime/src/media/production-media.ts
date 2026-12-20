import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AudioBundleManifest, AudioSliceRequest, checkMVDirectionContext, MediaRelativePath, parseMVDirectionPlan, type MVPlanContext, PackagedProduction, PlatformError, ProductionPackageIndex, ProductionPackageRequest, ReferenceVideoContract } from "@acp/contract";
export { renderPromoVideo } from '../features/video/media/promo-video.ts';
// P5-B local MV engine: reachable through @acp/runtime/production-media (package.json exports are not extended).
export { renderMVAssembly, planAssemblyTimeline, buildAssemblyVideoFilter, buildAssemblyAudioFilter, buildDuckExpression } from '../features/video/media/mv-assembly.ts';
export { analyzeSongForWindows, enumerateWindows, fullSongWindow, parseEbur128Log, rmsEnvelopeDb, vocalActiveSegments, vocalSegmentsInFrames, measureLoudnessSeries, measureVocalEnvelope } from '../features/video/media/mv-window.ts';
export { parseSrt, shiftSubtitles, validateSubtitleRetiming, defaultSubtitleStyle, stripSentencePunctuation, SubtitleError, PLAY_RES, MV_SUBTITLE_HOLD, type SubtitleHold } from '../features/video/media/mv-subtitles.ts';
export { subtitleFontPath } from '../features/video/media/subtitle-fonts.ts';
export { verifyCuts, verifyPcmEqual, verifyPcmEqualOutside, pcmDigest, probeMedia, fullDecode, measureLoudness, resolveCrop, MV_SUBTITLE_MASK_BANDS } from '../features/video/media/mv-verify.ts';
export { pinSyncNetTool, readSyncNetToolConfig, verifySyncNetTool, scoreSyncNet, scoreShotVersion, scoreAssemblySegments, shotSyncNetStatus, syncnetVerdict, syncnetMinTrack, SYNCNET_THRESHOLDS, withFileLock } from '../features/video/media/mv-syncnet.ts';
export { scanAssemblyContent, analyzeContent, contentFindings, measureFrameSeries, CONTENT_SCAN_THRESHOLDS, type ContentScan, type ContentScanPiece } from '../features/video/media/mv-content-scan.ts';

const runFile = promisify(execFile);
function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "修正当前制作契约或素材；保留原任务与输入版本。", 422); }
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export function mediaFileSHA(path: string): string {
  const fd = openSync(path, "r"), hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
  try { for (;;) { const count = readSync(fd, buffer, 0, buffer.length, null); if (!count) break; hash.update(buffer.subarray(0, count)); } return hash.digest("hex"); }
  finally { closeSync(fd); }
}
export function productionFile(root: string, path: string, expectedSHA?: string): string {
  const parsed = MediaRelativePath.safeParse(path); if (!parsed.success) fail("素材路径不可越界");
  const base = realpathSync(root), target = resolve(base, path);
  if (!target.startsWith(base + sep) || !existsSync(target)) fail(`素材不存在或超出job-root：${path}`);
  const actual = realpathSync(target);
  if (!actual.startsWith(base + sep) || !statSync(actual).isFile()) fail(`素材不是根目录内的普通文件：${path}`);
  if (expectedSHA !== undefined && mediaFileSHA(actual) !== expectedSHA) fail(`素材SHA与冻结版本不同：${path}`);
  return actual;
}
function uniqueIDs(items: Array<{ id: string }>): void {
  const ids = new Set<string>(); for (const item of items) { const id = item.id.toLowerCase(); if (ids.has(id)) fail("片段ID不可重复（Windows大小写不敏感）"); ids.add(id); }
}
function claimDirectory(root: string, relativePath: string): string {
  if (!MediaRelativePath.safeParse(relativePath).success) fail("输出目录须相对job-root");
  const base = realpathSync(root), output = resolve(base, relativePath);
  if (!output.startsWith(base + sep) || existsSync(output)) fail("输出目录必须是job-root内的新目录，不覆盖已有版本");
  const parent = dirname(output);
  if (!existsSync(parent) || realpathSync(parent) !== base && !realpathSync(parent).startsWith(base + sep)) fail("输出父目录须存在且处于job-root内");
  mkdirSync(output); return output;
}
function pathIn(root: string, path: string): string { return relative(realpathSync(root), path).replaceAll("\\", "/"); }

export function validateReferenceVideo(root: string, input: unknown) {
  const data = ReferenceVideoContract.parse(input);
  productionFile(root, data.source.asset.reference, data.source.asset.sha256);
  for (const observation of data.source.observations) productionFile(root, observation.reference, observation.sha256);
  return { ok: true, evidence_stage: "structural", observed_media_verified: false, mode: data.mode, segment_count: data.segments.length };
}
/**
 * Validates a director plan by `schema_version`: v1 keeps its original report, v2 adds shot/grid/window facts.
 * `context` (v2 only) carries the run's aspect choice, source lock, SRT cues and measured vocal segments.
 */
export function validateMVDirection(input: unknown, context?: MVPlanContext) {
  const parsed = parseMVDirectionPlan(input);
  if (parsed.version === 1) {
    const data = parsed.plan;
    return { ok: true, evidence_stage: "structural", timing_status: data.timing_status, source_audio_sha256: data.source_audio?.sha256 ?? null, production_segments: data.production_segments.length, creative_sections: data.creative_sections.length, media_review_verified: false };
  }
  const data = parsed.plan;
  if (context) { const issues = checkMVDirectionContext(data, context); if (issues.length) fail(`方案与本次运行记录不一致：${issues.join("；")}`); }
  return { ok: true, evidence_stage: "structural", schema_version: 2 as const, aspect_ratio: data.aspect_ratio, scope: data.window.scope, window_frames: data.window.end_frame - data.window.start_frame,
    source_master_sha256: data.source.master.sha256, shots: data.shots.length, sing_shots: data.shots.filter(shot => shot.performance === "sing").length,
    generation_frames: data.shots.reduce((sum, shot) => sum + shot.deliver.end_frame - shot.deliver.start_frame + shot.handles.head_frames + shot.handles.tail_frames, 0),
    audio_events: data.audio_events.length, context_checked: context !== undefined, media_review_verified: false };
}

type WAV = { offset: number; bytes: number; samples: number; channels: number; rate: number; block: number };
/** Inspect RIFF PCM without loading a full song into memory. RF64 is deliberately rejected. */
export function inspectPCM(path: string): WAV {
  const fd = openSync(path, "r"), size = fstatSync(fd).size;
  const read = (at: number, count: number) => { const buffer = Buffer.alloc(count); if (readSync(fd, buffer, 0, count, at) !== count) fail("PCM文件截断"); return buffer; };
  try {
    const header = read(0, 12);
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE" || header.readUInt32LE(4) + 8 !== size) fail("需要完整RIFF WAV PCM文件");
    let format: { channels: number; rate: number; block: number } | undefined, data: { offset: number; bytes: number } | undefined;
    for (let at = 12; at + 8 <= size;) {
      const chunk = read(at, 8), id = chunk.toString("ascii", 0, 4), count = chunk.readUInt32LE(4), next = at + 8 + count + count % 2;
      if (next > size) fail("WAV chunk越过文件边界");
      if (id === "fmt ") {
        if (format || count < 16) fail("PCM格式chunk无效");
        const fmt = read(at + 8, 16);
        if (fmt.readUInt16LE(0) !== 1 || fmt.readUInt16LE(14) !== 16 || fmt.readUInt16LE(2) !== 2 || fmt.readUInt32LE(4) !== 48000 || fmt.readUInt16LE(12) !== 4 || fmt.readUInt32LE(8) !== 192000) fail("主轨须为48kHz双声道16bit PCM");
        format = { channels: 2, rate: 48000, block: 4 };
      }
      if (id === "data") { if (data || count === 0 || count % 4) fail("PCM数据长度无效"); data = { offset: at + 8, bytes: count }; }
      at = next;
    }
    if (!format || !data) fail("PCM缺少fmt/data");
    return { ...format, ...data, samples: data.bytes / format.block };
  } finally { closeSync(fd); }
}
export async function decodeCanonicalAudio(source: string, target: string) {
  await runFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-i", source, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", target], { timeout: 300000, maxBuffer: 1024 * 1024, windowsHide: true });
  const pcm = inspectPCM(target);
  return { ...pcm, pcm_sha256: hashPCMRange(target, pcm.offset, pcm.bytes) };
}
function hashPCMRange(path: string, offset: number, bytes: number): string {
  const fd = openSync(path, "r"), hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
  try { for (let at = 0; at < bytes;) { const length = Math.min(buffer.length, bytes - at), count = readSync(fd, buffer, 0, length, offset + at); if (count !== length) fail("PCM区间不足"); hash.update(buffer.subarray(0, count)); at += count; } return hash.digest("hex"); }
  finally { closeSync(fd); }
}
function writePCMSlice(source: string, wav: WAV, start: number, end: number, output: string): void {
  const bytes = (end - start) * 4;
  if (bytes + 36 > 0xffffffff) fail("PCM切片超过RIFF容量");
  const header = Buffer.alloc(44); header.write("RIFF"); header.writeUInt32LE(bytes + 36, 4); header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22); header.writeUInt32LE(48000, 24); header.writeUInt32LE(192000, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(bytes, 40);
  const input = openSync(source, "r"), target = openSync(output, "wx"), buffer = Buffer.alloc(1024 * 1024);
  try { writeSync(target, header); for (let at = 0; at < bytes;) { const length = Math.min(buffer.length, bytes - at), count = readSync(input, buffer, 0, length, wav.offset + start * 4 + at); if (count !== length) fail("源PCM切片不足"); let written = 0; while (written < count) written += writeSync(target, buffer, written, count - written); at += count; } }
  finally { closeSync(input); closeSync(target); }
}
export async function prepareAudioBundle(root: string, input: unknown, outputRelative: string) {
  const request = AudioSliceRequest.parse(input); uniqueIDs(request.segments);
  const source = productionFile(root, request.source.path, request.source.sha256);
  const output = claimDirectory(root, outputRelative);
  try {
    const master = join(output, "master.wav");
    const decoded = await decodeCanonicalAudio(source, master);
    if (mediaFileSHA(source) !== request.source.sha256) fail("解码期间源音频发生变化");
    const pcm = decoded; let previous = 0;
    const resolvedSegments = request.segments.map((segment, index) => {
      if (segment.end_sample === null && index !== request.segments.length - 1) fail("只有末段可用null表示完整源结尾");
      return { ...segment, end_sample: segment.end_sample ?? pcm.samples };
    });
    for (const segment of resolvedSegments) { if (segment.start_sample !== previous || segment.end_sample <= segment.start_sample || segment.end_sample > pcm.samples) fail("采样区间须从0连续覆盖主轨，不重叠、漏样本或删尾"); previous = segment.end_sample; }
    if (previous !== pcm.samples) fail(`切片末尾${previous}未覆盖完整主轨${pcm.samples}个样本`);
    const segments = resolvedSegments.map(segment => {
      const path = join(output, `${segment.id}.wav`); writePCMSlice(master, pcm, segment.start_sample, segment.end_sample, path);
      return { ...segment, path: pathIn(root, path), sha256: mediaFileSHA(path), pcm_sha256: hashPCMRange(path, 44, (segment.end_sample - segment.start_sample) * 4) };
    });
    const manifest = AudioBundleManifest.parse({ schema_version: 1, source: request.source, master: { path: pathIn(root, master), sha256: mediaFileSHA(master), pcm_sha256: hashPCMRange(master, pcm.offset, pcm.bytes), sample_rate: 48000, channels: 2, samples: pcm.samples }, segments });
    const report = validateAudioBundle(root, manifest);
    const path = join(output, "audio-bundle.json"); writeFileSync(path, JSON.stringify(manifest, null, 2), { flag: "wx" });
    return { ...report, manifest: pathIn(root, path), manifest_sha256: mediaFileSHA(path) };
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
}
export function validateAudioBundle(root: string, input: unknown) {
  const manifest = AudioBundleManifest.parse(input); uniqueIDs(manifest.segments);
  productionFile(root, manifest.source.path, manifest.source.sha256);
  const master = productionFile(root, manifest.master.path, manifest.master.sha256), pcm = inspectPCM(master);
  if (pcm.samples !== manifest.master.samples || hashPCMRange(master, pcm.offset, pcm.bytes) !== manifest.master.pcm_sha256) fail("冻结主轨样本数或PCM身份不符");
  let previous = 0;
  for (const segment of manifest.segments) {
    if (segment.start_sample !== previous || segment.end_sample <= previous || segment.end_sample > pcm.samples) fail("切片时间轴重叠、漏样本或越界");
    const path = productionFile(root, segment.path, segment.sha256), actual = inspectPCM(path), expectedSamples = segment.end_sample - segment.start_sample;
    const actualSHA = hashPCMRange(path, actual.offset, actual.bytes);
    if (actual.samples !== expectedSamples || actualSHA !== segment.pcm_sha256 || actualSHA !== hashPCMRange(master, pcm.offset + segment.start_sample * 4, expectedSamples * 4)) fail(`切片${segment.id}与冻结主轨区间不一致`);
    previous = segment.end_sample;
  }
  if (previous !== pcm.samples) fail("切片未覆盖完整歌曲尾部");
  return { ok: true, evidence_stage: "pcm_exact", samples: pcm.samples, sample_rate: pcm.rate, channels: pcm.channels, segment_count: manifest.segments.length, duration_seconds: pcm.samples / pcm.rate, pcm_matches_master: true };
}

const secretPattern = /\bsk-(?:proj-)?[a-zA-Z0-9_-]{20,}|\bBearer\s+[a-zA-Z0-9._-]{16,}|["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|authorization|cookie|secret)["']?\s*[:=]\s*["']?[^\s"',}]{4,}/i;
function rejectSecrets(value: unknown): void {
  if (secretPattern.test(JSON.stringify(value))) fail("导出内容包含凭据模式，先移除凭据");
}
type PackageFile = { path: string; sha256: string; bytes: number };

/** Stored ZIP, UTF-8 names, CRC32 and central directory; no external archiver/runtime. */
function zipPackage(root: string, files: PackageFile[], output: string): void {
  const fd = openSync(output, "wx"), central: Buffer[] = []; let position = 0;
  const table = Array.from({ length: 256 }, (_, index) => { let crc = index; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1; return crc >>> 0; });
  const write = (buffer: Buffer) => { let offset = 0; while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset); position += buffer.length; if (position > 0xffffffff) fail("交付包超过ZIP32容量，拆分交付版本"); };
  try {
    if (files.length > 65535) fail("ZIP文件数量超出上限");
    for (const file of files) {
      if (file.bytes > 0xffffffff) fail("ZIP单文件超过容量");
      const name = Buffer.from(file.path), start = position, local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x808, 6); local.writeUInt16LE(33, 12); local.writeUInt16LE(name.length, 26); write(local); write(name);
      const input = openSync(productionFile(root, file.path, file.sha256), "r"), buffer = Buffer.alloc(1024 * 1024), contentHash = createHash("sha256"); let crc = 0xffffffff, count = 0;
      try { for (;;) { const bytes = readSync(input, buffer, 0, buffer.length, null); if (!bytes) break; for (let index = 0; index < bytes; index++) crc = table[(crc ^ buffer[index]!) & 255]! ^ crc >>> 8; contentHash.update(buffer.subarray(0, bytes)); write(buffer.subarray(0, bytes)); count += bytes; } }
      finally { closeSync(input); }
      if (count !== file.bytes || contentHash.digest("hex") !== file.sha256) fail("归档期间文件变化"); crc = (crc ^ 0xffffffff) >>> 0;
      const descriptor = Buffer.alloc(16); descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(count, 8); descriptor.writeUInt32LE(count, 12); write(descriptor);
      const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x808, 8); record.writeUInt16LE(33, 14); record.writeUInt32LE(crc, 16); record.writeUInt32LE(count, 20); record.writeUInt32LE(count, 24); record.writeUInt16LE(name.length, 28); record.writeUInt32LE(start, 42); central.push(Buffer.concat([record, name]));
    }
    const start = position; for (const entry of central) write(entry);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(position - start, 12); end.writeUInt32LE(start, 16); write(end);
  } finally { closeSync(fd); }
}
export function exportProductionPackage(root: string, input: unknown, outputRelative: string) {
  const request = ProductionPackageRequest.parse(input); uniqueIDs(request.segments); rejectSecrets(request);
  const audioPath = productionFile(root, request.audio_bundle.path, request.audio_bundle.sha256);
  const audio = AudioBundleManifest.parse(JSON.parse(readFileSync(audioPath, "utf8"))); validateAudioBundle(root, audio);
  if (request.segments.length !== audio.segments.length || request.segments.some((segment, index) => segment.id !== audio.segments[index]!.id)) fail("交付段顺序须与已核验音频清单一致");
  const output = claimDirectory(root, outputRelative), files: PackageFile[] = [], metadata: unknown[] = [];
  try {
    const capture = (path: string) => files.push({ path: relative(output, path).replaceAll("\\", "/"), bytes: statSync(path).size, sha256: mediaFileSHA(path) });
    const writeJSON = (path: string, value: unknown) => { rejectSecrets(value); writeFileSync(path, JSON.stringify(value, null, 2), { flag: "wx" }); capture(path); };
    const copy = (asset: { path: string; sha256: string }, target: string) => {
      const source = productionFile(root, asset.path, asset.sha256); copyFileSync(source, target, 1); if (mediaFileSHA(target) !== asset.sha256) fail("复制后的内容SHA不一致"); capture(target);
    };
    const extension = (path: string) => { const value = extname(path).toLowerCase(); if (!/^\.[a-z0-9]{1,8}$/.test(value)) fail("导出素材须有可识别的文件扩展名"); return value; };
    mkdirSync(join(output, "audio"));
    const sourceName = `audio/source${extension(audio.source.path)}`;
    copy(audio.source, join(output, sourceName)); copy(audio.master, join(output, "audio/master.wav"));
    const packagedAudio = { ...audio, source: { ...audio.source, path: sourceName }, master: { ...audio.master, path: "audio/master.wav" }, segments: [] as typeof audio.segments };
    for (const [index, segment] of request.segments.entries()) {
      const dir = join(output, segment.id); mkdirSync(dir);
      const pcm = audio.segments[index]!; copy(pcm, join(dir, "Audio-source.wav")); packagedAudio.segments.push({ ...pcm, path: `${segment.id}/Audio-source.wav` });
      const promptSource = productionFile(root, segment.prompt.path, segment.prompt.sha256), prompt = readFileSync(promptSource, "utf8");
      if (!prompt.trim()) fail("最终提示词为空"); rejectSecrets(prompt); copy(segment.prompt, join(dir, "prompt.txt"));
      const counters = { image: 0, video: 0, audio: 0 };
      const refs = segment.references.map(asset => {
        const number = ++counters[asset.kind];
        const label = asset.kind === "image" ? "Picture" : asset.kind === "video" ? "Video" : "Audio";
        const suffix = extension(asset.path);
        const allowed = { image: [".png", ".jpg", ".jpeg", ".webp"], video: [".mp4", ".mov", ".mkv", ".webm"], audio: [".wav", ".mp3", ".flac", ".m4a", ".aac", ".ogg"] };
        if (!allowed[asset.kind].includes(suffix)) fail("参考素材扩展名与输入种类不符");
        const name = `${label}-${number}${suffix}`; copy(asset, join(dir, name));
        return { ...asset, path: `${segment.id}/${name}`, input_label: `${label} ${number}`, sha256: asset.sha256 };
      });
      const copied = (assets: typeof segment.snapshots, category: string) => assets.map((asset, assetIndex) => { const name = `${category}-${assetIndex + 1}${extension(asset.path)}`; if (/\.(?:json|txt|md|ya?ml)$/i.test(asset.path)) rejectSecrets(readFileSync(productionFile(root, asset.path, asset.sha256), "utf8")); copy(asset, join(dir, name)); return { ...asset, path: `${segment.id}/${name}` }; });
      const record = { id: segment.id, start_sample: pcm.start_sample, end_sample: pcm.end_sample, sample_rate: 48000, duration_seconds: (pcm.end_sample - pcm.start_sample) / 48000, source_audio: `${segment.id}/Audio-source.wav`, references: refs, prompt: `${segment.id}/prompt.txt`, workflow: segment.workflow, snapshots: copied(segment.snapshots, "snapshot"), outputs: copied(segment.outputs, "output") };
      writeJSON(join(dir, "parameters.json"), record); metadata.push(record);
    }
    writeJSON(join(output, "audio-bundle.json"), packagedAudio);
    writeJSON(join(output, "production.json"), { schema_version: 1, project_id: request.project_id, revision: request.revision, source_request_sha256: sha(Buffer.from(JSON.stringify(request))), segments: metadata, submission_performed: false, media_review_verified: false });
    const index = { schema_version: 1, project_id: request.project_id, revision: request.revision, files };
    writeFileSync(join(output, "package-index.json"), JSON.stringify(index, null, 2), { flag: "wx" });
    verifyProductionPackage(output);
    const indexFile = { path: "package-index.json", sha256: mediaFileSHA(join(output, "package-index.json")), bytes: statSync(join(output, "package-index.json")).size };
    zipPackage(output, [...files, indexFile], join(output, "delivery.zip"));
    return { ok: true, evidence_stage: "package_integrity", output: pathIn(root, output), zip: pathIn(root, join(output, "delivery.zip")), zip_sha256: mediaFileSHA(join(output, "delivery.zip")), package_index_sha256: indexFile.sha256, segments: request.segments.length, submission_performed: false, media_review_verified: false };
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
}
export function verifyProductionPackage(root: string) {
  const indexPath = productionFile(root, "package-index.json");
  const index = ProductionPackageIndex.parse(JSON.parse(readFileSync(indexPath, "utf8")));
  const paths = new Set<string>();
  for (const file of index.files) {
    if (typeof file.path !== "string" || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || paths.has(file.path.toLowerCase())) fail("交付包文件索引无效或重复");
    paths.add(file.path.toLowerCase());
    const path = productionFile(root, file.path, file.sha256); if (statSync(path).size !== file.bytes) fail("交付包文件长度不符");
  }
  if (!paths.has("audio-bundle.json") || !paths.has("production.json")) fail("交付包缺少制作或音频契约");
  const audio = AudioBundleManifest.parse(JSON.parse(readFileSync(productionFile(root, "audio-bundle.json"), "utf8")));
  validateAudioBundle(root, audio);
  const production = PackagedProduction.parse(JSON.parse(readFileSync(productionFile(root, "production.json"), "utf8"))); rejectSecrets(production);
  if (production.project_id !== index.project_id || production.revision !== index.revision || production.segments.length !== audio.segments.length) fail("交付包项目、版本或段数不符");
  const indexed = new Map(index.files.map(file => [file.path, file]));
  const requireIndexed = (path: string, expectedSHA?: string) => { const file = indexed.get(path); if (!file || expectedSHA !== undefined && file.sha256 !== expectedSHA) fail("交付元数据引用未被完整索引或内容SHA不符"); };
  for (const asset of [audio.source, audio.master, ...audio.segments]) requireIndexed(asset.path, asset.sha256);
  for (const [position, segment] of production.segments.entries()) {
    const pcm = audio.segments[position]!;
    if (segment.id !== pcm.id || segment.start_sample !== pcm.start_sample || segment.end_sample !== pcm.end_sample || segment.source_audio !== pcm.path || Math.abs(segment.duration_seconds - (pcm.end_sample - pcm.start_sample) / 48000) > 1e-9) fail("交付制作段与PCM时间轴不符");
    requireIndexed(segment.prompt); requireIndexed(`${segment.id}/parameters.json`);
    const parameters = JSON.parse(readFileSync(productionFile(root, `${segment.id}/parameters.json`), "utf8"));
    if (JSON.stringify(parameters) !== JSON.stringify(segment)) fail("每段参数文件与制作清单不一致");
    if (!readFileSync(productionFile(root, segment.prompt), "utf8").trim()) fail("交付提示词为空");
    const counters = { image: 0, video: 0, audio: 0 };
    for (const asset of segment.references) {
      const label = asset.kind === "image" ? "Picture" : asset.kind === "video" ? "Video" : "Audio";
      if (asset.input_label !== `${label} ${++counters[asset.kind]}`) fail("交付参考编号与上传顺序不一致");
      requireIndexed(asset.path, asset.sha256);
    }
    for (const asset of [...segment.snapshots, ...segment.outputs]) requireIndexed(asset.path, asset.sha256);
  }
  return { ok: true, evidence_stage: "package_integrity", file_count: index.files.length, media_review_verified: false };
}
