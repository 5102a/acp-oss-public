import { createHash } from "node:crypto";
import { DramaSopArtifactRef, DramaSopRun, SopCloudPlan, type SopSegmentsDocument } from "@acp/contract";
import type { SopStageId } from "@acp/adapter-comfyui";
import { snapshotHash } from "../../../../execution/json-snapshot.ts";
import type { CapabilitySite } from "../../../../execution/capability-inline-graphs.ts";
import { compileH3RefPrompt } from "../../../../sop/h3-ref-compiler.ts";
import { sopStageInlineNode, type SopInlineEntry, type SopStageNodeInput } from "../../../../sop/sop-stage-inline.ts";
import { A1_SITE_ORDER } from "./a1.ts";

/**
 * The V1 plan builder of the drama autopilot (plan section 9.3 step 6): the cloud plan of the shot videos, one native H3 reference-to-video task per segment, built from what the run
 * accepted (the segments of P1, the first frames of F1 and the render contract of R1). It is the logic of `scripts/sop-video-plan.ts` moved into the Runtime, with the platform's own
 * canonical V1 graphs compiled for a RunningHub site and submitted inline (a v2 plan, the way A1 does it) instead of a saved workflow of one site. Pure: no database, no file, no provider;
 * the plan job reads the documents and the capability entries and hands them in.
 *
 * Which graph a segment needs follows from R1: its picture references are the storyboard, one picture per character and the scene (characters + 2), its audio references one voice per
 * speaker. The three V1 graphs take exactly 3 pictures and 2 voices, 4 and 2, or 4 and 1; a graph is used only when its capacity is exactly the segment's (no invented or repeated
 * reference fills a port), so a segment of another shape has no graph and the plan says so.
 */
export const V1_TEMPLATES = ["sop-v1-h3-3pic-2audio", "sop-v1-h3-4pic-2audio", "sop-v1-h3-4pic-1audio"] as const satisfies readonly SopStageId[];
export type V1Template = (typeof V1_TEMPLATES)[number];
/** Picture references (besides the first frame) and audio references each graph binds. */
export const V1_TEMPLATE_CAPACITY: Readonly<Record<V1Template, { pictures: number; audios: number }>> = {
  "sop-v1-h3-3pic-2audio": { pictures: 3, audios: 2 },
  "sop-v1-h3-4pic-2audio": { pictures: 4, audios: 2 },
  "sop-v1-h3-4pic-1audio": { pictures: 4, audios: 1 },
};
/** International first, the cn site as the fallback (the user's standing rule for cloud work, the order A1 uses). */
export const V1_SITE_ORDER: readonly CapabilitySite[] = A1_SITE_ORDER;
/** Native H3 renders its joint audio and video at 24 fps; another delivery rate would relabel the clock without resampling the audio. */
export const V1_NATIVE_FPS = 24;

export interface V1SegmentShape { segment_id: string; characters: number; speakers: number; template: V1Template | null }

/** The graph whose capacity is exactly this shape, or null. */
export function v1TemplateOf(shape: { characters: number; speakers: number }): V1Template | null {
  return V1_TEMPLATES.find(t => V1_TEMPLATE_CAPACITY[t].pictures === shape.characters + 2 && V1_TEMPLATE_CAPACITY[t].audios === shape.speakers) ?? null;
}
export function v1SegmentShapes(planning: SopSegmentsDocument): V1SegmentShape[] {
  return planning.segments.map(s => ({ segment_id: s.id, characters: s.characters.length, speakers: s.speakers.length, template: v1TemplateOf({ characters: s.characters.length, speakers: s.speakers.length }) }));
}
/** What a card says about the segments no graph can make (null when every segment has one). */
export function v1UnsupportedText(shapes: readonly V1SegmentShape[]): string | null {
  const missing = shapes.filter(s => !s.template);
  if (!missing.length) return null;
  const list = missing.slice(0, 4).map(s => `${s.segment_id}（${s.characters} 个角色、${s.speakers} 人说话）`).join("、") + (missing.length > 4 ? ` 等 ${missing.length} 段` : "");
  return `${list}没有能用的镜头视频模板：现有模板只做两个角色且一到两人说话的段，或一个角色两人说话的段`;
}

