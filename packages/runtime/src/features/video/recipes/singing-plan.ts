import { createHash } from "node:crypto";
import { SingingPlanInput, SingingPlan, type SingingShot } from "@acp/contract";

/** Pure orchestration manifest. It never submits a provider task or invents an output. */
export function buildSingingPlan(raw: SingingPlanInput): SingingPlan {
  const input = SingingPlanInput.parse(raw);
  const fps = 24 as const;
  // Cover the final fractional frame; the original audio keeps its exact duration.
  const fullFrames = Math.ceil(input.source.duration_seconds * fps - 1e-8);
  const offset = input.source_window?.start_frame ?? 0, endFrame = input.source_window?.end_frame ?? fullFrames;
  if (offset >= fullFrames || endFrame > fullFrames) throw new Error('演唱原音窗口超出完整来源时长');
  const total = endFrame - offset;
  if (total < 1) throw new Error("歌曲不足一帧，不能生成演唱计划");
  const budget = Math.floor(input.max_shot_seconds * fps);
  const contextFrames = input.mode === "continuous" ? 22 : 0;
  if (contextFrames && budget < 39) throw new Error("连续镜头预算至少需要39帧，才能容纳22帧上下文及相位安全的新内容");
  const shots: SingingShot[] = [];
  let cursor = 0;
  while (cursor < total) {
    const context = shots.length ? contextFrames : 0;
    // Any checkpoint used by a later continuation must end at the native grid
    // boundary. Keep its sampled tensor intact: no tail padding and no slicing.
    const capacity = budget - context;
    const hasFollowing = total - cursor > capacity;
    const nativeBudget = Math.floor((budget - 5) / 17) * 17 + 5;
    const delivered = input.mode === "continuous" && hasFollowing ? nativeBudget - context : Math.min(total - cursor, capacity);
    const end = cursor + delivered;
    const sampledLength = end - cursor + context;
    const nativeSampling = Math.max(22, Math.ceil((sampledLength - 5) / 17) * 17 + 5);
    // A fractional final audio frame cannot become reusable native checkpoint context.
    const sampling = nativeSampling + (end === total && offset + total - input.source.duration_seconds * fps > 1e-8 && nativeSampling === sampledLength ? 17 : 0);
    const previous = context ? shots.at(-1)!.shot_id : null;
    shots.push({ shot_id: `shot_${String(shots.length + 1).padStart(3, "0")}`,
      workflow_id: previous ? "h3_singing_continuation" : "h3_singing_single",
      start_frame: cursor, end_frame: end, audio_start_frame: offset + cursor - context,
      audio_end_frame: offset + end, context_frames: context, sampling_frames: sampling,
      delivery_frames: delivered, delivery_window: { start_frame: context, end_frame: context + delivered },
      checkpoint_window: { sampling_frames: sampling, valid_start_frame: context, valid_end_frame: context + delivered,
        source_start_frame: offset + cursor - context, source_end_frame: offset + end, reusable_tail: context + delivered === sampling },
      previous_shot_id: previous, required_outputs: ["video", "video_latent", "audio_latent"], review_required: true });
    cursor = end;
  }
  const stages: SingingPlan["stages"] = [{ id: "source_lock", capability_id: "material.import", workflow_id: null, depends_on: [], gate: "source_lock" }];
  if (input.source_window) stages.push({ id: 'source_window_audio', capability_id: 'audio.trim', workflow_id: 'tool.audio.trim', depends_on: ['source_lock'], gate: null });
  for (const shot of shots) {
    stages.push({ id: `${shot.shot_id}_audio`, capability_id: "audio.trim", workflow_id: "tool.audio.trim", depends_on: ["source_lock"], gate: null });
    stages.push({ id: `${shot.shot_id}_prompt_review`, capability_id: "gate.review", workflow_id: "stage_gate.review",
      depends_on: [`${shot.shot_id}_audio`, ...(shot.previous_shot_id ? [`${shot.previous_shot_id}_review`] : [])], gate: "prompt_review" });
    stages.push({ id: shot.shot_id, capability_id: shot.previous_shot_id ? "video.singing_continuation" : "video.audio_driven_singing", workflow_id: shot.workflow_id,
      depends_on: [`${shot.shot_id}_audio`, `${shot.shot_id}_prompt_review`, ...(shot.previous_shot_id ? [`${shot.previous_shot_id}_review`] : [])], gate: null });
    stages.push({ id: `${shot.shot_id}_review`, capability_id: "gate.review", workflow_id: "stage_gate.review", depends_on: [shot.shot_id], gate: shot.previous_shot_id ? "continuity_review" : "shot_review" });
  }
  const pairs: string[] = [];
  for (let index = 1; index < shots.length; index++) {
    const previous = shots[index - 1]!, current = shots[index]!;
    const id = `pair_${previous.shot_id}_${current.shot_id}`;
    pairs.push(id);
    stages.push({ id, capability_id: "gate.review", workflow_id: "stage_gate.review",
      depends_on: [`${previous.shot_id}_review`, `${current.shot_id}_review`], gate: "continuity_review" });
  }
  stages.push({ id: "assemble", capability_id: "timeline.assembly", workflow_id: "creative.timeline", depends_on: [...shots.map((shot) => `${shot.shot_id}_review`), ...pairs], gate: null });
  stages.push({ id: "final_review", capability_id: "gate.review", workflow_id: "stage_gate.review", depends_on: ["assemble"], gate: "final_review" });
  if (input.upscale !== "none") stages.push({ id: "upscale", capability_id: "video.upscale", workflow_id: input.upscale, depends_on: ["final_review"], gate: null });
  stages.push({ id: "subtitle", capability_id: "subtitle.generate_srt", workflow_id: "r2t2_subtitle_srt", depends_on: [input.source_window ? 'source_window_audio' : 'source_lock'], gate: null });
  stages.push({ id: "subtitle_review", capability_id: "gate.review", workflow_id: "stage_gate.review", depends_on: ["subtitle"], gate: "subtitle_review" });
  stages.push({ id: "delivery", capability_id: "timeline.assembly", workflow_id: "creative.timeline", depends_on: [input.upscale === "none" ? "final_review" : "upscale", "subtitle_review"], gate: null });
  for (const step of stages) if (step.gate) {
    const kind = step.gate === "source_lock" ? "source" : step.gate === "prompt_review" ? "prompt" : step.id.startsWith("pair_") ? "pair" : step.gate === "final_review" ? "final" : step.gate === "subtitle_review" ? "subtitle" : "shot";
    const shot_ids = kind === "pair" ? step.depends_on.map((id) => id.replace(/_review$/, "")) : kind === "prompt" || kind === "shot" ? [step.id.replace(/_(prompt_review|review)$/, "")] : [];
    step.review_scope = { kind, shot_ids, source_sha256: input.source.sha256 };
  }
  const plan_id = createHash("sha256").update(JSON.stringify({ recipe_id: "digital-human-singing@1", ...input, fps, shots, stages })).digest("hex");
  return SingingPlan.parse({ recipe_id: "digital-human-singing@1", skill_id: "digital-human-singing", function_id: "video_generation", capability_id: "video.digital_human_singing", plan_id,
    source: input.source, character: input.character, stage: input.stage, stage_map: input.stage_map,
    ...(input.source_window ? { source_window: input.source_window } : {}),
    profile: input.profile, purpose: input.purpose, mode: input.mode, upscale: input.upscale,
    fps, total_frames: total, frame_duration_seconds: total / fps, shots, stages, execution_status: "planned" });
}

/** Replacing an approved shot invalidates only its continuation chain, then final assembly. */
export function singingInvalidation(plan: SingingPlan, shotId: string): string[] {
  if (!plan.shots.some((shot) => shot.shot_id === shotId)) throw new Error("未找到演唱镜头");
  const affected = new Set([shotId]);
  for (const shot of plan.shots) if (shot.previous_shot_id && affected.has(shot.previous_shot_id)) affected.add(shot.shot_id);
  const pairs = plan.stages.filter((step) => step.id.startsWith("pair_") && step.depends_on.some((id) => affected.has(id.replace(/_review$/, "")))).map((step) => step.id);
  return [...affected, ...[...affected].flatMap((id) => [`${id}_prompt_review`, `${id}_review`]), ...pairs, "assemble", "final_review", ...(plan.upscale !== "none" ? ["upscale"] : []), "delivery"];
}
