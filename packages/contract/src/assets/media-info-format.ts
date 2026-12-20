/**
 * Display-only entry (`@acp/contract/media-info`): the size, aspect and model line shown on every generated image and video preview.
 * Pure functions and plain types only: no runtime validation schema is initialised by importing it (shared UI imports this file; the schemas live in
 * media-info.ts). Runtime and Web both use the same aspect rule, so a size can never read as two different ratios.
 */

export type MediaInfoKind = 'image' | 'video' | 'other';
export type MediaInfoProbe = 'ready' | 'pending' | 'failed' | 'unavailable';
export type MediaInfoSite = 'cn' | 'international' | 'local';
/** Where the model label came from: the frozen workflow-library name, the frozen node, adapter metadata of a local run, a local tool, or nowhere. */
export type MediaInfoModelSource = 'workflow_name' | 'frozen_node' | 'adapter_metadata' | 'tool' | 'none';

export interface MediaInfoModelData {
  /** Short family name the user recognises ("Krea 2", "千问编辑"); null when no lineage records a model. */
  label: string | null;
  /** The full frozen workflow title (tooltip text); null when none was recorded. */
  detail: string | null;
  /** Cloud workflow id (or local pipeline id) the label was derived from. */
  id: string | null;
  site: MediaInfoSite | null;
  /** Binding mode when it is known: generate, edit, local_edit, upscale, first_frame, text, local. */
  mode: string | null;
  /** Short label of the generated image this one was edited or upscaled from; null when unknown or not an edit. */
  based_on: string | null;
  source: MediaInfoModelSource;
}

export interface MediaInfoData {
  material_id: string;
  kind: MediaInfoKind;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  /** "9:16" or "≈1.37:1"; null when the size is unknown. */
  aspect: string | null;
  /** True only when width:height is exactly the (reduced) ratio shown; false when it is a nearby standard ratio or an approximation. */
  aspect_exact: boolean | null;
  /** The size reduced to lowest terms ("4:7"); the real ratio behind a standard label. */
  aspect_reduced: string | null;
  megapixels: number | null;
  /** Video only: "720p", "1080p" or "4K" when the short side is within 5% of that tier. */
  resolution_label: string | null;
  duration_seconds: number | null;
  fps: number | null;
  codec: string | null;
  model: MediaInfoModelData;
  probe: MediaInfoProbe;
  /** Why the size is missing (expired, not found, not an image or video, probe error); null when it is known. */
  probe_note: string | null;
}

/** The standard frames: a measured ratio within 3% of one of these is shown as that frame (the tolerance the image workspace uses for its own frames). */
export const MEDIA_STANDARD_ASPECTS = [
  { label: '9:16', w: 9, h: 16 }, { label: '16:9', w: 16, h: 9 }, { label: '1:1', w: 1, h: 1 }, { label: '3:4', w: 3, h: 4 },
  { label: '4:3', w: 4, h: 3 }, { label: '2:3', w: 2, h: 3 }, { label: '3:2', w: 3, h: 2 }, { label: '21:9', w: 21, h: 9 },
] as const;
export const MEDIA_ASPECT_TOLERANCE = 0.03;
/** An unusual ratio is shown reduced only while both terms stay this small; otherwise as "≈1.37:1". */
export const MEDIA_ASPECT_REDUCED_LIMIT = 32;
/** A video short side is given a tier name only when it is this close to the tier (768 is not 720p). */
export const MEDIA_RESOLUTION_TOLERANCE = 0.05;

export const MEDIA_SITE_LABELS = { cn: '国内站', international: '国际站', local: '本机' } as const satisfies Record<MediaInfoSite, string>;
/** What the generating binding was for (workspace binding modes and video input modes), for the hover text. */
export const MEDIA_MODE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  generate: '文生图', edit: '图片编辑', local_edit: '局部编辑', upscale: '超清放大', first_frame: '首帧生成视频', text: '纯文本生成视频', reference_video: '参考视频生成', local: '本机处理',
});
export const MEDIA_NO_MODEL_TEXT ='导入素材，未记录生成模型';
export const MEDIA_PROBE_NOTICES = { pending: '尺寸读取中…', failed: '尺寸读取失败', unavailable: '无法读取尺寸' } as const;

