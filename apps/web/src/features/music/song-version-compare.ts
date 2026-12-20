/**
 * 历史版本对比（M05）：按确切 song_id 读取这首歌的 SongVersion，供两版对比试听。
 *
 * 读取歌曲、版本、流水线与共享比较操作。不调用 select / finalize / 人工认可 / 发行授权，也不碰「确认定稿」用的试听进度（ListeningTracker）。
 * 唯一的写入是「设为工作版」（song-working-version.ts）：它是独立的指针，不走会清除定稿的 POST /songs/:id/select，也不改变流水线候选。
 */
import { MusicLyricsTimeline, Song, SongVersion, type SongAssetReference, type SongVersionComparisonResult } from "@acp/contract/music";
import { MusicPipelineApiError, MusicPipelineClient, musicPipelineErrorMessage, type PipelineLyricsAlignmentReview } from "./music-pipeline-client.ts";
import { formatPipelineTime } from "./stage-model.ts";

/** By asset role: original_audio = 原音, master = 母带, audio from a generated source = 生成音, any other audio source = 音频（来源）. */
export type CompareAudioKind = "master" | "generated" | "audio" | "original";
export interface CompareAudio { key: string; kind: CompareAudioKind; label: string; material_id: string; sha256: string }
export interface CompareData {
  song: Song;
  /** Only versions of exactly this song_id, oldest first. */
  versions: SongVersion[];
  /** Entries of the versions response that belong to another song or are malformed; never shown. */
  dropped_versions: number;
  /** The pipeline's current candidate (display only). */
  candidate: { version_id: string; material_id: string; sha256: string } | null;
  /** Why the pipeline detail is unavailable; version comparison remains available without the candidate mark. */
  pipeline_error: string | null;
}
export interface TimedLine { start: number; end: number; occurrences?: Array<{ start: number; end: number }> }

export const COMPARE_NOTE = "在这里试听不计入定稿的试听进度。「设为工作版」只记下正在加工的版本，不改变选版、定稿、人工认可、发行或 MV；定稿仍走「确认定稿」。";

type Transport = typeof fetch;
type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => Boolean(value) && typeof value === "object" && !Array.isArray(value);
async function getJson(transport: Transport, path: string): Promise<unknown> {
  let response: Response;
  try { response = await transport(`/api${path}`, { method: "GET" }); }
  catch { throw new MusicPipelineApiError("无法连接 Runtime，请确认本机服务已启动后再试", 0); }
  const text = await response.text();
  let value: unknown = null;
  if (text) { try { value = JSON.parse(text); } catch { value = text; } }
  if (!response.ok) {
    const message = isDict(value) && typeof value.message === "string" ? value.message : "";
    throw new MusicPipelineApiError(response.status === 404 ? "Runtime 上没有找到这首歌或它的版本（404）" : `读取歌曲版本失败（HTTP ${response.status}）${message ? `：${message}` : ""}`,
      response.status, isDict(value) && typeof value.code === "string" ? value.code : undefined);
  }
  return value;
}

/** Reads the song, its versions and (optionally) the pipeline detail by the exact song_id; nothing is matched by title. */
export async function loadCompare(songId: string, transport: Transport = (...args) => fetch(...args)): Promise<CompareData> {
  const path = `/songs/${encodeURIComponent(songId)}`;
  const [song, list, pipeline] = await Promise.all([
    getJson(transport, path),
    getJson(transport, `${path}/versions`),
    new MusicPipelineClient("/api", transport).getSong(songId).catch((error: unknown) => new Error(musicPipelineErrorMessage(error))),
  ]);
  if (!isDict(song) || song.song_id !== songId) throw new MusicPipelineApiError("Runtime 返回的歌曲与请求的 song_id 不符", 0);
  const parsedSong = Song.safeParse(song);
  if (!parsedSong.success || !isDict(list) || !Array.isArray(list.versions)) throw new MusicPipelineApiError("Runtime 返回的歌曲或版本格式不完整", 0);
  const raw = list.versions;
  const versions = raw.flatMap((value) => {
    const parsed = SongVersion.safeParse(value);
    return parsed.success && parsed.data.song_id === songId && parsed.data.project_id === parsedSong.data.project_id ? [parsed.data] : [];
  }).sort((a, b) => a.version - b.version);
  const detail = pipeline instanceof Error || pipeline.song_id !== songId ? null : pipeline;
  return {
    song: parsedSong.data, versions, dropped_versions: raw.length - versions.length,
    candidate: detail?.candidate ? { version_id: detail.candidate.version_id, material_id: detail.candidate.material_id, sha256: detail.candidate.sha256 } : null,
    pipeline_error: pipeline instanceof Error ? pipeline.message : detail ? null : "流水线详情属于另一首歌，已忽略",
  };
}

export async function readVersionAlignments(client: { compareVersions(songId: string, input: { version_ids: string[] }): Promise<SongVersionComparisonResult> }, song: Song, versions: SongVersion[]) {
  const result = await client.compareVersions(song.song_id, { version_ids: versions.map(version => version.version_id) });
  if (result.song.song_id !== song.song_id || result.song.project_id !== song.project_id || result.versions.length !== versions.length ||
    result.versions.some(({ version }, index) => version.song_id !== song.song_id || version.project_id !== song.project_id || version.version_id !== versions[index]?.version_id || version.content_sha256 !== versions[index]?.content_sha256))
    throw new Error('版本比较返回的歌曲或版本与当前选择不符，请刷新。');
  return Object.fromEntries(result.versions.map(({ version, lyrics_alignment_review }) => [version.version_id, lyrics_alignment_review]));
}

