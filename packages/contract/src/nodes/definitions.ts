import { z } from "zod";
import { LocalVideoTier } from "../video/local-video-presets.ts";
import { MUSIC_AUDIO_ARTIFACT_ROLES, MusicJobInputReferences } from "../music/music-job.ts";
import { GraphPort, NodeKind, WorkflowIOSchema, type GraphNode, type PortType, type ProjectGraph } from "../schemas/graph.ts";
import { EditScene } from "../schemas/skill-context.ts";
import { ImageEditCapability, ImageEditCropSize, ImageEditOutpaint, HighEditInputLayout } from "../schemas/image-edit.ts";
import { LoraStackEntry } from "../schemas/pipeline.ts";
import { TimelineTracks, TimelineOriginalSong } from "./timeline.ts";
import { SopStageProducerConfig } from "../sop/sop-producer.ts";
import { MusicStemSeparationParameters } from "../music/music-stems.ts";
export { TimelineClip, TimelineTrack, TimelineTracks, TimelineOriginalSong, TimelineEditInput, TimelineEditOperation, TimelineMediaPreview } from "./timeline.ts";

/** Product-level types. A workflow instance still uses workflow.new with pinned workflow_id/revision. */
export const NODE_TYPE_IDS = [
  "material.text", "material.image", "material.video", "material.audio", "creative.timeline", "subject.profile",
  "workflow.new", "stage_gate.review", "delivery.platform",
  "agent.writer", "agent.stylist", "agent.director", "agent.judge", "agent.browser",
  "tool.image.grid", "tool.image.collage", "tool.image.crop_resize", "tool.image.upscale", "tool.image.remove_bg",
  "tool.image.erase", "tool.image.inpaint", "tool.image.outpaint", "tool.video.frames", "tool.video.trim",
  "tool.video.extract_audio", "tool.audio.trim", "tool.audio.master",
  "tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy",
  "tool.music.instrumental_score",
  "tool.sop.stage_producer",
] as const;
export const NodeTypeId = z.enum(NODE_TYPE_IDS);
export type NodeTypeId = z.infer<typeof NodeTypeId>;

export type NodeInputPolicy = "context" | "ports" | "mixed";
export type PortPolicy = "fixed" | "workflow_io" | "generated_outputs" | "mode_dependent";
export type OutputSpec = { port: string; type: PortType; required: boolean };
export type NodeDefinition = {
  type_id: NodeTypeId;
  kind: NodeKind;
  config_version: 1;
  input_policy: NodeInputPolicy;
  port_policy: PortPolicy;
  /** Default port snapshot. Dynamic types derive extra ports from their pinned config. */
  ports: readonly GraphPort[];
  outputs: readonly OutputSpec[];
  /** New-format configuration. Legacy params are decoded separately, never parsed as this schema without migration. */
  config_schema: z.ZodObject<any>;
  default_config: Record<string, unknown>;
};

const input = (name: string, kind: PortType, required = true): GraphPort => ({ name, kind, direction: "in", required });
const output = (name: string, kind: PortType, required = false): GraphPort => ({ name, kind, direction: "out", required });
const positiveDimension = z.number().int().min(64).max(8192);
const count = z.number().int().min(1).max(4);
const aspectRatio = z.enum(["21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"]);
export const BackendSelection = z.object({
  backend_id: z.enum(["comfyui", "runninghub"]),
  profile_ref: z.string().min(1).optional(),
  model_id: z.string().min(1).optional(),
}).strict();
export type BackendSelection = z.infer<typeof BackendSelection>;
const backend = BackendSelection.shape.backend_id;
const nonnegativeSecond = z.number().min(0);
const strictEmpty = z.object({}).strict();
/** Frozen music post-production profile (the values `acp music finish` used before the chain moved into the Runtime).
 * A run with other values is a different derivation and cannot stand in for this profile. */
export const MUSIC_POSTPRODUCTION_STEM_DEFAULTS = { threads: 8, shifts: 1, overlap: 0.25, seed: 0 } as const;
export const MUSIC_POSTPRODUCTION_MIX_DEFAULTS = { vocal: { gain_db: 0, stereo_balance: 0 }, instrumental: { gain_db: -0.75, stereo_balance: 0 }, headroom_dbtp: -3 } as const;
export const MUSIC_POSTPRODUCTION_MASTER_DEFAULTS = { target_lufs: -16, true_peak_dbtp: -1.6, lra_lu: 11 } as const;
const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
// Ranges mirror scripts/music_publisher/stem_mix_master.py (receipt v2); the script stays the final validator.
const stemTrack = z.object({
  gain_db: z.number().min(-36).max(18).optional(),
  stereo_balance: z.number().min(-1).max(1).optional(),
  highpass_hz: z.number().min(20).max(500).optional(),
  eq: z.array(z.object({ hz: z.number().min(20).max(20000), gain_db: z.number().min(-18).max(18), width_octaves: z.number().min(0.1).max(4) }).strict()).max(8).optional(),
  compression: z.object({ threshold_db: z.number().min(-60).max(0), ratio: z.number().min(1).max(10), attack_ms: z.number().min(0.01).max(2000), release_ms: z.number().min(0.01).max(9000) }).strict().optional(),
  gain_automation: z.array(z.object({ time_seconds: z.number().min(0).max(600), gain_db: z.number().min(-24).max(12) }).strict()).min(2).max(128).optional(),
}).strict();
const vocalTrack = stemTrack.extend({
  de_esser: z.object({ intensity: z.number().min(0.01).max(1), max_reduction: z.number().min(0).max(1), frequency_normalized: z.number().min(0.05).max(0.95) }).strict().optional(),
}).strict();
export const MusicStemMixConfig = z.object({ vocal: vocalTrack.optional(), instrumental: stemTrack.optional(), headroom_dbtp: z.number().min(-12).max(-1).optional() }).strict();
export const MusicStemMasterConfig = z.object({
  target_lufs: z.number().min(-40).max(-5).optional(), true_peak_dbtp: z.number().min(-9).max(0).optional(), lra_lu: z.number().min(1).max(50).optional(),
  bus_limiter: z.object({ ceiling_dbtp: z.number().min(-9).max(0), attack_ms: z.number().min(0.1).max(80), release_ms: z.number().min(1).max(8000) }).strict().optional(),
}).strict();
const agentConfig = z.object({
  goal_template: z.string().default(""),
  skill_ids: z.array(z.string().min(1)).default([]),
  subject_id: z.string().optional(),
  subject_version: z.number().int().positive().optional(),
  reference_material_ids: z.array(z.string().min(1)).optional(),
  model_id: z.string().optional(),
  duration_seconds: z.number().int().min(5).max(300).optional(),
  revision_instruction: z.string().optional(),
  criteria_text: z.string().optional(),
}).strict();

