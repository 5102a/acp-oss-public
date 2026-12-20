import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import { MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME, NUMERIC_NPY_MIME, inspectNumericNpy, inspectMusicBundle } from "./music-artifact-validator.ts";
export * from "./music-artifact-validator.ts";
import { inspectFlac } from "./flac-artifact-validator.ts";
export { inspectFlac } from "./flac-artifact-validator.ts";

export const SAFETENSORS_MIME = "application/x-safetensors";
export const MIDI_MIMES = new Set(["audio/midi", "audio/x-midi", "application/x-midi"]);
export const WORKFLOW_FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/tiff": "tiff",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac", "audio/x-flac": "flac", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/mp4": "m4a",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  [SAFETENSORS_MIME]: "safetensors", "audio/midi": "mid", "audio/x-midi": "mid", "application/x-midi": "mid",
  "application/json": "json", "text/plain": "txt", "text/srt": "srt", "text/vtt": "vtt", "text/vnd.abc": "abc",
  [MUSIC_PLAN_BUNDLE_MIME]: "plan.zip", [MUSIC_NATIVE_BUNDLE_MIME]: "native.zip", [NUMERIC_NPY_MIME]: "npy",
};

function invalid(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "使用真实、安全且与声明格式一致的文件；不支持 pickle。", 422);
}
export function safeArtifactFilename(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 240 && !/[\\/:\x00-\x1f\x7f]/.test(value)
    && value !== "." && value !== ".." && !/[. ]$/.test(value) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}
export function safeArtifactSubfolder(value: unknown): value is string {
  return typeof value === "string" && (value === "" || value.split(/[\\/]/).every(safeArtifactFilename));
}
export function validateArtifactLocator(locator: { filename?: string; subfolder?: string; type?: string }): void {
  if (!safeArtifactFilename(locator.filename) || !safeArtifactSubfolder(locator.subfolder ?? "") || !["input", "output", "temp"].includes(locator.type ?? "output")) invalid("产物回执文件路径不合法");
}

/** Parse safetensors data only; never torch.load/unpickle or trust a filename. */
export function inspectSafetensors(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 10) invalid("safetensors 文件头不完整");
  const headerSize = buffer.readBigUInt64LE(0);
  if (headerSize < 2n || headerSize > 16_777_216n || headerSize > BigInt(buffer.length - 8)) invalid("safetensors 文件头长度不合法");
  const headerText = buffer.subarray(8, 8 + Number(headerSize)).toString("utf8");
  if (!headerText.startsWith("{")) invalid("safetensors 文件头不是 JSON 对象");
  let header: Record<string, unknown>;
  try { header = JSON.parse(headerText); } catch { invalid("safetensors 文件头 JSON 损坏"); }
  if (!header || typeof header !== "object" || Array.isArray(header)) invalid("safetensors 文件头结构不合法");
  const sizes: Record<string, number> = { BOOL: 1, U8: 1, I8: 1, F8_E4M3: 1, F8_E5M2: 1, F8_E8M0: 1, I16: 2, U16: 2, F16: 2, BF16: 2, I32: 4, U32: 4, F32: 4, I64: 8, U64: 8, F64: 8 };
  const tensors: Record<string, { dtype: string; shape: number[]; data_offsets: number[] }> = Object.create(null);
  const ranges: Array<[number, number]> = [];
  const dataSize = buffer.length - 8 - Number(headerSize);
  for (const [name, raw] of Object.entries(header)) {
    if (name === "__metadata__") {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.values(raw).some(value => typeof value !== "string")) invalid("safetensors metadata 不合法");
      continue;
    }
    const item = raw as { dtype?: string; shape?: number[]; data_offsets?: number[] };
    if (!item || typeof item !== "object" || !Object.hasOwn(sizes, item.dtype ?? "") || !Array.isArray(item.shape) || item.shape.some(value => !Number.isSafeInteger(value) || value < 0) || !Array.isArray(item.data_offsets) || item.data_offsets.length !== 2 || item.data_offsets.some(value => !Number.isSafeInteger(value) || value < 0)) invalid("safetensors tensor 描述不合法");
    const [start, end] = item.data_offsets as [number, number];
    const length = item.shape.reduce((size, value) => size * BigInt(value), 1n) * BigInt(sizes[item.dtype!]!);
    if (end < start || end > dataSize || BigInt(end - start) !== length) invalid("safetensors tensor 长度与形状不一致");
    tensors[name] = { dtype: item.dtype!, shape: item.shape, data_offsets: item.data_offsets };
    if (end > start) ranges.push([start, end]);
  }
  if (!Object.keys(tensors).length) invalid("safetensors 没有 tensor");
  let offset = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) { if (start !== offset) invalid("safetensors 数据重叠或存在未声明区域"); offset = end; }
  if (offset !== dataSize) invalid("safetensors 数据尾部未声明");
  return { tensors, data_offset: 8 + Number(headerSize), comfy_latent: Object.hasOwn(tensors, "latent_tensor"), format_version_0: Object.hasOwn(tensors, "latent_format_version_0") };
}

