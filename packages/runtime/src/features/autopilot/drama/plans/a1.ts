import { createHash } from "node:crypto";
import { SopCloudPlan, type DramaAssetDraft, type SopSegmentsDocument } from "@acp/contract";
import { snapshotHash } from "../../../../execution/json-snapshot.ts";
import type { CapabilitySite } from "../../../../execution/capability-inline-graphs.ts";
import { sopStageInlineNode, type SopInlineEntry, type SopStageNodeInput } from "../../../../sop/sop-stage-inline.ts";
import { preflightVisualCloudPlan } from "../../../../sop/character-identity.ts";
import { a1IdentityContract, a1ScopeOf, a1StyleContract, structuredBibleOf, voiceFrames, voiceRolePrefix, A1_STYLE_POINTER, type A1Scope } from "./a1-scope.ts";

/**
 * The general A1 plan builder (plan section 9.3 step 4): the cloud plan of the role and scene stage, built from what the production accepted (the Bible of B0 and the segments of
 * P1) and what the asset writer described. Every character state,
 * scene and speaker P1 uses gets one task: a Krea 2 text-to-image task (the platform's own canonical graph, compiled for a RunningHub site and submitted inline) for each character state
 * and scene, and a voice task (`sop-a1-voice`) for each speaker. Pure: no model, no provider, no database; the Runtime hands in the capability entries it read and the library
 * registrations of the two stage templates.
 */
export const A1_IMAGE_STAGE = "sop-a1-krea2-t2i" as const;
export const A1_IMAGE_FALLBACK_STAGE = "sop-a1-t2i" as const;
export type A1ImageStage = typeof A1_IMAGE_STAGE | typeof A1_IMAGE_FALLBACK_STAGE;
export const A1_VOICE_STAGE = "sop-a1-voice" as const;
/** Qwen Image 2.1 A1 production sampling steps when falling back from unqualified Krea 2. */
export const A1_QWEN_STEPS = 25 as const;
/** International first, the cn site as the fallback (the user's standing rule for cloud work). */
export const A1_SITE_ORDER: readonly CapabilitySite[] = ["international", "cn"];
/** Characters are made at the 1080p preview size (the user's rule: 2K only after a confirmation), always as a portrait full-body sheet. */
export const A1_IMAGE_SIZE = { width: 1080, height: 1920 } as const;
export type A1ImageRole = "character" | "scene";

/**
 * The preview size of one A1 image. A character is a portrait full-body sheet whatever the episode's frame (a person is taller than wide). A scene is the place a landscape storyboard
 * shows, so it follows the episode's own aspect at the same 1080p preview size as the rest of the platform (portrait 1080×1920, landscape 1920×1080); a frame that is neither falls
 * back to the portrait size, which is what every drama made before 16:9 was made at. Pure.
 */
export function a1ImageSize(role: A1ImageRole, delivery: { output_width: number; output_height: number }): { width: number; height: number } {
  const landscape = delivery.output_width * 9 === delivery.output_height * 16;
  if (role === "scene" && landscape) return { width: A1_IMAGE_SIZE.height, height: A1_IMAGE_SIZE.width };
  return { ...A1_IMAGE_SIZE };
}

export interface A1Route { site: CapabilitySite; entry: SopInlineEntry; workflow: SopStageNodeInput["workflow"]; stage?: A1ImageStage | typeof A1_VOICE_STAGE }
export interface A1PlanInput {
  baselineBytes: Uint8Array;
  planning: SopSegmentsDocument;
  assets: DramaAssetDraft;
  image: A1Route;
  voice: A1Route;
  /** Derives every seed: the same base gives the same plan; a new round or attempt uses another base. */
  seedBase: string;
}
export interface A1TaskReport { task_key: string; role: "character" | "scene" | "voice"; logical_id: string; state_id: string | null; site: CapabilitySite; binding_id: string; seed: number }

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
export const a1Seed = (seedBase: string, taskKey: string): number => Number.parseInt(sha256(`${seedBase}:${taskKey}`).slice(0, 8), 16);

/** The first site of the order whose binding is qualified, or null; `states` says where each site stands, for the card that explains the wait. */
export function pickA1Site(entries: readonly SopInlineEntry[], order: readonly CapabilitySite[] = A1_SITE_ORDER): { entry: SopInlineEntry; site: CapabilitySite } | null {
  for (const site of order) {
    const entry = entries.find(item => item.site === site && item.ready && item.state === "qualified");
    if (entry) return { entry, site };
  }
  return null;
}
export const a1RouteStates = (entries: readonly SopInlineEntry[]): string => entries.map(e => `${e.site}：${e.state}`).join("，") || "没有条目";