const gcd = (a: number, b: number): number => b === 0 ? a : gcd(b, a % b);
const isSize = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export interface MediaGeometry {
  aspect: string;
  aspect_exact: boolean;
  /** The size in lowest terms while both terms are at most 32 ("4:7"); null for a ratio like 29:52 that says nothing to a reader. */
  aspect_reduced: string | null;
  megapixels: number;
}

/** The aspect of a pixel size under the shared rule; null for a size that is not two positive integers. */
export function aspectOfSize(width: number, height: number): MediaGeometry | null {
  if (!isSize(width) || !isSize(height)) return null;
  const divisor = gcd(width, height), rw = width / divisor, rh = height / divisor;
  const small = rw <= MEDIA_ASPECT_REDUCED_LIMIT && rh <= MEDIA_ASPECT_REDUCED_LIMIT, reduced = small ? `${rw}:${rh}` : null, ratio = width / height;
  const megapixels = Math.round(width * height / 1e6 * 100) / 100;
  let best: { label: string; error: number; exact: boolean } | null = null;
  for (const standard of MEDIA_STANDARD_ASPECTS) {
    const error = Math.abs(ratio / (standard.w / standard.h) - 1);
    if (error <= MEDIA_ASPECT_TOLERANCE && (!best || error < best.error)) best = { label: standard.label, error, exact: width * standard.h === height * standard.w };
  }
  if (best) return { aspect: best.label, aspect_exact: best.exact, aspect_reduced: reduced, megapixels };
  if (reduced) return { aspect: reduced, aspect_exact: true, aspect_reduced: reduced, megapixels };
  return { aspect: `≈${ratio.toFixed(2)}:1`, aspect_exact: false, aspect_reduced: reduced, megapixels };
}

/** "720p" / "1080p" / "4K" for a video whose short side is within 5% of the tier; null otherwise. */
export function videoResolutionLabel(width: number, height: number): string | null {
  if (!isSize(width) || !isSize(height)) return null;
  const shortSide = Math.min(width, height);
  for (const [tier, label] of [[720, '720p'], [1080, '1080p'], [2160, '4K']] as const) if (Math.abs(shortSide / tier - 1) <= MEDIA_RESOLUTION_TOLERANCE) return label;
  return null;
}

/** Short family names by the logical workflow id the workspace bindings declare explicitly (capability-routing WORKFLOW_IMPLEMENTATIONS). */
export const MEDIA_MODEL_FAMILY_BY_LOGICAL_WORKFLOW: Readonly<Record<string, string>> = Object.freeze({
  krea2_character_card: 'Krea 2', krea2_turbo_t2i_i2i: 'Krea 2', keyframes_krea: 'Krea 2', assets_krea: 'Krea 2', QuadView_krea2_v1: 'Krea 2',
  qwen_edit_basic: '千问编辑', qwen_edit_multi_ref: '千问编辑', qwen_edit_upscale: '千问编辑', qwen21_regular_edit: '千问编辑',
  qwen21_high_res_local_edit: '千问编辑', qwen21_outpaint: '千问编辑',
  h3_reference_video: 'H3', h3_text_video: 'H3', h3_first_frame_video: 'H3', h3_singing_single: 'H3', h3_singing_continuation: 'H3', 'dance-motion-transfer': 'H3',
  vosr2_image: 'VOSR2 超分', vosr2_video: 'VOSR2 视频超分', ultrasharp: 'UltraSharp 超分', 'bria-rmbg': 'BRIA RMBG 抠图',
  rtx_image: 'RTX 图像超分', rtx_video: 'RTX 视频超分', da3_image_depth: 'DA3 深度', vda_video_depth: 'VDA 深度',
});
/** Labels whose output is an edit or upscale of an existing image (the ones that get "（基于 …）"). */
export const MEDIA_EDIT_FAMILY_LABELS: ReadonlySet<string> = new Set(['千问编辑', 'VOSR2 超分', 'UltraSharp 超分', 'RTX 图像超分']);