function define<Id extends NodeTypeId, Kind extends NodeKind, Schema extends z.ZodObject<any>>(
  type_id: Id,
  kind: Kind,
  input_policy: NodeInputPolicy,
  ports: readonly GraphPort[],
  config_schema: Schema,
  default_config: z.input<Schema>,
  port_policy: PortPolicy = "fixed",
): NodeDefinition & { type_id: Id; kind: Kind; config_schema: Schema; default_config: z.input<Schema> } {
  config_schema.parse(default_config);
  return { type_id, kind, config_version: 1, input_policy, port_policy, ports,
    outputs: ports.filter((port) => port.direction === "out").map((port) => ({ port: port.name, type: port.kind, required: port.required })),
    config_schema, default_config };
}

export const NODE_DEFINITIONS = {
  "material.text": define("material.text", "material", "context", [output("text", "scalar.text")],
    z.object({ text: z.string().default(""), text_format: z.literal("markdown").default("markdown"), skill_ids: z.array(z.string().min(1)).default([]) }).strict(), {}),
  "material.image": define("material.image", "material", "context", [output("image", "material.image")],
    z.object({
      mode: z.enum(["import", "text_to_image", "image_to_image", "image_edit"]),
      edit_scene: EditScene.optional(),
      image_edit_capability: ImageEditCapability.optional(),
      high_edit_input_layout: HighEditInputLayout.optional(),
      native_high_workflow_id: z.string().min(1).optional(),
      native_high_workflow_revision: z.number().int().positive().optional(),
      runninghub_region: z.enum(["cn", "international"]).optional(),
      crop_size: ImageEditCropSize.optional(),
      mask_expand_pixels: z.number().int().min(0).max(256).optional(),
      mask_blend_pixels: z.number().int().min(0).max(256).optional(),
      context_expand_factor: z.number().min(1).max(8).optional(),
      outpaint: ImageEditOutpaint.optional(),
      mask_material_id: z.string().min(1).optional(),
      lora_stack: z.array(LoraStackEntry).optional(),
      workflow_id: z.string().optional(),
      ref_count: z.number().int().min(1).max(10).optional(),
      subject_id: z.string().optional(),
      subject_version: z.number().int().positive().optional(),
      reference_material_ids: z.array(z.string().min(1)).optional(),
      runninghub_workflow_id: z.string().optional(),
      runninghub_prompt_node_id: z.string().optional(),
      denoise: z.number().min(0).max(1).optional(),
      seed: z.number().int().min(0).max(2 ** 32 - 1).optional(),
      steps: z.number().int().min(1).max(200).optional(),
      cfg: z.number().min(0).max(30).optional(),
      backend_id: backend.optional(),
      model_id: z.string().optional(),
      profile_ref: z.string().optional(),
      prompt: z.string().default(""),
      aspect_ratio: aspectRatio,
      width: positiveDimension,
      height: positiveDimension,
      output_count: count,
    }).strict(),
    { mode: "import", aspect_ratio: "1:1", width: 640, height: 640, output_count: 1 }, "mode_dependent"),
  "material.video": define("material.video", "material", "context", [output("video", "material.video")],
    z.object({
      mode: z.enum(["import", "first_frame_to_video"]), backend_id: backend.optional(), model_id: z.string().optional(), profile_ref: z.string().optional(), prompt: z.string().default(""),
      reference_mode: z.enum(["first_last_frames", "reference", "mixed"]).optional(),
      local_video_tier: LocalVideoTier.optional(),
      shot_size: z.enum(["auto", "wide", "medium", "closeup"]).optional(),
      camera_angle: z.enum(["auto", "eye", "high", "low"]).optional(),
      camera_move: z.enum(["auto", "static", "push", "orbit", "pan"]).optional(),
      subject_id: z.string().optional(), subject_version: z.number().int().positive().optional(), reference_material_ids: z.array(z.string().min(1)).optional(),
      runninghub_workflow_id: z.string().optional(), runninghub_prompt_node_id: z.string().optional(),
      runninghub_image_node_id: z.string().optional(), runninghub_duration_node_id: z.string().optional(),
      runninghub_steps_node_id: z.string().optional(), runninghub_seed_node_id: z.string().optional(),
      seed: z.number().int().min(0).max(2 ** 32 - 1).optional(), steps: z.number().int().min(1).max(50).optional(),
      aspect_ratio: aspectRatio, width: positiveDimension, height: positiveDimension, duration_seconds: z.number().min(1).max(600), output_count: count,
    }).strict(),
    { mode: "import", aspect_ratio: "16:9", width: 864, height: 480, duration_seconds: 5, output_count: 1 }, "mode_dependent"),
  "material.audio": define("material.audio", "material", "context", [output("audio", "material.audio")],
    z.object({ mode: z.enum(["import", "tts", "music"]), text: z.string().default(""), voice_id: z.string().optional(), lyrics: z.string().optional(), seed: z.number().int().min(0).max(2 ** 32 - 1).optional(), duration_seconds: z.number().min(1).max(300).optional(), backend_id: backend.optional(),
      music_task: z.enum(["generate", "remix"]).optional(), music_model: z.enum(["yue2", "mulacover"]).optional(), reference_audio_material_id: z.string().optional(), cover_shift: z.number().int().min(-24).max(24).optional(),
      creative_dossier_material_id: z.string().min(1).optional(),
    }).strict(),
    { mode: "import" }, "mode_dependent"),
  "creative.timeline": define("creative.timeline", "assembly", "mixed", [input("video", "material.video", false), input("audio", "material.audio", false), input("subtitle", "material.subtitle", false), output("timeline", "material.timeline"), output("video", "material.video")],
    z.object({ tracks: TimelineTracks.default([]), width: positiveDimension.optional(), height: positiveDimension.optional(), fps: z.number().int().min(1).max(60).optional(), audio_mode: z.enum(["mix", "original_song"]).optional(), original_song: TimelineOriginalSong.optional() }).strict(), {}),
  "subject.profile": define("subject.profile", "subject", "context", [output("subject", "material.subject")],
    z.object({ subject_id: z.string().default(""), subject_version: z.number().int().positive().optional(), subject_kind: z.enum(["person", "animal", "object"]).optional() }).strict(), {}),
  "workflow.new": define("workflow.new", "workflow", "ports", [],
    z.object({ output_count: z.number().int().min(1).max(12).optional(), workflow_id: z.string().default(""), workflow_revision: z.number().int().nonnegative().optional(), runninghub_workflow_id: z.string().regex(/^\d{12,25}$/).optional(), runninghub_region: z.enum(["cn", "international"]).optional(), runninghub_instance_type: z.enum(["default", "plus", "ultra"]).optional(), io_schema: WorkflowIOSchema.optional(), backend_id: backend.optional(), instance_overrides: z.record(z.string(), z.unknown()).optional(), music_inputs: MusicJobInputReferences.optional(), creative_dossier_material_id: z.string().min(1).optional(), normal_yue2_mode: z.enum(["generate_new", "edited_abc_render"]).optional(), normal_yue2_parent_song_id: z.string().min(1).optional(), normal_yue2_parent_version_id: z.string().min(1).optional() }).strict(), {}, "workflow_io"),
  "stage_gate.review": define("stage_gate.review", "stage_gate", "ports", [input("report", "scalar.text"), input("candidate", "material.any"), output("accepted_image", "material.image"), output("accepted_video", "material.video"), output("accepted_audio", "material.audio"), output("record", "scalar.text")],
    z.object({ policy: z.enum(["auto", "require_human"]), min_score: z.number().min(0).max(100), final_delivery: z.boolean().default(false) }).strict(),
    { policy: "require_human", min_score: 80 }),
  "delivery.platform": define("delivery.platform", "delivery", "ports", [input("video", "material.video", false), input("image", "material.image", false), output("receipt", "material.report")],
    z.object({ platforms: z.array(z.enum(["douyin", "kuaishou", "xiaohongshu"])).default([]), mode: z.enum(["draft", "publish"]).default("draft"), publish_transport: z.enum(["official_api", "browser_automation"]).default("official_api"), title: z.string().optional(), description: z.string().optional(), tags: z.array(z.string()).optional(), cover_image_id: z.string().optional(), target_aspect_ratio: z.enum(["9:16", "16:9"]).optional(), platform_specs: z.record(z.string(), z.unknown()).optional() }).strict(), {}),
  "agent.writer": define("agent.writer", "agent", "mixed", [input("theme", "scalar.text"), output("script", "scalar.text", true)], agentConfig, {}),
  "agent.stylist": define("agent.stylist", "agent", "mixed", [input("character", "scalar.text", false), input("ref_image", "material.image", false), output("outfit_1", "material.image"), output("outfit_2", "material.image"), output("hair_1", "material.image"), output("hair_2", "material.image"), output("plan", "scalar.text")], agentConfig, {}),
  "agent.director": define("agent.director", "agent", "mixed", [input("instruction", "scalar.text"), output("script", "scalar.text"), output("timeline", "material.timeline", true), output("plan", "scalar.text")], agentConfig, {}),
  "agent.judge": define("agent.judge", "agent", "mixed", [input("candidate", "material.any"), input("criteria", "scalar.text", false), output("verdict", "scalar.text", true)],
    agentConfig.extend({ judge_questions: z.array(z.unknown()).optional(), review_mode: z.enum(["legacy", "native_av"]).optional(), review_rubric: z.literal("portrait-v1").optional() }).strict(), {}),
  "agent.browser": define("agent.browser", "agent", "mixed", [input("target_url", "scalar.text", false), output("candidates", "scalar.text"), output("media_image", "material.image"), output("media_video", "material.video")],
    agentConfig.extend({ search_query: z.string().default(""), selected_candidate_url: z.string().default(""), target_url: z.string().optional() }).strict(), {}),
  "tool.sop.stage_producer": define("tool.sop.stage_producer", "tool", "ports", [input("source", "scalar.text", false), output("document", "scalar.text", true)], SopStageProducerConfig, { stage: "P1" }),
  "tool.image.grid": define("tool.image.grid", "tool", "ports", [input("image", "material.image"), ...Array.from({ length: 4 }, (_, i) => output(`cell_${i + 1}`, "material.image"))],
    z.object({ rows: z.number().int().min(1).max(9), columns: z.number().int().min(1).max(9) }).strict(), { rows: 2, columns: 2 }, "generated_outputs"),
  "tool.image.collage": define("tool.image.collage", "tool", "ports", [input("image_1", "material.image"), input("image_2", "material.image"), input("image_3", "material.image", false), input("image_4", "material.image", false), output("image", "material.image")],
    z.object({ layout: z.enum(["horizontal", "vertical"]) }).strict(), { layout: "horizontal" }),
  "tool.image.crop_resize": define("tool.image.crop_resize", "tool", "ports", [input("image", "material.image"), output("image", "material.image")],
    z.object({ mode: z.enum(["crop", "resize"]), x: z.number().int().nonnegative().optional(), y: z.number().int().nonnegative().optional(), width: z.number().int().min(1).max(8192).optional(), height: z.number().int().min(1).max(8192).optional(), aspect_ratio: z.enum(["free", "source"]).optional() }).strict(), { mode: "resize", aspect_ratio: "free" }),
  "tool.image.upscale": define("tool.image.upscale", "tool", "ports", [input("image", "material.image"), output("image", "material.image")],
    z.object({ scale: z.number().int().min(2).max(4), model_id: z.string().min(1), backend_id: backend }).strict(), { scale: 2, model_id: "UltraSharp", backend_id: "comfyui" }),
  "tool.image.remove_bg": define("tool.image.remove_bg", "tool", "ports", [input("image", "material.image"), output("image", "material.image")], strictEmpty, {}),
  "tool.image.erase": define("tool.image.erase", "tool", "ports", [input("image", "material.image"), input("mask", "material.mask"), output("image", "material.image")],
    z.object({ method: z.enum(["telea", "ns"]).default("telea"), radius: z.number().int().min(1).max(50).optional() }).strict(), {}),
  "tool.image.inpaint": define("tool.image.inpaint", "tool", "ports", [input("image", "material.image"), input("mask", "material.mask"), output("image", "material.image")],
    z.object({ prompt: z.string().default(""), edit_strength: z.number().min(0).max(1).default(0.3) }).strict(), {}),
  "tool.image.outpaint": define("tool.image.outpaint", "tool", "ports", [input("image", "material.image"), output("image", "material.image")],
    z.object({ prompt: z.string().default(""), width: positiveDimension.optional(), height: positiveDimension.optional() }).strict(), {}),
  "tool.video.frames": define("tool.video.frames", "tool", "ports", [input("video", "material.video"), output("frame_1", "material.image")],
    z.object({ time_seconds: nonnegativeSecond, interval_seconds: z.number().min(0.001).optional(), count: z.number().int().min(1).max(9) }).strict(), { time_seconds: 0, count: 1 }, "generated_outputs"),
  "tool.video.trim": define("tool.video.trim", "tool", "ports", [input("video", "material.video"), output("video", "material.video")],
    z.object({ start_seconds: nonnegativeSecond, end_seconds: nonnegativeSecond.optional(), video_codec: z.enum(["h264", "hevc"]), crf: z.number().int().min(0).max(51) }).strict(), { start_seconds: 0, video_codec: "h264", crf: 23 }),
  "tool.video.extract_audio": define("tool.video.extract_audio", "tool", "ports", [input("video", "material.video"), output("audio", "material.audio")], strictEmpty, {}),
  "tool.audio.master": define("tool.audio.master", "tool", "ports", [input("audio", "material.audio"), output("audio", "material.audio", true), output("report", "material.report", true)],
    z.object({ target_lufs: z.number().min(-70).max(-5).default(-16), target_true_peak_dbtp: z.number().min(-9).max(0).default(-1.5), target_lra_lu: z.number().min(1).max(50).default(11) }).strict(), { target_lufs: -16, target_true_peak_dbtp: -1.5, target_lra_lu: 11 }),
  "tool.audio.trim": define("tool.audio.trim", "tool", "ports", [input("audio", "material.audio"), output("audio", "material.audio")],
    z.object({ start_seconds: nonnegativeSecond, end_seconds: nonnegativeSecond.optional(), format: z.enum(["wav", "mp3", "aac"]), bit_depth: z.union([z.literal(16), z.literal(24)]).optional().describe("WAV output bit depth; omitted keeps the existing 16-bit default") }).strict(), { start_seconds: 0, format: "wav" }),
  // htdemucs defaults to CPU; explicit legacy collection retains the two raw stems as additional outputs.
  "tool.audio.separate_stems": define("tool.audio.separate_stems", "tool", "ports", [input("audio", "material.audio"), output("vocal", "material.audio", true), output("instrumental", "material.audio", true), output("report", "material.report", true)],
    MusicStemSeparationParameters.extend({ retain_raw_stems: z.boolean().optional() }).strict(),
    { ...MUSIC_POSTPRODUCTION_STEM_DEFAULTS }),
  // scripts/music_publisher/stem_mix_master.py (receipt v2): fixed stem mix plus measured two-pass master.
  "tool.audio.mix_master": define("tool.audio.mix_master", "tool", "ports", [input("original_audio", "material.audio"), input("vocal", "material.audio"), input("instrumental", "material.audio"), output("master", "material.audio", true), output("mix", "material.audio", true), output("mix_float", "material.audio", true), output("report", "material.report", true)],
    z.object({ mix: MusicStemMixConfig.default(() => fresh(MUSIC_POSTPRODUCTION_MIX_DEFAULTS)), master: MusicStemMasterConfig.default(() => fresh(MUSIC_POSTPRODUCTION_MASTER_DEFAULTS)) }).strict(),
    { mix: fresh(MUSIC_POSTPRODUCTION_MIX_DEFAULTS), master: fresh(MUSIC_POSTPRODUCTION_MASTER_DEFAULTS) }),
  // FLAC mono 16 kHz copy for native-audio review only; its duration/size check is recorded in the output metadata.
  "tool.audio.listening_copy": define("tool.audio.listening_copy", "tool", "ports", [input("audio", "material.audio"), output("audio", "material.audio", true)], strictEmpty, {}),
  "tool.music.instrumental_score": define("tool.music.instrumental_score", "tool", "ports", [input("abc", "scalar.text"), output("abc", "scalar.text", true), output("report", "material.report", true)], strictEmpty, {}),
} satisfies Readonly<Record<NodeTypeId, NodeDefinition>>;