/** The plan and a report of what each task is. Throws (with a stable code in the message) when the accepted documents and the writer's descriptions do not fit together. */
export function buildA1CloudPlan(input: A1PlanInput): { plan: SopCloudPlan; tasks: A1TaskReport[]; scope: A1Scope } {
  const { planning, assets, image, voice } = input, baselineSha = sha256(input.baselineBytes), bible = structuredBibleOf(input.baselineBytes), scope = a1ScopeOf(planning);
  const tasks: SopCloudPlan["tasks"] = [], reports: A1TaskReport[] = [];
  const style = a1StyleContract(baselineSha);
  // The delivery frame is shared by every segment (P1 is one episode); it is what a scene image has to look like. Characters stay portrait.
  const delivery = { output_width: planning.segments[0]!.delivery.output_width, output_height: planning.segments[0]!.delivery.output_height };
  const imageStage: A1ImageStage = image.stage === A1_IMAGE_FALLBACK_STAGE ? A1_IMAGE_FALLBACK_STAGE : A1_IMAGE_STAGE;
  const imageNode = (taskKey: string, title: string, seed: number, assetScope: string, size: { width: number; height: number }) => sopStageInlineNode({ id: `a1-${taskKey}`, title, stage: imageStage, site: image.site, entry: image.entry, mode: "qualified", workflow: image.workflow,
    instance_overrides: { asset_scope: assetScope, width: size.width, height: size.height, seed, ...(imageStage === A1_IMAGE_FALLBACK_STAGE ? { steps: A1_QWEN_STEPS } : {}) } });
  const bind = { port: "baseline_style", source: { stage: "B0" as const, slot: "baseline", pointer: A1_STYLE_POINTER } };

  for (const entry of scope.characters) {
    const characterIndex = bible.characters.findIndex(c => c.name === entry.id), character = bible.characters[characterIndex];
    if (!character || !character.visual_states?.some(s => s.state_id === entry.state_id)) throw new Error(`A1_CHARACTER_STATE_NOT_IN_BIBLE: ${entry.id}/${entry.state_id}`);
    const description = assets.characters.find(c => c.id === entry.id && c.state_id === entry.state_id);
    if (!description) throw new Error(`A1_ASSET_SCOPE_MISSING: character ${entry.id}/${entry.state_id}`);
    const key = `image-${entry.id}-${entry.state_id}`, seed = a1Seed(input.seedBase, key), built = imageNode(key, `角色 ${entry.id}（${entry.state_id}）`, seed, description.scope, a1ImageSize("character", delivery));
    tasks.push({ task_key: key, workflow_node: built.node, workflow_sha256: snapshotHash(image.workflow), inline_route: built.route, style_contract: style,
      identity_contract: a1IdentityContract({ characterIndex, id: entry.id, gender: character.gender!, baselineSha256: baselineSha }), input_bindings: [bind],
      expected_outputs: [{ port: "image", mime: "image/png", role: "character", logical_id: entry.id, state_id: entry.state_id }] });
    reports.push({ task_key: key, role: "character", logical_id: entry.id, state_id: entry.state_id, site: image.site, binding_id: built.route.binding_id, seed });
  }
  for (const sceneId of scope.scenes) {
    const description = assets.scenes.find(s => s.id === sceneId);
    if (!description) throw new Error(`A1_ASSET_SCOPE_MISSING: scene ${sceneId}`);
    const key = `image-${sceneId}`, seed = a1Seed(input.seedBase, key), built = imageNode(key, `场景 ${sceneId}`, seed, description.scope, a1ImageSize("scene", delivery));
    tasks.push({ task_key: key, workflow_node: built.node, workflow_sha256: snapshotHash(image.workflow), inline_route: built.route, style_contract: style, input_bindings: [bind],
      expected_outputs: [{ port: "image", mime: "image/png", role: "scene", logical_id: sceneId }] });
    reports.push({ task_key: key, role: "scene", logical_id: sceneId, state_id: null, site: image.site, binding_id: built.route.binding_id, seed });
  }
  for (const speaker of scope.speakers) {
    const characterIndex = bible.characters.findIndex(c => c.name === speaker.id), character = bible.characters[characterIndex];
    if (!character) throw new Error(`A1_SPEAKER_NOT_IN_BIBLE: ${speaker.id}`);
    if (!speaker.text) throw new Error(`A1_SPEAKER_HAS_NO_LINE: ${speaker.id} 在 P1 里被列为说话人，但没有一句台词，做不出音色样本`);
    const key = `voice-${speaker.id}`, seed = a1Seed(input.seedBase, key), frames = voiceFrames(speaker.text);
    const built = sopStageInlineNode({ id: `a1-${key}`, title: `音色 ${speaker.id}`, stage: A1_VOICE_STAGE, site: voice.site, entry: voice.entry, mode: "qualified", workflow: voice.workflow,
      instance_overrides: { role_prefix: voiceRolePrefix({ gender: character.gender!, age_years: character.age_years! }), seed, length: frames, delivery_frames: frames, delivery_duration_seconds: frames / 24 } });
    tasks.push({ task_key: key, workflow_node: built.node, workflow_sha256: snapshotHash(voice.workflow), inline_route: built.route,
      input_bindings: [{ port: "voice_direction", source: { stage: "B0", slot: "baseline", pointer: `/production_bible/characters/${characterIndex}/voice_instruct` } },
        { port: "dialogue", source: { stage: "P1", slot: "segments", pointer: `/segments/${speaker.segment_index}/dialogue/${speaker.dialogue_index}/text` } }],
      expected_outputs: [{ port: "audio", mime: "audio/flac", role: "voice", logical_id: speaker.id }] });
    reports.push({ task_key: key, role: "voice", logical_id: speaker.id, state_id: null, site: voice.site, binding_id: built.route.binding_id, seed });
  }
  const plan = SopCloudPlan.parse({ schema: "drama-sop-cloud-plan-v2", tasks });
  // The producer's own whole-plan admission, run now: a plan the producer would refuse is never frozen into a profile.
  preflightVisualCloudPlan("A1", plan, { baseline: { bytes: Buffer.from(input.baselineBytes), ref: { sha256: baselineSha } } });
  return { plan, tasks: reports, scope };
}