/** The site words workflow titles carry ("· 国内站", "（国际站）") are a separate field, never part of the model label. */
export function stripSiteSuffix(name: string): string {
  return name.replace(/\s*(?:[·・|｜-]\s*)?[（(]?\s*(?:国内站|国际站)\s*[）)]?\s*$/, '').replace(/\s*(?:[·・|｜-]\s*(?:cn|international)|[（(]\s*(?:cn|international)\s*[）)])\s*$/i, '').trim();
}

/**
 * The short label of a generating workflow: the explicit logical workflow id first; else the frozen workflow-library name without its site suffix, with a
 * known family prefix (Krea 2, Qwen, VOSR2, H3) shortened to the family name. Display only: nothing routes or authorises by this text.
 */
export function mediaModelLabel(input: { logical_workflow_id?: string | null; workflow_name?: string | null }): string | null {
  const family = input.logical_workflow_id ? MEDIA_MODEL_FAMILY_BY_LOGICAL_WORKFLOW[input.logical_workflow_id] : undefined;
  if (family) return family;
  const name = stripSiteSuffix(input.workflow_name ?? '');
  if (!name) return null;
  if (/^krea[\s-]*2\b/i.test(name)) return 'Krea 2';
  if (/^(?:qwen|千问)/i.test(name)) return '千问编辑';
  if (/^vosr[\s-]*2/i.test(name)) return /视频|video/i.test(name) ? 'VOSR2 视频超分' : 'VOSR2 超分';
  if (/^h3\b/i.test(name)) return 'H3';
  return name;
}

/** The "（基于 Krea 2）" suffix of an edited or upscaled image. */
export const mediaBasedOnText = (label: string): string => `（基于 ${label}）`;

type MediaModelLike = Partial<MediaInfoModelData> | null | undefined;
export interface MediaInfoDisplayInput {
  kind?: MediaInfoKind;
  width?: number | null; height?: number | null;
  aspect?: string | null; aspect_exact?: boolean | null; aspect_reduced?: string | null; megapixels?: number | null;
  resolution_label?: string | null; duration_seconds?: number | null; fps?: number | null;
  model?: MediaModelLike;
  probe?: MediaInfoProbe;
  probe_note?: string | null;
  /** 'browser' marks a size the page read from the decoded media itself because the Runtime had none; it is shown as such. */
  measured_by?: 'runtime' | 'browser';
}

export interface MediaInfoParts {
  /** "1080×1920"; null when the size is unknown. */
  dimensions: string | null;
  aspect: string | null;
  resolution: string | null;
  duration: string | null;
  fps: string | null;
  /** Model label with "（基于 …）"; the no-lineage sentence for a medium without a recorded model; null while nothing can be said. */
  model: string | null;
  /** True when `model` is the no-lineage sentence. */
  model_missing: boolean;
  /** "国际站" / "国内站" / "本机"; shown as small text beside the model. */
  site: string | null;
  /** The reason the size is missing, or "浏览器读取" when the page measured it; null when the Runtime measured it. */
  notice: string | null;
  /** Hover text: exact ratio, megapixels, full workflow title. */
  title: string;
}

const secondsText = (seconds: number) => `${seconds.toFixed(1)} 秒`;
const fpsText = (fps: number) => `${Number(fps.toFixed(2))} fps`;