export type NodeConfigByType = { [K in NodeTypeId]: z.output<(typeof NODE_DEFINITIONS)[K]["config_schema"]> };

export function outputsForNodeConfig(typeId: NodeTypeId, config: unknown): OutputSpec[] {
  return portsForNodeConfig(typeId, config).filter((port) => port.direction === "out")
    .map((port) => ({ port: port.name, type: port.kind, required: port.required }));
}

export function getNodeDefinition(typeId: string): NodeDefinition | undefined {
  const parsed = NodeTypeId.safeParse(typeId);
  return parsed.success ? NODE_DEFINITIONS[parsed.data] : undefined;
}

export function nodeConfigSemanticIssues(typeId: NodeTypeId, config: Record<string, unknown>): string[] {
  const issues: string[] = [];
  if (typeId === "tool.image.grid" && Number(config.rows) * Number(config.columns) > 9) {
    issues.push("rows × columns must not exceed 9 cells for the current executor");
  }
  if (typeId === "material.image" || typeId === "material.video") {
    const mode = String(config.mode);
    const backendId = config.backend_id;
    if (backendId !== undefined && backendId !== "comfyui" && backendId !== "runninghub") issues.push("backend_id must identify comfyui or runninghub");
    if (mode !== "import") {
      if (!backendId) issues.push("backend_id is required for generation");
      const hasWorkflow = typeof config.workflow_id === "string" && config.workflow_id.trim();
      const hasProfile = typeof config.profile_ref === "string" && config.profile_ref.trim();
      if (!hasWorkflow && !hasProfile) issues.push("profile_ref is required for generation");
      if (Number(config.width) > 4096 || Number(config.height) > 4096) issues.push("generated dimensions must not exceed 4096 pixels");
    }
    if (typeId === "material.image" && backendId === "runninghub" && mode !== "import" && mode !== "text_to_image") {
      const nativeHigh = mode === "image_edit" && config.image_edit_capability === "high_res_local_edit" && config.high_edit_input_layout;
      if (!nativeHigh) issues.push("runninghub image-to-image and edit input mapping is not connected");
      else if (!config.native_high_workflow_id || !Number.isInteger(config.native_high_workflow_revision) || !["cn", "international"].includes(String(config.runninghub_region))) issues.push("native high edit requires fixed workflow revision and explicit region");
    }
    if (typeId === "material.image" && config.high_edit_input_layout && (mode !== "image_edit" || config.image_edit_capability !== "high_res_local_edit")) issues.push("native high input layout only applies to high_res_local_edit");
    if (typeId === "material.video" && mode === "first_frame_to_video" && (!Number.isFinite(Number(config.duration_seconds)) || Number(config.duration_seconds) < 5 || Number(config.duration_seconds) > 15 || Math.abs(Number(config.duration_seconds) * 100 - Math.round(Number(config.duration_seconds) * 100)) > 1e-7)) {
      issues.push("video generation duration must be 5 to 15 seconds with at most two decimal places");
    }
  }
  if (typeId === "workflow.new" && config.backend_id === "runninghub") {
    if (!String(config.workflow_id ?? "").trim()) issues.push("cloud workflow requires a fixed local workflow_id");
    if (!Number.isInteger(config.workflow_revision) || Number(config.workflow_revision) < 1) issues.push("cloud workflow requires workflow_revision >= 1");
    if (!/^\d{12,25}$/.test(String(config.runninghub_workflow_id ?? ""))) issues.push("cloud workflow requires an explicit runninghub_workflow_id");
    const io = config.io_schema as z.infer<typeof WorkflowIOSchema> | undefined;
    if (!io?.outputs.some((port) => !port.advanced)) issues.push("cloud workflow requires named artifact outputs in pinned io_schema");
    if (io) {
      const overrides = config.instance_overrides as Record<string, unknown> | undefined;
      for (const port of io.inputs.filter((entry) => !entry.advanced || Object.hasOwn(overrides ?? {}, entry.port))) {
        if (port.bind.kind !== "widget") issues.push(`cloud workflow input ${port.port} requires an explicit widget binding`);
      }
      for (const port of io.outputs.filter((entry) => !entry.advanced)) {
        if (port.bind.kind !== "artifact") issues.push(`cloud workflow output ${port.port} requires an explicit artifact binding`);
      }
      for (const name of Object.keys(overrides ?? {})) if (!io.inputs.some((port) => port.port === name)) {
        issues.push(`cloud workflow override ${name} is not a declared named input`);
      }
    }
  }
  if (typeId === "tool.image.upscale" && (config.backend_id !== "comfyui" || config.model_id !== "UltraSharp")) {
    issues.push("upscale executor currently supports comfyui and UltraSharp only");
  }
  return issues;
}