export function inspectMidi(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 14 || buffer.toString("ascii", 0, 4) !== "MThd" || buffer.readUInt32BE(4) !== 6) invalid("MIDI 文件头不合法");
  const format = buffer.readUInt16BE(8), tracks = buffer.readUInt16BE(10), division = buffer.readUInt16BE(12);
  if (format > 2 || !tracks || (format === 0 && tracks !== 1) || !division) invalid("MIDI 格式或轨道数量不合法");
  let offset = 14;
  for (let track = 0; track < tracks; track++) {
    if (offset + 8 > buffer.length || buffer.toString("ascii", offset, offset + 4) !== "MTrk") invalid("MIDI 轨道文件头不完整");
    const end = offset + 8 + buffer.readUInt32BE(offset + 4); offset += 8;
    if (end > buffer.length) invalid("MIDI 轨道数据截断");
    const vlq = () => { let value = 0; for (let count = 0; count < 4; count++) { if (offset >= end) invalid("MIDI 时间或事件长度截断"); const next = buffer[offset++]!; value = value * 128 + (next & 127); if (!(next & 128)) return value; } return invalid("MIDI 可变长度字段不合法"); };
    let running = 0, ended = false;
    while (offset < end) {
      vlq(); let status = buffer[offset]!;
      if (status & 128) offset++; else { if (!running) invalid("MIDI running status 缺失"); status = running; }
      if (status >= 0x80 && status <= 0xef) {
        running = status; const size = (status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0 ? 1 : 2;
        if (offset + size > end || buffer.subarray(offset, offset + size).some(value => value >= 128)) invalid("MIDI 通道事件不合法"); offset += size;
      } else if (status === 0xff || status === 0xf0 || status === 0xf7) {
        running = 0; const type = status === 0xff ? buffer[offset++] : undefined; if (offset > end) invalid("MIDI meta 事件截断"); const size = vlq();
        if (offset + size > end) invalid("MIDI 事件数据截断"); offset += size;
        if (type === 0x2f) { if (size !== 0 || offset !== end) invalid("MIDI 结束事件不合法"); ended = true; }
      } else invalid("MIDI 事件类型不合法");
    }
    if (!ended) invalid("MIDI 轨道缺少结束事件");
  }
  if (offset !== buffer.length) invalid("MIDI 文件存在多余数据");
  return { format, tracks, division };
}

