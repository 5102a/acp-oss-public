import type { DramaSopArtifactRef, DramaSopRun, DramaSopStage, DramaSopStageRecord, DramaWizardMedia, DramaWizardSegment, DramaWizardStepDef } from "@acp/contract/sop";
import { DRAMA_SOP_STAGES } from "@acp/contract/sop";
import type { WizardDocs } from "./wizard-view.ts";

/**
 * The media a drama step shows (docs/product-spec.md 11.4), expanded from the documents and outputs the Runtime really wrote, so the page renders rows and never parses
 * stage JSON itself. Cheap on purpose: documents come through the caller's sha-keyed cache, nothing is read twice, and no media bytes are touched. Best effort: a
 * document of an unknown or half-written shape yields no rows for that part (never an error), so the view never fails because of a preview.
 *
 * The shapes (read from the producers, not guessed):
 * - A1 `assets` (cloud-stage-producer.ts): `{ schema: "drama-sop-assets-v1", bindings: [{ kind: character|scene|prop|voice, logical_id, state_id?, artifact: ref, synthesis_text? }] }`.
 * - S1 `storyboard` (cloud-stage-producer.ts): `{ schema: "drama-sop-storyboards-v1", storyboards: [{ segment_id, image: ref, panels: [{ index, artifact: ref, ... }] }] }`
 *   (the validator and F1 also accept one bare board `{ image, panels }` for a single-segment plan).
 * - F1 (media-stage-producer.ts): outputs `first_frame` and `first_panel` per segment, both the same bytes (`first_frame:<id>` / `first_panel:<id>` from the second segment on).
 * - V1: outputs `video` / `video:<id>` per segment next to the `segment_contract` documents. E1: the `episode` video next to `episode_contract`.
 */
export interface WizardMediaInput {
  run: Pick<DramaSopRun, "stages">; segments: readonly DramaWizardSegment[]; docs: WizardDocs;
  /** The recorded mime of a material, when the store knows it (a row is dropped only when the mime contradicts what the slot is for). */
  mime_of: (materialId: string) => string | null;
}
const stageIndex = (stage: DramaSopStage): number => DRAMA_SOP_STAGES.indexOf(stage);
const asObject = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const MEDIA_MAX = 400;
const outputOf = (record: DramaSopStageRecord, slot: string): DramaSopArtifactRef | null => record.outputs.find(output => output.slot === slot)?.artifact ?? null;

/** The P1 segment an output belongs to: a suffixed slot names it (`video:<id>`), a bare slot is the first segment's. */
const SEGMENT_SLOTS = new Set(["first_frame", "first_panel", "video", "segment_contract"]);
export function segmentOfSlot(slot: string, segments: readonly DramaWizardSegment[]): string | null {
  const colon = slot.indexOf(":");
  if (colon > 0 && SEGMENT_SLOTS.has(slot.slice(0, colon))) return slot.slice(colon + 1) || null;
  return SEGMENT_SLOTS.has(slot) ? segments[0]?.segment_id ?? null : null;
}

type Role = DramaWizardMedia["role"];
const KIND_OF_ROLE: Record<Role, DramaWizardMedia["kind"] | null> = { character: "image", scene: "image", prop: "image", voice: "audio", storyboard: "image", first_frame: "image", shot: "video", episode: "video", other: null };
const refMaterial = (value: unknown): string | null => { const id = asObject(value)?.material_id; return typeof id === "string" && id && id.length <= 300 ? id : null; };
const refSha = (value: unknown): string | null => { const sha = asObject(value)?.sha256; return typeof sha === "string" ? sha : null; };

class MediaRows {
  readonly rows: DramaWizardMedia[] = [];
  private readonly seen = new Set<string>();
  constructor(private readonly mimeOf: (materialId: string) => string | null) {}
  add(materialId: string | null, role: Role, label: string, segmentId: string | null, identity: string): void {
    const kind = KIND_OF_ROLE[role];
    if (!materialId || !kind || this.rows.length >= MEDIA_MAX || this.seen.has(`${role}|${identity}`)) return;
    const mime = this.mimeOf(materialId);
    if (mime && !mime.startsWith(`${kind}/`)) return;
    this.seen.add(`${role}|${identity}`);
    this.rows.push({ material_id: materialId, kind, role, label: clip(label, 200), segment_id: segmentId ? segmentId.slice(0, 300) : null });
  }
}
const segmentLabel = (segmentId: string | null, segments: readonly DramaWizardSegment[], position: number): string => {
  const index = segmentId === null ? -1 : segments.findIndex(segment => segment.segment_id === segmentId);
  return `段 ${index >= 0 ? index + 1 : position + 1}`;
};
const stateText = (value: unknown): string | null => typeof value === "string" && value && value !== "default" ? value : null;