/** Derives the persisted port snapshot from one validated canonical configuration. */
export function portsForNodeConfig(typeId: NodeTypeId, rawConfig: unknown): GraphPort[] {
  const definition = NODE_DEFINITIONS[typeId];
  const config = definition.config_schema.parse(rawConfig) as Record<string, unknown>;
  const semanticIssues = nodeConfigSemanticIssues(typeId, config);
  if (semanticIssues.length) throw new Error(semanticIssues.join("; "));
  if (typeId === 'tool.audio.separate_stems' && config.retain_raw_stems === true) return [
    ...definition.ports.map(port => ({ ...port })), output('vocal_raw', 'material.audio', true), output('instrumental_raw', 'material.audio', true),
  ];
  if (typeId === 'creative.timeline') {
    const ports = definition.ports.map(port => ({ ...port }));
    for (const track of TimelineTracks.parse(config.tracks)) for (const clip of track.clips) {
      if (clip.source_port && !ports.some(port => port.direction === 'in' && port.name === clip.source_port))
        ports.push(input(clip.source_port, `material.${track.kind}`, true));
    }
    return ports;
  }
  if (typeId === "tool.sop.stage_producer") {
    if (config.stage === "V1") {
      const ids = config.segment_ids as string[] | undefined;
      if (!ids || new Set(ids).size !== ids.length) throw new Error("V1 requires frozen unique segment_ids");
      return ids.flatMap((id, i) => [output(i === 0 ? "video" : `video:${id}`, "material.video", true), output(i === 0 ? "document" : `segment_contract:${id}`, "scalar.text", true)]);
    }
    if (config.stage === "F1") {
      const ids = config.segment_ids as string[] | undefined;
      if (!ids || new Set(ids).size !== ids.length) throw new Error("F1 requires frozen unique segment_ids");
      return ids.flatMap((id, i) => [output(i === 0 ? "first_frame" : `first_frame:${id}`, "material.image", true), output(i === 0 ? "first_panel" : `first_panel:${id}`, "material.image", true)]);
    }
    if (config.stage === "E1") return [output("episode", "material.video", true), output("document", "scalar.text", true)];
  }
  if (definition.port_policy === "workflow_io") {
    const io = config.io_schema as z.infer<typeof WorkflowIOSchema> | undefined;
    if (!io) return [];
    return [...io.inputs, ...io.outputs].filter((port) => !port.advanced).map((port) => ({
      name: port.port, kind: port.type, direction: port.direction, required: port.required,
    }));
  }
  if (definition.port_policy === "mode_dependent") {
    const mode = String(config.mode);
    if (typeId === "material.image") {
      const ports: GraphPort[] = [];
      if (mode !== "import") {
        ports.push(input("text", "scalar.text", false));
      }
      if (mode === "image_to_image") {
        ports.push(input("image", "material.image"));
      } else if (mode === "image_edit") {
        const scene = config.edit_scene as string | undefined;
        if (config.high_edit_input_layout && config.image_edit_capability === "high_res_local_edit") {
          const layout = HighEditInputLayout.parse(config.high_edit_input_layout);
          ports.push(input("image", "material.image"), input("mask", "material.image"));
          for (let i = 1; i <= layout.replacement_count; i++) ports.push(input(layout.replacement_count === 1 ? "ref_image" : `ref_image_${i}`, "material.image"));
        } else if (config.image_edit_capability) {
          ports.push(input("image", "material.image"));
          ports.push(input("ref_image", "material.image", false));
          if (config.image_edit_capability === "high_res_local_edit") ports.push(input("mask", "material.image", false));
        } else if (scene === "head_swap" || scene === "outfit_swap") {
          ports.push(input("image", "material.image"));
          ports.push(input("ref_image", "material.image"));
        } else if (scene === "multi_ref") {
          const n = typeof config.ref_count === "number" && config.ref_count > 0 ? Number(config.ref_count) : 2;
          ports.push(input("image", "material.image"));
          if (n === 2) {
            ports.push(input("ref_image", "material.image"));
          } else {
            for (let i = 1; i < n; i++) {
              ports.push(input(`ref_image_${i}`, "material.image"));
            }
          }
        } else {
          ports.push(input("image", "material.image"));
        }
      }
      ports.push(output("image", "material.image"));
      return ports;
    }
    if (typeId === "material.video") return [
      ...(mode === "first_frame_to_video" ? [input("text", "scalar.text", false), input("first_frame", "material.image"),
        ...(config.backend_id === "comfyui" && config.profile_ref !== "combat.production" ? [input("last_frame", "material.image", false), input("ref_image", "material.image", false)] : [])] : []),
      output("video", "material.video"),
    ];
    if (typeId === "material.audio") return [
      ...(mode === "import" ? [] : [input("text", "scalar.text", false)]),
      ...(mode === "music" && config.music_task === "remix" ? [input("reference_audio", "material.audio", !config.reference_audio_material_id)] : []),
      output("audio", "material.audio"),
      ...(mode === "music" && config.music_task !== "remix" ? [output("original_audio", "material.audio"), output("manifest", "material.report"),
        ...MUSIC_AUDIO_ARTIFACT_ROLES.filter(role => role !== "audio").map(role => output(role, role === "abc" ? "scalar.text" : "material.report"))] : []),
    ];
  }
  if (typeId === "tool.image.grid") {
    const cells = Number(config.rows) * Number(config.columns);
    return [input("image", "material.image"), ...Array.from({ length: cells }, (_, index) => output(`cell_${index + 1}`, "material.image"))];
  }
  if (typeId === "tool.video.frames") {
    const frames = Number(config.count);
    return [input("video", "material.video"), ...Array.from({ length: frames }, (_, index) => output(`frame_${index + 1}`, "material.image"))];
  }
  return definition.ports.map((port) => ({ ...port }));
}