/** Delivered frames (duration x fps, an integer) and the sampled H3 length (17k + 5, at least the delivered frames). */
export function v1Timing(durationSec: number, fps: number): { delivered: number; sampled: number } {
  const raw = durationSec * fps, delivered = Math.round(raw);
  if (!Number.isSafeInteger(delivered) || delivered <= 0 || Math.abs(raw - delivered) >= 1e-8) throw new Error(`V1_PLAN_NON_INTEGER_DELIVERY_FRAMES: ${durationSec} s at ${fps} fps`);
  const sampled = 5 + 17 * Math.max(0, Math.ceil((delivered - 5) / 17));
  if (sampled > 3600) throw new Error(`V1_PLAN_H3_SAMPLING_FRAME_LIMIT: ${sampled}`);
  return { delivered, sampled };
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** Every seed derives from the base: the same base gives the same plan, a new attempt or round uses another base (the rule A1 uses). */
export const v1Seed = (seedBase: string, taskKey: string): number => Number.parseInt(sha256(`${seedBase}:${taskKey}`).slice(0, 8), 16);

/**
 * The site of a plan: the first of the order on which every graph the plan needs is qualified (one real successful run there). A plan never mixes sites. `states` says where each graph
 * stands on each site, for the card that explains a wait.
 */
export function pickV1Site(needed: readonly V1Template[], entries: Readonly<Partial<Record<V1Template, readonly SopInlineEntry[]>>>, order: readonly CapabilitySite[] = V1_SITE_ORDER):
  { site: CapabilitySite; entries: Partial<Record<V1Template, SopInlineEntry>> } | null {
  for (const site of order) {
    const chosen: Partial<Record<V1Template, SopInlineEntry>> = {};
    for (const template of needed) {
      const entry = entries[template]?.find(item => item.site === site && item.ready && item.state === "qualified");
      if (!entry) break;
      chosen[template] = entry;
    }
    if (needed.every(t => chosen[t])) return { site, entries: chosen };
  }
  return null;
}
export function v1RouteStates(needed: readonly V1Template[], entries: Readonly<Partial<Record<V1Template, readonly SopInlineEntry[]>>>): string {
  return needed.map(t => `${t}（${(entries[t] ?? []).map(e => `${e.site}：${e.state}`).join("，") || "没有条目"}）`).join("；");
}

export interface V1Route { site: CapabilitySite; entry: SopInlineEntry; workflow: SopStageNodeInput["workflow"] }
export interface V1PlanInput {
  /** The run, on V1, with B0 to R1 accepted. */
  run: unknown;
  planning: SopSegmentsDocument;
  /** The render contract R1 accepted (its JSON). */
  render: unknown;
  /** The route of every graph the plan needs: the site, its capability entry and the project's library registration of the stage template. */
  routes: Readonly<Partial<Record<V1Template, V1Route>>>;
  seedBase: string;
  /** Optional retained passed segments from an earlier validated V1 execution (only failed segments are scheduled as new tasks). */
  retained_videos?: SopCloudPlan["retained_videos"];
  /** Checks one media reference of R1 against the project's store (`image` or `audio`); throws when it does not match. */
  verifyMaterial?: (ref: DramaSopArtifactRef, kind: "image" | "audio") => void;
}
export interface V1TaskReport { task_key: string; segment_id: string; template: V1Template; site: CapabilitySite; binding_id: string; seed: number; delivery_frames: number; sampling_frames: number }

type Contract = Record<string, any>;
const PARENTS = ["B0", "T1", "P1", "A1", "S1", "F1", "R1"] as const;
const SEGMENT_FIELDS = ["duration_sec", "scene_id", "characters", "character_states", "speakers", "dialogue", "action", "camera", "audio_mode", "delivery"] as const;
function check(ok: unknown, code: string, detail?: string): asserts ok { if (!ok) throw new Error(`V1_PLAN_${code}${detail ? `: ${detail}` : ""}`); }
const equal = (a: unknown, b: unknown): boolean => snapshotHash(a) === snapshotHash(b);
const isObject = (v: unknown): v is Contract => !!v && typeof v === "object" && !Array.isArray(v);
const idOf = (c: unknown): unknown => (isObject(c) ? c.segment_id ?? c.id : undefined);

/** One segment's task: the checks of `scripts/sop-video-plan.ts` (R1 is P1's segment, compiled the same way, with its references in the frozen order and the accepted F1 first frame), then the inline node. */
function segmentTask(input: V1PlanInput, run: DramaSopRun, render: Contract, index: number): { task: SopCloudPlan["tasks"][number]; report: V1TaskReport } {
  const segment = input.planning.segments[index]!, at = segment.id, contracts: unknown[] = Array.isArray(render.segments) ? render.segments : [render];
  const ci = contracts.findIndex(c => idOf(c) === segment.id), c = contracts[ci] as Contract;
  for (const field of SEGMENT_FIELDS) check(equal(c[field], (segment as Record<string, unknown>)[field]), "R1_DIFFERS_FROM_P1", `${at}:${field}`);
  if (render.schema === "drama-sop-render-v2") {
    const compiled = compileH3RefPrompt(segment, run.stages.find(s => s.stage === "P1")!.outputs.find(o => o.slot === "segments")!.artifact);
    check(c.source_prompt === segment.prompt && c.compiled_prompt === compiled.compiled_prompt && c.prompt === compiled.compiled_prompt && equal(c.prompt_compilation, compiled.prompt_compilation), "R1_COMPILATION_DIFFERS_FROM_P1", at);
  } else check((!render.schema || render.schema === "drama-sop-render-v1") && !c.compiled_prompt && !c.prompt_compilation && c.prompt === segment.prompt, "R1_DIFFERS_FROM_P1", `${at}:prompt`);
  check(segment.audio_mode === "h3_native", "UNSUPPORTED_AUDIO_MODE", `${at}:${segment.audio_mode}`);
  const { output_width: width, output_height: height, fps } = segment.delivery;
  check(fps === V1_NATIVE_FPS, "UNSUPPORTED_NATIVE_FPS", `${at}:${fps}`);
  check([width, height].every(n => n >= 32 && n <= 16384 && n % 32 === 0), "H3_DIMENSIONS", `${at}:${width}x${height}`);
  const { delivered, sampled } = v1Timing(segment.duration_sec, fps);
  check(Array.isArray(c.ref_images) && c.ref_images.length === segment.characters.length + 2 && Array.isArray(c.ref_audios) && c.ref_audios.length === segment.speakers.length, "REFERENCE_COUNTS", at);
  const images = [{ logical_id: segment.id, kind: "storyboard" }, ...segment.characters.map(id => ({ logical_id: id, kind: "character", state_id: segment.character_states[id] })), { logical_id: segment.scene_id, kind: "scene" }];
  for (const [i, ref] of (c.ref_images as unknown[]).entries())
    check(isObject(ref) && ref.logical_id === images[i]!.logical_id && ref.kind === images[i]!.kind && (ref.kind !== "character" || ref.state_id === (images[i] as { state_id?: string }).state_id), "IMAGE_REFERENCE_ORDER", at);
  for (const [i, ref] of (c.ref_audios as unknown[]).entries()) check(isObject(ref) && ref.logical_id === segment.speakers[i] && ref.kind === "voice", "AUDIO_REFERENCE_ORDER", at);
  const first = DramaSopArtifactRef.parse(c.first_frame), slot = index === 0 ? "first_frame" : `first_frame:${segment.id}`;
  const accepted = run.stages.find(s => s.stage === "F1")!.outputs.filter(o => o.slot === slot);
  // The storyboard reference of R1 is the accepted S1 board; the first frame is the accepted F1 first panel.
  check(accepted.length === 1 && equal(first, accepted[0]!.artifact) && c.first_frame_sha256 === first.sha256 && c.first_panel_sha256 === first.sha256, "F1_BINDING", at);
  const template = v1TemplateOf({ characters: segment.characters.length, speakers: segment.speakers.length });
  check(template, "NO_TEMPLATE_FOR_SEGMENT", `${at}:${segment.characters.length} characters, ${segment.speakers.length} speakers`);
  const route = input.routes[template];
  check(route, "NO_ROUTE_FOR_TEMPLATE", template);
  const pointer = (suffix: string) => (Array.isArray(render.segments) ? `/segments/${ci}${suffix}` : suffix);
  const bindings: SopCloudPlan["tasks"][number]["input_bindings"] = [];
  const bind = (port: string, raw: unknown, path: string, kind: "image" | "audio") => {
    input.verifyMaterial?.(DramaSopArtifactRef.parse(raw), kind);
    bindings.push({ port, source: { stage: "R1", slot: "render_contract", pointer: pointer(path) } });
  };
  bind("first_frame", first, "/first_frame", "image");
  (c.ref_images as Contract[]).forEach((ref, i) => bind(`picture_${i + 1}`, ref.artifact, `/ref_images/${i}/artifact`, "image"));
  (c.ref_audios as Contract[]).forEach((ref, i) => bind(`audio_${i + 1}`, ref.artifact, `/ref_audios/${i}/artifact`, "audio"));
  bindings.push({ port: "prompt", source: { stage: "R1", slot: "render_contract", pointer: pointer("/prompt") } });
  const taskKey = `video-${segment.id}`, seed = v1Seed(input.seedBase, taskKey);
  const built = sopStageInlineNode({ id: `v1-${index + 1}-${snapshotHash(segment.id).slice(0, 12)}`, title: `V1 ${segment.id}`, stage: template, site: route.site, entry: route.entry, mode: "qualified", workflow: route.workflow,
    instance_overrides: { width, height, length: sampled, delivery_frames: delivered, delivery_duration_seconds: segment.duration_sec, fps, seed } });
  return {
    task: { task_key: taskKey, workflow_node: built.node, workflow_sha256: snapshotHash(route.workflow), inline_route: built.route, input_bindings: bindings,
      expected_outputs: [{ port: "video", mime: "video/mp4", role: "video", logical_id: segment.id, segment_id: segment.id }] },
    report: { task_key: taskKey, segment_id: segment.id, template, site: route.site, binding_id: built.route.binding_id, seed, delivery_frames: delivered, sampling_frames: sampled },
  };
}

/**
 * The plan and a report of what each task is. Throws with a stable code (`V1_PLAN_...`) when what the run accepted does not fit together: R1 differs from P1, a reference is missing or
 * out of order, a first frame is not the accepted F1 one, or no graph or route fits a segment.
 */
export function buildV1CloudPlan(input: V1PlanInput): { plan: SopCloudPlan; tasks: V1TaskReport[] } {
  const run = DramaSopRun.parse(input.run), render = input.render, ids = input.planning.segments.map(s => s.id);
  check(run.current_stage === "V1", "RUN_NOT_ON_V1", run.current_stage);
  for (const stage of PARENTS) { const record = run.stages.find(s => s.stage === stage); check(record?.status === "accepted" && record.seal_sha256, "PARENT_NOT_ACCEPTED", stage); }
  check(run.stages.find(s => s.stage === "P1")!.outputs.filter(o => o.slot === "segments").length === 1, "P1_SOURCE");
  check(isObject(render), "RENDER_CONTRACT_INVALID");
  const contracts: unknown[] = Array.isArray(render.segments) ? render.segments : [render];
  check(contracts.length === ids.length && contracts.every(isObject) && new Set(contracts.map(idOf)).size === ids.length && ids.every(id => contracts.some(c => idOf(c) === id)), "EXACT_SEGMENT_SCOPE");
  const retainedIds = new Set(input.retained_videos?.video_bindings.map(b => b.segment_id) ?? []);
  const built = ids
    .map((id, index) => (retainedIds.has(id) ? null : segmentTask(input, run, render, index)))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (built.length) check(new Set(built.map(b => b.report.site)).size === 1, "MIXED_SITES");
  return {
    plan: SopCloudPlan.parse({
      schema: "drama-sop-cloud-plan-v2",
      tasks: built.map(b => b.task),
      ...(input.retained_videos ? { retained_videos: input.retained_videos } : {}),
    }),
    tasks: built.map(b => b.report),
  };
}