/** A1: one row per character state image, scene, prop and voice sample, named in the user's words ("林汐 · 默认", "雾港码头", "林汐 · 音色"). */
function castMedia(input: WizardMediaInput, out: MediaRows): void {
  const ref = outputOf(input.run.stages[stageIndex("A1")]!, "assets"), bindings = asObject(ref ? input.docs.json(ref) : null)?.bindings;
  if (!Array.isArray(bindings)) return;
  for (const raw of bindings.slice(0, MEDIA_MAX)) {
    const item = asObject(raw), kind = item?.kind, name = typeof item?.logical_id === "string" ? item.logical_id.trim() : "";
    if (!name || (kind !== "character" && kind !== "scene" && kind !== "prop" && kind !== "voice")) continue;
    const state = stateText(item!.state_id), identity = `${kind}|${name}|${state ?? ""}`;
    const label = kind === "character" ? `${name} · ${state ?? "默认"}` : kind === "voice" ? `${name} · ${state ? `${state} · ` : ""}音色` : state ? `${name} · ${state}` : name;
    out.add(refMaterial(item!.artifact), kind, label, null, identity);
  }
}
/** S1 boards of a storyboards document, or the one bare board of a single-segment plan. */
function storyboardsOf(document: unknown, segments: readonly DramaWizardSegment[]): { segment_id: string | null; image: unknown }[] {
  const root = asObject(document);
  if (!root) return [];
  const boards = Array.isArray(root.storyboards) ? root.storyboards : [{ ...root, segment_id: segments[0]?.segment_id ?? null }];
  return boards.slice(0, MEDIA_MAX).map(raw => {
    const board = asObject(raw), panels = Array.isArray(board?.panels) ? board!.panels : [], firstPanel = asObject(panels[0]);
    return { segment_id: typeof board?.segment_id === "string" && board.segment_id ? board.segment_id : null, image: board?.image ?? firstPanel?.artifact };
  });
}
/**
 * S1: the storyboard image of each segment. F1: the first panel of each segment, only when it is not the very image S1 already shows (F1 writes the same bytes into
 * both of its slots and, for a single-panel board, they are the board itself): the user sees each segment's picture once, and `first_frame` is never listed next to
 * `first_panel` of the same segment.
 */
function storyboardMedia(input: WizardMediaInput, out: MediaRows): void {
  const s1 = outputOf(input.run.stages[stageIndex("S1")]!, "storyboard"), boards = s1 ? storyboardsOf(input.docs.json(s1), input.segments) : [], shown = new Set<string>();
  boards.forEach((board, position) => {
    const sha = refSha(board.image);
    if (sha) shown.add(`${board.segment_id ?? ""}|${sha}`);
    out.add(refMaterial(board.image), "storyboard", segmentLabel(board.segment_id, input.segments, position), board.segment_id, `${board.segment_id ?? position}|${refMaterial(board.image)}`);
  });
  const panels = input.run.stages[stageIndex("F1")]!.outputs.filter(output => output.slot === "first_panel" || output.slot.startsWith("first_panel:"));
  panels.forEach((output, position) => {
    const segmentId = segmentOfSlot(output.slot, input.segments);
    if (shown.has(`${segmentId ?? ""}|${output.artifact.sha256}`)) return;
    out.add(output.artifact.material_id, "first_frame", `${segmentLabel(segmentId, input.segments, position)} · 首帧`, segmentId, `${segmentId ?? position}|${output.artifact.material_id}`);
  });
}
/** V1: the video of each segment. */
function shotMedia(input: WizardMediaInput, out: MediaRows): void {
  input.run.stages[stageIndex("V1")]!.outputs.filter(output => output.slot === "video" || output.slot.startsWith("video:")).forEach((output, position) => {
    const segmentId = segmentOfSlot(output.slot, input.segments);
    out.add(output.artifact.material_id, "shot", segmentLabel(segmentId, input.segments, position), segmentId, `${segmentId ?? position}|${output.artifact.material_id}`);
  });
}
/** E1: the episode video. */
function episodeMedia(input: WizardMediaInput, out: MediaRows): void {
  const episode = outputOf(input.run.stages[stageIndex("E1")]!, "episode");
  if (episode) out.add(episode.material_id, "episode", "完整成片", null, episode.material_id);
}

/** The media rows of one step, in the order the page shows them; empty for a step with nothing to look at (or when its documents cannot be read). */
export function buildStepMedia(input: WizardMediaInput, def: Pick<DramaWizardStepDef, "id">): DramaWizardMedia[] {
  const out = new MediaRows(input.mime_of);
  try {
    if (def.id === "cast") castMedia(input, out);
    else if (def.id === "storyboard") storyboardMedia(input, out);
    else if (def.id === "shots") shotMedia(input, out);
    else if (def.id === "review") episodeMedia(input, out);
  } catch { /* an unreadable document leaves the rows it had: a preview never fails the view */ }
  return out.rows;
}