export function mediaInfoParts(info: MediaInfoDisplayInput): MediaInfoParts {
  const model = info.model ?? null, probe = info.probe ?? 'ready';
  const known = isSize(info.width) && isSize(info.height);
  const geometry = known ? aspectOfSize(info.width!, info.height!) : null;
  const aspect = known ? info.aspect ?? geometry?.aspect ?? null : null;
  const exact = info.aspect_exact ?? geometry?.aspect_exact ?? null, reduced = info.aspect_reduced ?? geometry?.aspect_reduced ?? null;
  const megapixels = info.megapixels ?? geometry?.megapixels ?? null;
  // A nearby standard frame whose real ratio is a small fraction says so ("9:16（实际 4:7）"); 928×1664 is shown as plain 9:16 (its real ratio, 29:52, says nothing).
  const shownAspect = aspect === null ? null : exact === false && !aspect.startsWith('≈') && reduced ? `${aspect}（实际 ${reduced}）` : aspect;
  let notice: string | null = null;
  if (!known) notice = MEDIA_PROBE_NOTICES[probe === 'ready' ? 'unavailable' : probe];
  else if (info.measured_by === 'browser') notice = '浏览器读取';
  const hasModel = Boolean(model?.label);
  const mediaKind = info.kind ?? 'image';
  const modelText = hasModel ? `${model!.label}${model!.based_on ? mediaBasedOnText(model!.based_on) : ''}`
    : mediaKind !== 'other' && probe !== 'unavailable' ? MEDIA_NO_MODEL_TEXT : null;
  const site = hasModel && model!.site ? MEDIA_SITE_LABELS[model!.site] : null;
  const tier = known && mediaKind === 'video' ? info.resolution_label ?? videoResolutionLabel(info.width!, info.height!) : null;
  const titleLines = [
    known ? `${info.width}×${info.height} 像素${tier ? `（${tier}）` : ''}` : '',
    megapixels !== null && known ? `${megapixels.toFixed(2)} MP` : '',
    known && reduced && exact === false ? `实际比例 ${reduced}` : '',
    hasModel && model!.detail ? `生成方案：${model!.detail}` : '',
    hasModel && model!.mode && MEDIA_MODE_LABELS[model!.mode] ? `用途：${MEDIA_MODE_LABELS[model!.mode]}` : '',
    info.probe_note ?? '',
    info.measured_by === 'browser' ? '尺寸由浏览器解码读取，Runtime 没有记录' : '',
  ].filter(Boolean);
  return {
    dimensions: known ? `${info.width}×${info.height}` : null,
    aspect: shownAspect,
    resolution: tier,
    duration: mediaKind === 'video' && typeof info.duration_seconds === 'number' && info.duration_seconds >= 0 ? secondsText(info.duration_seconds) : null,
    fps: mediaKind === 'video' && typeof info.fps === 'number' && info.fps > 0 ? fpsText(info.fps) : null,
    model: modelText, model_missing: !hasModel && modelText !== null, site, notice, title: titleLines.join('\n'),
  };
}

/** One text line: "1080×1920 · 9:16 · Krea 2" (a video adds "· 5.0 秒 · 24 fps"; the tier name 1080p is in the hover text). `withSite` appends the site for places with no separate small text (CLI summary). */
export function formatMediaInfoLine(info: MediaInfoDisplayInput, options: { withSite?: boolean } = {}): string {
  const parts = mediaInfoParts(info);
  const size = parts.dimensions ? `${parts.dimensions}${info.measured_by === 'browser' ? '（浏览器读取）' : ''}` : parts.notice;
  const pieces = [size, parts.aspect, parts.model ? `${parts.model}${options.withSite && parts.site ? ` · ${parts.site}` : ''}` : null, parts.duration, parts.fps];
  return pieces.filter((piece): piece is string => Boolean(piece)).join(' · ');
}

/** Size · aspect only (library and catalog cards, where the model would crowd the card); empty while the size is unknown. */
export function formatMediaSizeAspect(info: MediaInfoDisplayInput): string {
  const parts = mediaInfoParts(info);
  return [parts.dimensions, parts.aspect].filter(Boolean).join(' · ');
}