/** New storage shape. It is not accepted by GraphPatch until its executor bridge is ready. */
export const CanonicalNode = z.object({
  id: z.string().min(1),
  type_id: NodeTypeId,
  config_version: z.literal(1),
  kind: NodeKind,
  title: z.string().min(1),
  config: z.record(z.string(), z.unknown()),
  ports: z.array(GraphPort),
  material_id: z.string().min(1).optional(),
}).strict().superRefine((node, context) => {
  const definition = NODE_DEFINITIONS[node.type_id];
  if (node.kind !== definition.kind) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["kind"], message: `Expected ${definition.kind} for ${node.type_id}` });
  }
  const parsed = definition.config_schema.safeParse(node.config);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["config", ...issue.path], message: issue.message });
    }
    return;
  }
  const semanticIssues = nodeConfigSemanticIssues(node.type_id, parsed.data as Record<string, unknown>);
  if (semanticIssues.length) {
    for (const message of semanticIssues) context.addIssue({ code: z.ZodIssueCode.custom, path: ["config"], message });
    return;
  }
  const expectedPorts = portsForNodeConfig(node.type_id, parsed.data);
  const names = new Set(expectedPorts.map((port) => `${port.direction}:${port.name}`));
  if (names.size !== expectedPorts.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["config", "io_schema"], message: "Derived ports contain duplicate names" });
  }
  const samePorts = node.ports.length === expectedPorts.length && node.ports.every((port, index) => {
    const expected = expectedPorts[index];
    return expected && port.name === expected.name && port.kind === expected.kind && port.direction === expected.direction && port.required === expected.required;
  });
  if (!samePorts) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["ports"], message: "Ports must match the pinned node configuration" });
  }
});
export type CanonicalNode = z.infer<typeof CanonicalNode>;

