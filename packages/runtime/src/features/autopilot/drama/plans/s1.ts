import { createHash } from "node:crypto";
import { SopCloudPlan, SopSegmentsDocument, mediaSizeForMegapixels, type DramaSopArtifactRef } from "@acp/contract";
import { snapshotHash } from "../../../../execution/json-snapshot.ts";
import type { CapabilitySite } from "../../../../execution/capability-inline-graphs.ts";
import { sopStageInlineNode, type SopInlineEntry, type SopStageNodeInput } from "../../../../sop/sop-stage-inline.ts";
import { preflightVisualCloudPlan } from "../../../../sop/character-identity.ts";
import { preflightS1StoryboardPlan } from "../../../../sop/s1-storyboard-preflight.ts";
import { GENERIC_TWO_HANDER, threeRefRoles, type ThreeRefRole } from "../../../../sop/generic-storyboard-projection.ts";
import { A1_SITE_ORDER, a1RouteStates, a1Seed, pickA1Site } from "./a1.ts";
import { A1_STYLE_POINTER } from "./a1-scope.ts";

/**
 * The general S1 plan builder (plan section 9.3 step 5): the cloud plan of the storyboard stage, one storyboard still per accepted P1 segment, drawn by the three-reference graph
 * `sop-s1-three-ref` (the platform's canonical graph, compiled for a RunningHub site and submitted inline) and projected by `generic-two-hander-v1` (the segment's action and camera, the
 * baseline's visual style, the approved A1 images of the segment's people and its scene).
 * Pure: no model, no provider, no database; the Runtime hands in the accepted documents with their references, the capability entry it read and the library registration of the template.
 */
export const S1_STAGE = "sop-s1-three-ref" as const;
/** International first, the cn site as the fallback (the same rule as A1). */
export const S1_SITE_ORDER: readonly CapabilitySite[] = A1_SITE_ORDER;
/** The template's reference image ports, in the order its text encoder numbers them (image 1, 2, 3). */
export const S1_REFERENCE_PORTS = ["character_a", "character_b", "scene"] as const;
export const pickS1Site = (entries: readonly SopInlineEntry[]) => pickA1Site(entries, S1_SITE_ORDER);
export const s1RouteStates = a1RouteStates;
/** Same derivation as A1: the same base gives the same seeds; another attempt uses another base. */
export const s1Seed = a1Seed;

export interface S1Source { bytes: Buffer; ref: DramaSopArtifactRef }
export interface S1Route { site: CapabilitySite; entry: SopInlineEntry; workflow: SopStageNodeInput["workflow"] }
export interface S1PlanInput {
  projectId: string;
  /** The accepted B0 baseline, P1 segments and A1 assets of the run, each with its reference. */
  baseline: S1Source; planning: S1Source; assets: S1Source;
  route: S1Route;
  seedBase: string;
}
export interface S1Reference { port: ThreeRefRole["port"]; kind: ThreeRefRole["kind"]; logical_id: string; state_id: string | null; binding_index: number }
export interface S1TaskReport { task_key: string; segment_id: string; characters: string[]; references: S1Reference[]; site: CapabilitySite; binding_id: string; seed: number }
export interface S1SegmentRefs { segment_index: number; segment_id: string; characters: string[]; references: S1Reference[] }
/** What `storyboard.s1_plan` leaves behind: the frozen cloud plan of one S1 attempt, what each task is, the seed base and the site. `storyboard.s1` carries the plan in its own intent. */
export interface S1PlanResult { plan: SopCloudPlan; tasks: S1TaskReport[]; seed_base: string; site: CapabilitySite }

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fail = (code: string, detail: string): never => { throw new Error(`${code}: ${detail}`); };
const RATIO_LABELS: Record<string, string> = { "9:16": "9:16 (Portrait Widescreen)", "16:9": "16:9 (Widescreen)", "1:1": "1:1 (Square)", "3:4": "3:4 (Portrait Standard)", "4:3": "4:3 (Standard)" };
const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** The template's size parameters for a delivery size: the aspect label of its resolution selector and the megapixels that give exactly that size (the storyboard is the first frame of the shot). */
export function s1Geometry(delivery: { output_width: number; output_height: number }): { aspect_ratio: string; megapixels: number } {
  const { output_width: w, output_height: h } = delivery, g = gcd(w, h), ratio = `${w / g}:${h / g}`, label = RATIO_LABELS[ratio];
  const megapixels = Math.round((w * h / (1024 * 1024)) * 10_000) / 10_000;
  if (!label) return fail("S1_GEOMETRY_UNSUPPORTED", `画幅 ${w}×${h}（${ratio}）不是三参考图支持的比例`);
  const [sw, sh] = mediaSizeForMegapixels(ratio, megapixels);
  if (sw !== w || sh !== h) return fail("S1_GEOMETRY_UNSUPPORTED", `三参考图出不了正好 ${w}×${h} 的图（会是 ${sw}×${sh}）`);
  // The plan follows the segment's own frame, either way round: 576×1024 is 9:16 and 1024×576 is 16:9, both at the same megapixel tier.
  return { aspect_ratio: label, megapixels };
}