export function validateWorkflowArtifact(bytes: Uint8Array, mime: string, filename?: string) {
  if (!bytes.length || (filename !== undefined && !safeArtifactFilename(filename))) invalid("工作流文件类型或文件名不合法");
  const extension = filename?.split(".").at(-1)?.toLowerCase();
  let format: string | undefined, details: Record<string, unknown> | undefined;
  if (mime === "audio/flac" || mime === "audio/x-flac" || extension === "flac") {
    if (!["audio/flac", "audio/x-flac"].includes(mime) || (extension && extension !== "flac")) invalid("FLAC后缀与MIME不一致");
    details = inspectFlac(bytes); format = "flac";
  } else if (mime === SAFETENSORS_MIME || extension === "latent" || extension === "safetensors") {
    if (mime !== SAFETENSORS_MIME || (extension && !["latent", "safetensors"].includes(extension))) invalid("latent 文件扩展名与 MIME 不一致");
    details = inspectSafetensors(bytes); format = "safetensors";
    if (extension === "latent" && !details.comfy_latent) invalid("ComfyUI .latent 缺少 latent_tensor");
  } else if (MIDI_MIMES.has(mime) || extension === "mid" || extension === "midi") {
    if (!MIDI_MIMES.has(mime) || (extension && !["mid", "midi"].includes(extension))) invalid("MIDI 文件扩展名与 MIME 不一致");
    details = inspectMidi(bytes); format = "midi";
  } else if (mime === NUMERIC_NPY_MIME || extension === "npy") {
    if (mime !== NUMERIC_NPY_MIME || (extension && extension !== "npy")) invalid("NPY MIME或扩展名不一致");
    details = inspectNumericNpy(bytes); format = "npy";
  } else if ([MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME].includes(mime) || extension === "zip") {
    if (![MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME].includes(mime) || (extension && extension !== "zip")) invalid("计划包MIME或扩展名不一致");
    const bundle = inspectMusicBundle(bytes, mime === MUSIC_PLAN_BUNDLE_MIME ? "yue2-plan" : "yue2-native");
    details = { kind: bundle.kind, files: bundle.files }; format = "music-bundle";
  } else if (!WORKFLOW_FILE_EXTENSIONS[mime]) invalid("工作流文件类型不支持");
  else if (mime === "application/json") {
    try { JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { invalid("JSON 文件内容不合法"); } format = "json";
  }
  return { mime_type: mime, sha256: createHash("sha256").update(bytes).digest("hex"), byte_length: bytes.length,
    extension: format === "safetensors" && details?.comfy_latent ? "latent" : WORKFLOW_FILE_EXTENSIONS[mime]!, ...(format ? { format, ...details } : {}) };
}

/** Binary type inference requires validating the actual container, never the suffix alone. */
export function resolveWorkflowArtifact(bytes: Uint8Array, responseMime: string, filename?: string) {
  if (filename !== undefined && !safeArtifactFilename(filename)) invalid("产物文件名不合法");
  const extension = filename?.split(".").at(-1)?.toLowerCase();
  const flac = extension === "flac" || responseMime === "audio/flac" || responseMime === "audio/x-flac" || Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength,4)).toString("ascii") === "fLaC";
  const mime = flac ? "audio/flac" : extension && ["latent", "safetensors"].includes(extension) ? SAFETENSORS_MIME : extension && ["mid", "midi"].includes(extension) ? "audio/midi"
    : filename?.endsWith(".plan.zip") ? MUSIC_PLAN_BUNDLE_MIME : filename?.endsWith(".native.zip") ? MUSIC_NATIVE_BUNDLE_MIME : extension === "npy" ? NUMERIC_NPY_MIME
    : extension === "json" ? "application/json" : extension === "abc" ? "text/vnd.abc" : extension === "srt" ? "text/srt" : extension === "vtt" ? "text/vtt" : extension === "txt" ? "text/plain" : responseMime;
  const binary = mime === "audio/flac" || mime === SAFETENSORS_MIME || MIDI_MIMES.has(mime) || mime === "application/json" || mime === NUMERIC_NPY_MIME || [MUSIC_PLAN_BUNDLE_MIME, MUSIC_NATIVE_BUNDLE_MIME].includes(mime);
  const validation = binary ? validateWorkflowArtifact(bytes, mime, filename) : { sha256: createHash("sha256").update(bytes).digest("hex"), byte_length: bytes.length, mime_type: mime };
  return { mime, validation };
}