/** Reads old graph nodes without changing their params or guessing unknown types. */
export function identifyLegacyNode(node: GraphNode): { definition?: NodeDefinition; legacy_type_id: string | null; reason?: string } {
  const raw = typeof node.params.type_id === "string" ? node.params.type_id : null;
  if (raw?.startsWith("workflow.") && raw !== "workflow.new" && node.kind === "workflow" && !String(node.params.workflow_id ?? "").trim()) {
    return { legacy_type_id: raw, reason: "WORKFLOW_ID_REQUIRED" };
  }
  const canonical = raw?.startsWith("workflow.") && node.kind === "workflow" ? "workflow.new" : raw;
  const definition = canonical ? getNodeDefinition(canonical) : undefined;
  if (!definition) return { legacy_type_id: raw, reason: "UNKNOWN_NODE_TYPE" };
  if (definition.kind !== node.kind) return { legacy_type_id: raw, reason: "NODE_KIND_MISMATCH" };
  return { definition, legacy_type_id: raw };
}

export type LegacyConfigProjection = {
  definition?: NodeDefinition;
  config?: Record<string, unknown>;
  /** Keys deliberately not moved into the execution config; the original node remains untouched. */
  legacy_only_keys: string[];
  issues: string[];
};

export type LegacyProjectionOptions = {
  /** Explicit deployment decision; never infer a provider from a location label. */
  backend_locations?: Partial<Record<"local" | "cloud", "comfyui" | "runninghub">>;
};