type AssetBinding = { kind?: unknown; logical_id?: unknown; state_id?: unknown; artifact?: unknown };

/**
 * The pure pre-check of S1 before a plan exists (nothing is submitted when it throws): the template has exactly the three reference image ports; every segment is a two-hander (one or two
 * people); every person (in the state the segment names) and every scene a segment needs has exactly one approved A1 image; all segments share one delivery size the template can make. Returns
 * which A1 binding each reference port of each segment shows, in P1 order.
 */
export function preflightS1Inputs(planning: SopSegmentsDocument, assets: unknown, workflow: S1Route["workflow"]): S1SegmentRefs[] {
  const imagePorts = workflow.io_schema.inputs.filter(port => port.type === "material.image").map(port => port.port);
  if (snapshotHash([...imagePorts].sort()) !== snapshotHash([...S1_REFERENCE_PORTS].sort()))
    fail("S1_TEMPLATE_REFERENCE_COUNT", `三参考模板应正好有 ${S1_REFERENCE_PORTS.length} 个参考图输入，登记的工作流有 ${imagePorts.length} 个（${imagePorts.join("、") || "没有"}）`);
  const bindings = (assets as { schema?: unknown; bindings?: unknown } | null)?.bindings;
  if ((assets as { schema?: unknown } | null)?.schema !== "drama-sop-assets-v1" || !Array.isArray(bindings)) return fail("S1_A1_ASSETS_UNREADABLE", "已批准的角色与场景文档读不出来");
  const sizes = new Set(planning.segments.map(s => `${s.delivery.output_width}x${s.delivery.output_height}`));
  if (sizes.size !== 1) fail("S1_GEOMETRY_MIXED", `各段的成片尺寸不一致：${[...sizes].join("、")}`);
  return planning.segments.map((segment, segment_index) => {
    if (segment.characters.length < 1 || segment.characters.length > 2) fail("S1_SEGMENT_NOT_TWO_HANDER", `${segment.id} 同框 ${segment.characters.length} 人，三参考故事板最多两人`);
    const references = threeRefRoles(segment).map((role): S1Reference => {
      const matches = (bindings as AssetBinding[]).map((b, index) => ({ b, index }))
        .filter(({ b }) => b.kind === role.kind && b.logical_id === role.logical_id && (role.kind !== "character" || b.state_id === role.state_id));
      const what = role.kind === "character" ? `角色 ${role.logical_id}（${role.state_id}）` : `场景 ${role.logical_id}`;
      if (matches.length !== 1) fail(matches.length ? "S1_A1_ASSET_AMBIGUOUS" : "S1_A1_ASSET_MISSING", `${segment.id} 需要的${what}在已批准的角色与场景里${matches.length ? `有 ${matches.length} 张` : "没有"}`);
      return { ...role, binding_index: matches[0]!.index };
    });
    return { segment_index, segment_id: segment.id, characters: [...segment.characters], references };
  });
}