const KIND_ORDER: CompareAudioKind[] = ["master", "generated", "audio", "original"];
const SOURCE_LABEL: Record<string, string> = { original: "原始", generated: "生成", recognized: "识别", separated: "分离", converted: "转换", mixed: "混音", mastered: "母带处理", derived: "派生" };
function audioKind(asset: SongAssetReference): CompareAudioKind | null {
  if (asset.role === "original_audio") return "original";
  if (asset.role === "master") return "master";
  if (asset.role !== "audio") return null;
  return asset.source === "generated" ? "generated" : "audio";
}
function kindLabel(kind: CompareAudioKind, source: string): string {
  return kind === "original" ? "原音" : kind === "master" ? "母带" : kind === "generated" ? "生成音" : `音频（来源：${SOURCE_LABEL[source] ?? source}）`;
}

/** The version's listenable assets by exact role (母带 first); stems, MIDI, voice references and the rest are not offered. */
export function audioChoices(version: SongVersion): CompareAudio[] {
  return version.assets.flatMap((asset) => {
    const kind = audioKind(asset);
    return kind ? [{ key: `${asset.role}\u0000${asset.label}`, kind, label: `${kindLabel(kind, asset.source)} · ${asset.label}`, material_id: asset.material_id, sha256: asset.sha256 }] : [];
  }).sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/** `workingVersionId`: the Song's working version when the Runtime has one (never derived from selection or finalization). */
export function versionMarkers(version: SongVersion, data: CompareData, workingVersionId: string | null = null): string[] {
  const id = version.version_id;
  return [
    ...(data.song.finalized_version_id === id && data.song.finalization?.kind === "human" ? ["已定稿"] : []),
    ...(data.song.selected_version_id === id ? ["已选中"] : []),
    ...(data.candidate?.version_id === id ? ["流水线当前候选"] : []),
    ...(workingVersionId === id ? ["工作版"] : []),
  ];
}

export function versionLabel(version: SongVersion, data: CompareData, workingVersionId: string | null = null): string {
  return [`v${version.version}`, formatPipelineTime(version.created_at), ...versionMarkers(version, data, workingVersionId)].join(" · ");
}

/** Facts worth a warning next to the comparison (the fixed note is COMPARE_NOTE). */
export function compareNotes(data: CompareData): string[] {
  const number = (id: string | null | undefined) => data.versions.find((version) => version.version_id === id)?.version;
  const notes: string[] = [];
  if (data.candidate && data.candidate.version_id !== data.song.selected_version_id) {
    const selected = number(data.song.selected_version_id);
    notes.push(`流水线当前候选是 v${number(data.candidate.version_id) ?? "?"}，歌曲选中的是${selected ? ` v${selected}` : "（无）"}；「确认定稿」会改选候选版本。`);
  }
  if (data.pipeline_error) notes.push(`读不到流水线详情（${data.pipeline_error}），不标当前候选；逐句时间按所选版本单独读取。`);
  if (data.dropped_versions) notes.push(`Runtime 返回的版本里有 ${data.dropped_versions} 条不属于这首歌或格式不对，未显示。`);
  return notes;
}

/** Version A: the candidate, else the finalized, else the selected, else the newest; version B: the newest other one. */
export function defaultPair(data: CompareData): [string | null, string | null] {
  const ids = data.versions.map((version) => version.version_id);
  const first = [data.candidate?.version_id, data.song.finalized_version_id, data.song.selected_version_id, ids.at(-1)].find((id) => id && ids.includes(id)) ?? null;
  return [first, [...ids].reverse().find((id) => id !== first) ?? null];
}

/**
 * Real per-line times only: lines of the automatic timeline of exactly these audio bytes whose id AND text match this version's lyrics.
 * Every other line (and every other audio) has no time; none is estimated.
 */
export function timedLines(alignment: PipelineLyricsAlignmentReview | null, audio: { material_id: string; sha256: string } | null, lyrics: SongVersion["lyrics"]): Map<string, TimedLine> {
  const timed = new Map<string, TimedLine>();
  if (!alignment || !audio || !lyrics || alignment.master.material_id !== audio.material_id || alignment.master.sha256 !== audio.sha256) return timed;
  const text = new Map(lyrics.sections.flatMap((section) => section.lines.map((line) => [line.line_id, line.text.trim()] as const)));
  const timeline = MusicLyricsTimeline.safeParse(alignment.timeline);
  for (const line of timeline.success ? timeline.data : alignment.disputed) {
    const suffix = `#${line.line_index}`, id = text.has(line.line_id) ? line.line_id : line.line_id.endsWith(suffix) ? line.line_id.slice(0, -suffix.length) : line.line_id;
    if (!Number.isFinite(line.start) || !Number.isFinite(line.end) || line.start < 0 || line.end <= line.start || text.get(id) !== line.text.trim()) continue;
    const window = { start: line.start, end: line.end }, previous = timed.get(id);
    if (previous) (previous.occurrences ??= []).push(window);
    else timed.set(id, window);
  }
  return timed;
}

export function activeLine(timed: Map<string, TimedLine>, seconds: number): string | null {
  for (const [lineId, window] of timed) if ([window, ...(window.occurrences ?? [])].some(at => seconds >= at.start && seconds < at.end)) return lineId;
  return null;
}

/** One player sounds at a time: the other media that are still playing when `started` starts. */
export function mediaToPause<T extends { paused: boolean }>(started: T, all: Iterable<T>): T[] {
  return [...all].filter((media) => media !== started && !media.paused);
}

/** MediaError.code → why this audio cannot be played (never shown as playable). */
export function mediaErrorText(code: number | undefined): string {
  if (code === 2) return "读取素材时网络或 Runtime 出错";
  if (code === 3) return "音频解码失败";
  if (code === 4) return "素材不存在或格式不受支持";
  return "播放器无法加载这个素材";
}