/** Pure read projection for migration previews. Never writes to a graph or drops the original params. */
export function projectLegacyNodeConfig(node: GraphNode, options: LegacyProjectionOptions = {}): LegacyConfigProjection {
  const identity = identifyLegacyNode(node);
  if (!identity.definition) {
    return { legacy_only_keys: Object.keys(node.params).sort(), issues: [identity.reason ?? "UNKNOWN_NODE_TYPE"] };
  }
  const definition = identity.definition;
  const keys = new Set(Object.keys(definition.config_schema.shape ?? {}));
  const candidate: Record<string, unknown> = { ...definition.default_config };
  const consumed = new Set<string>();
  for (const key of keys) {
    if (Object.hasOwn(node.params, key)) {
      candidate[key] = node.params[key];
      consumed.add(key);
    }
  }
  const alias = (to: string, from: string) => {
    if (keys.has(to) && !Object.hasOwn(node.params, to) && Object.hasOwn(node.params, from)) {
      candidate[to] = node.params[from];
      consumed.add(from);
    }
  };
  alias("backend_id", "preferred_backend");
  alias("backend_id", "backend");
  alias("model_id", "model");
  alias("duration_seconds", "runninghub_duration_seconds");
  alias("prompt", "text");
  const rawBackend = candidate.backend_id;
  if (rawBackend === "local" || rawBackend === "cloud") {
    const resolved = options.backend_locations?.[rawBackend];
    if (resolved) candidate.backend_id = resolved;
  }
  const parsed = definition.config_schema.safeParse(candidate);
  const issues = parsed.success
    ? nodeConfigSemanticIssues(definition.type_id, parsed.data as Record<string, unknown>)
    : parsed.error.issues.map((issue: z.ZodIssue) => `${issue.path.join(".") || "config"}: ${issue.message}`);
  if (typeof candidate.backend_id === "string" && ["local", "cloud"].includes(candidate.backend_id)) {
    issues.push("backend_id: legacy location alias requires explicit adapter resolution before new-format write");
  }
  const materialParam = node.params.material_id;
  if (typeof materialParam === "string" && node.material_id && materialParam !== node.material_id) {
    issues.push("material_id: top-level material binding conflicts with legacy params.material_id");
  }
  if (typeof node.params.model === "string" && typeof node.params.model_id === "string" && node.params.model !== node.params.model_id) {
    issues.push("model_id: legacy model differs from explicit model_id");
  }
  if (definition.type_id === "material.video" && node.params.length !== undefined && parsed.success) {
    const expected = Math.round(Number(parsed.data.duration_seconds) * 24) + 4;
    if (!Number.isInteger(node.params.length) || node.params.length !== expected) issues.push("length: legacy frame count differs from explicit duration_seconds");
  }
  return {
    definition,
    config: parsed.success ? parsed.data as Record<string, unknown> : undefined,
    legacy_only_keys: Object.keys(node.params).filter((key) => key !== "type_id" && !consumed.has(key)).sort(),
    issues,
  };
}

export type LegacyFieldRole = "presentation" | "material_binding" | "agent_compat" | "migration_compat" | "execution_compat" | "inactive_legacy" | "unreviewed";
const LEGACY_FIELD_ROLES: Readonly<Record<string, LegacyFieldRole>> = {
  label: "presentation",
  background_color: "presentation",
  instance_name: "presentation",
  mime: "presentation",
  material_id: "material_binding",
  agent_role: "agent_compat",
  role: "migration_compat",
  length: "execution_compat",
  model: "execution_compat",
  resolution_override: "inactive_legacy",
};