/**
 * The plan and a report of what each task is. Throws (with a stable code in the message) when the accepted documents do not fit the template; then runs the producer's own whole-plan admissions
 * (style, storyboard contract and projection of every task), so that a plan the producer would refuse is never frozen.
 */
export function buildS1CloudPlan(input: S1PlanInput): { plan: SopCloudPlan; tasks: S1TaskReport[] } {
  const { route, planning, baseline, assets } = input;
  if (sha256(planning.bytes) !== planning.ref.sha256 || sha256(baseline.bytes) !== baseline.ref.sha256 || sha256(assets.bytes) !== assets.ref.sha256) fail("S1_PARENT_BYTES_CHANGED", "已通过文档的字节与引用不一致");
  const read = SopSegmentsDocument.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(planning.bytes)));
  if (!read.success) return fail("S1_P1_UNREADABLE", "已通过的文字分镜读不出来");
  const parsed = read.data;
  const refs = preflightS1Inputs(parsed, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(assets.bytes)), route.workflow);
  const geometry = s1Geometry(parsed.segments[0]!.delivery);
  const declared = new Set(route.workflow.io_schema.inputs.map(port => port.port));
  const tasks: SopCloudPlan["tasks"] = [], reports: S1TaskReport[] = [];
  for (const segment of refs) {
    const key = `storyboard-${segment.segment_id}`, seed = s1Seed(input.seedBase, key), pointer = `/segments/${segment.segment_index}/action`;
    const overrides = { aspect_ratio: geometry.aspect_ratio, megapixels: geometry.megapixels, seed };
    const bound = [...segment.references.map(r => r.port), "prompt"];
    const unbound = route.workflow.io_schema.inputs.filter(port => port.required && !bound.includes(port.port) && !Object.hasOwn(overrides, port.port)).map(port => port.port);
    if (unbound.length || bound.some(port => !declared.has(port))) fail("S1_TEMPLATE_PORT_UNBOUND", `三参考模板的输入对不上：没有赋值 ${unbound.join("、") || "无"}`);
    const built = sopStageInlineNode({ id: `s1-${key}`, title: `故事板 ${segment.segment_id}`, stage: S1_STAGE, site: route.site, entry: route.entry, mode: "qualified", workflow: route.workflow, instance_overrides: overrides });
    const p1 = { stage: "P1" as const, slot: "segments", pointer };
    tasks.push({ task_key: key, workflow_node: built.node, workflow_sha256: snapshotHash(route.workflow), inline_route: built.route,
      style_contract: { port: "prompt", source: { stage: "B0", slot: "baseline", pointer: A1_STYLE_POINTER }, projection: "structured-style-v2", role_policy: "asset-role-v1", source_sha256: baseline.ref.sha256 },
      storyboard_contract: { port: "prompt", projection: GENERIC_TWO_HANDER, segment_id: segment.segment_id, source: { stage: "P1", slot: "segments", pointer }, source_sha256: planning.ref.sha256 },
      input_bindings: [...segment.references.map(r => ({ port: r.port, source: { stage: "A1" as const, slot: "assets", pointer: `/bindings/${r.binding_index}/artifact` } })), { port: "prompt", source: p1 }],
      expected_outputs: [{ port: "image", mime: "image/png", role: "storyboard", logical_id: segment.segment_id, segment_id: segment.segment_id }] });
    reports.push({ task_key: key, segment_id: segment.segment_id, characters: segment.characters, references: segment.references, site: route.site, binding_id: built.route.binding_id, seed });
  }
  const plan = SopCloudPlan.parse({ schema: "drama-sop-cloud-plan-v2", tasks });
  const planned = plan.tasks.map(t => t.expected_outputs[0]!.segment_id);
  if (planned.length !== parsed.segments.length || parsed.segments.some((s, i) => planned[i] !== s.id)) fail("S1_SEGMENT_SCOPE", `计划有 ${planned.length} 段，已通过的分镜有 ${parsed.segments.length} 段`);
  preflightVisualCloudPlan("S1", plan, { baseline });
  preflightS1StoryboardPlan(input.projectId, plan, { planning, assets, baseline });
  return { plan, tasks: reports };
}
