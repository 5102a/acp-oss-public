/**
 * Pure helpers of the drama step bodies: the documents the Runtime keeps as materials (baseline, script, segments) read leniently for display, and the outputs of a
 * step grouped by the segment they belong to. Nothing here decides anything; a document that cannot be read gives null and the body shows the file link instead.
 */
import type { DramaSopWizardView, DramaWizardOutput, DramaWizardSegment, DramaWizardStep } from "@acp/contract/sop";

/** The JSON of a material parsed leniently: a document that is not valid JSON, or not an object, is null (the page then shows the file link, never a guess). */
export function parseJsonRecord(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

// ---- baseline (立项) ---------------------------------------------------------------------------------------------------------------------------
export interface BaselineSummary {
  title: string | null;
  style: string | null;
  visualStyle: string[];
  characters: Array<{ name: string; detail: string }>;
  version: number | null;
  locked: boolean | null;
  lockedAt: string | null;
  sizePresets: string[];
}
const VISUAL_STYLE_KEYS = ["medium", "rendering", "era", "palette", "surface"] as const;
export function parseBaselineSummary(source: string): BaselineSummary | null {
  const root = parseJsonRecord(source);
  if (!root) return null;
  const bible = isRecord(root.production_bible) ? root.production_bible : {}, baseline = isRecord(root.project_baseline) ? root.project_baseline : {};
  const visual = isRecord(bible.visual_style) ? bible.visual_style : {};
  const characters = list(bible.characters).filter(isRecord).map(item => {
    const bits = [text(item.gender) === "female" ? "女" : text(item.gender) === "male" ? "男" : null, typeof item.age_years === "number" ? `${item.age_years} 岁` : null, text(item.voice_profile)].filter(Boolean);
    return { name: text(item.name) ?? "未命名角色", detail: bits.join(" · ") };
  });
  const sizePresets = list(baseline.size_presets).filter(isRecord).map(item => {
    const w = item.width, h = item.height;
    return typeof w === "number" && typeof h === "number" ? `${w}×${h}` : text(item.id) ?? text(item.name) ?? "";
  }).filter(Boolean);
  return {
    title: text(bible.title), style: text(bible.style), visualStyle: VISUAL_STYLE_KEYS.map(key => text(visual[key])).filter((value): value is string => Boolean(value)),
    characters, version: typeof baseline.version === "number" ? baseline.version : null, locked: typeof baseline.locked === "boolean" ? baseline.locked : null,
    lockedAt: text(baseline.locked_at), sizePresets,
  };
}

// ---- segments (分镜表) -------------------------------------------------------------------------------------------------------------------------
export interface SegmentRow {
  id: string;
  durationSec: number | null;
  startSec: number | null;
  scene: string;
  characters: string[];
  dialogue: Array<{ speaker: string; text: string; mode: string }>;
  action: string;
  camera: string;
}
/** The rows of the P1 segments document (`drama-sop-segments-v1`); the start of each is the sum of the durations before it. */
export function parseSegmentRows(source: string): SegmentRow[] | null {
  const root = parseJsonRecord(source);
  if (!root || !Array.isArray(root.segments)) return null;
  let clock = 0;
  return root.segments.filter(isRecord).map(item => {
    const duration = typeof item.duration_sec === "number" ? item.duration_sec : null;
    const row: SegmentRow = {
      id: text(item.id) ?? "?", durationSec: duration, startSec: duration === null ? null : clock, scene: text(item.scene_id) ?? "",
      characters: list(item.characters).map(text).filter((value): value is string => Boolean(value)),
      dialogue: list(item.dialogue).filter(isRecord).map(line => ({ speaker: text(line.speaker) ?? "", text: text(line.text) ?? "", mode: text(line.mode) ?? "dialogue" })),
      action: text(item.action) ?? "", camera: text(item.camera) ?? "",
    };
    if (duration !== null) clock += duration;
    return row;
  });
}
export const clockText = (seconds: number | null): string => {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
export const dialogueLine = (line: SegmentRow["dialogue"][number]): string => `${line.speaker ? `${line.speaker}${line.mode === "vo" ? "（画外音）" : ""}：` : ""}${line.text}`;

// ---- outputs ----------------------------------------------------------------------------------------------------------------------------------
export const stepOutputs = (step: Pick<DramaWizardStep, "outputs">, stage?: string): DramaWizardOutput[] => step.outputs.filter(output => !stage || output.stage === stage);
export const firstOutput = (step: Pick<DramaWizardStep, "outputs">, slot: string): DramaWizardOutput | null => step.outputs.find(output => output.slot === slot) ?? null;

export interface SegmentGroup<T extends { segment_id: string | null } = DramaWizardOutput> { segmentId: string | null; label: string; title: string | null; startSec: number | null; durationSec: number | null; outputs: T[] }
/** Outputs grouped by segment in the order of the plan, then the ones that belong to no segment (a whole-episode file). */
export function groupBySegment<T extends { segment_id: string | null }>(outputs: readonly T[], segments: readonly DramaWizardSegment[]): SegmentGroup<T>[] {
  const byId = new Map<string, T[]>();
  const loose: T[] = [];
  for (const output of outputs) {
    if (output.segment_id) byId.set(output.segment_id, [...(byId.get(output.segment_id) ?? []), output]);
    else loose.push(output);
  }
  const groups: SegmentGroup<T>[] = [];
  const known = new Set<string>();
  segments.forEach((segment, index) => {
    known.add(segment.segment_id);
    const own = byId.get(segment.segment_id);
    if (!own) return;
    const start = segment.start_ms === null ? null : segment.start_ms / 1000, end = segment.end_ms === null ? null : segment.end_ms / 1000;
    groups.push({ segmentId: segment.segment_id, label: `段 ${index + 1}`, title: segment.title, startSec: start, durationSec: start !== null && end !== null ? Math.round((end - start) * 10) / 10 : null, outputs: own });
  });
  for (const [id, own] of byId) if (!known.has(id)) groups.push({ segmentId: id, label: `段 ${id}`, title: null, startSec: null, durationSec: null, outputs: own });
  if (loose.length) groups.push({ segmentId: null, label: "整集", title: null, startSec: null, durationSec: null, outputs: loose });
  return groups;
}

/** How many segments have at least one output of the step, of the planned total (「9/14 已出」). */
export function segmentProgress(outputs: readonly { segment_id: string | null }[], segments: readonly DramaWizardSegment[]): { done: number; total: number } {
  const have = new Set(outputs.flatMap(output => output.segment_id ? [output.segment_id] : []));
  return { done: segments.filter(segment => have.has(segment.segment_id)).length, total: segments.length };
}

/** The step the run is waiting on needs the checkpoint card: only the two hard gates with something to look at. */
export function checkpointStage(view: Pick<DramaSopWizardView, "steps">, stepId: string): "A1" | "E1" | null {
  const step = view.steps.find(item => item.id === stepId);
  if (!step) return null;
  if (stepId === "cast") return "A1";
  if (stepId === "review") return "E1";
  return null;
}