export type LegacyCanonicalPreview = {
  /** Exact old node is retained, including fields not represented by the canonical schema. */
  source_node: GraphNode;
  canonical_node?: CanonicalNode;
  legacy_fields: Array<{ key: string; role: LegacyFieldRole }>;
  port_changes: { removed: string[]; added: string[]; changed: string[] };
  issues: string[];
  ready_for_copy: boolean;
};

/** A lossless, read-only preview. Caller must keep source_node in a copy migration receipt. */
export function previewLegacyCanonicalNode(node: GraphNode, options: LegacyProjectionOptions = {}): LegacyCanonicalPreview {
  const projection = projectLegacyNodeConfig(node, options);
  const issues = [...projection.issues];
  const legacyFields = projection.legacy_only_keys.map((key) => ({ key, role: LEGACY_FIELD_ROLES[key] ?? "unreviewed" as LegacyFieldRole }));
  for (const item of legacyFields) if (item.role === "unreviewed") issues.push(`${item.key}: legacy field has no reviewed disposition`);
  const emptyChanges = { removed: [] as string[], added: [] as string[], changed: [] as string[] };
  if (!projection.definition || !projection.config) {
    return { source_node: structuredClone(node), legacy_fields: legacyFields, port_changes: emptyChanges, issues, ready_for_copy: false };
  }
  let expectedPorts: GraphPort[];
  try {
    expectedPorts = portsForNodeConfig(projection.definition.type_id, projection.config);
  } catch (error) {
    issues.push(`ports: ${error instanceof Error ? error.message : String(error)}`);
    return { source_node: structuredClone(node), legacy_fields: legacyFields, port_changes: emptyChanges, issues, ready_for_copy: false };
  }
  const key = (port: GraphPort) => `${port.direction}:${port.name}`;
  const oldPorts = new Map(node.ports.map((port) => [key(port), port]));
  const newPorts = new Map(expectedPorts.map((port) => [key(port), port]));
  const removed = [...oldPorts.keys()].filter((name) => !newPorts.has(name));
  const added = [...newPorts.keys()].filter((name) => !oldPorts.has(name));
  const changed = [...oldPorts.keys()].filter((name) => {
    const oldPort = oldPorts.get(name);
    const newPort = newPorts.get(name);
    return oldPort && newPort && (oldPort.kind !== newPort.kind || oldPort.required !== newPort.required);
  });
  if (removed.length || added.length || changed.length) issues.push("ports: legacy port snapshot differs from canonical configuration; review connected edges before copying");
  const materialId = node.material_id ?? (typeof node.params.material_id === "string" && node.params.material_id.trim() ? node.params.material_id : undefined);
  const candidate = {
    id: node.id,
    type_id: projection.definition.type_id,
    config_version: 1 as const,
    kind: node.kind,
    title: node.title,
    config: projection.config,
    ports: expectedPorts,
    ...(materialId ? { material_id: materialId } : {}),
  };
  const parsed = CanonicalNode.safeParse(candidate);
  if (!parsed.success) issues.push(...parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`));
  return {
    source_node: structuredClone(node),
    canonical_node: parsed.success ? parsed.data : undefined,
    legacy_fields: legacyFields,
    port_changes: { removed, added, changed },
    issues,
    ready_for_copy: parsed.success && issues.length === 0,
  };
}

export type LegacyGraphCanonicalPreview = {
  /** Exact source graph is retained for copy migration and rollback receipts. */
  source_graph: ProjectGraph;
  nodes: LegacyCanonicalPreview[];
  port_updates: Array<{ node_id: string; changes: LegacyCanonicalPreview["port_changes"]; connected_edge_ids: string[]; connected_context_link_ids: string[] }>;
  blocking_issues: string[];
  ready_for_copy: boolean;
};

/** Graph-aware preview: disconnected legacy port changes can be copied, connected ones need a mapping. */
export function previewLegacyCanonicalGraph(graph: ProjectGraph, options: LegacyProjectionOptions = {}): LegacyGraphCanonicalPreview {
  const previews = graph.nodes.map((node) => previewLegacyCanonicalNode(node, options));
  const blockingIssues: string[] = [];
  const portUpdates: LegacyGraphCanonicalPreview["port_updates"] = [];
  for (const preview of previews) {
    const nodeId = preview.source_node.id;
    const changedKeys = [...preview.port_changes.removed, ...preview.port_changes.changed];
    const affectedEdges = (graph.edges ?? []).filter((edge) => changedKeys.some((key) =>
      key === `out:${edge.from_port}` && edge.from_node === nodeId || key === `in:${edge.to_port}` && edge.to_node === nodeId));
    const affectedContextLinks = (graph.context_links ?? []).filter((link) =>
      link.from_node === nodeId && changedKeys.includes(`out:${link.from_port}`));
    if (preview.port_changes.removed.length || preview.port_changes.added.length || preview.port_changes.changed.length) {
      portUpdates.push({ node_id: nodeId, changes: preview.port_changes, connected_edge_ids: affectedEdges.map((edge) => edge.id), connected_context_link_ids: affectedContextLinks.map((link) => link.id) });
    }
    for (const issue of preview.issues) {
      if (issue.startsWith("ports: legacy port snapshot differs") && affectedEdges.length === 0 && affectedContextLinks.length === 0) continue;
      blockingIssues.push(`${nodeId}: ${issue}`);
    }
    if (!preview.canonical_node) blockingIssues.push(`${nodeId}: no valid canonical node candidate`);
    if (affectedEdges.length || affectedContextLinks.length) blockingIssues.push(`${nodeId}: connected legacy ports require explicit edge mapping`);
  }
  return {
    source_graph: structuredClone(graph),
    nodes: previews,
    port_updates: portUpdates,
    blocking_issues: [...new Set(blockingIssues)],
    ready_for_copy: blockingIssues.length === 0,
  };
}
