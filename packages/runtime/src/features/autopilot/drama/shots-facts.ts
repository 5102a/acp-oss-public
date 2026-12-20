import { SopSegmentsDocument, type DramaSopRun } from "@acp/contract";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import { acceptedBytes, type DramaKindContext } from "./facts.ts";
import { dramaNodeId } from "./graph-template.ts";
import type { ArtifactRef } from "./model.ts";
import { v1SegmentShapes, type V1SegmentShape } from "./plans/v1.ts";

/**
 * What the shots step (R1, V1) reads from the SOP run, read only (plan section 9.3 step 6). Owned by phase 3 line B: the fields are its own; facts.ts only calls the reader and puts the
 * answer in `kind_facts.shots`. Collecting never writes.
 */
export interface ShotsFacts {
  /** Every segment of the accepted P1 with the V1 graph its shape needs (`template` null: no graph fits it). */
  segments: V1SegmentShape[];
  /** Does the render config the graph freezes for R1 equal the delivery and audio mode every accepted P1 segment carries (the R1 producer refuses a difference)? null: the graph cannot be read. */
  render_config_matches: boolean | null;
  /** The render contract R1 accepted; null while R1 is not accepted. */
  render_contract: ArtifactRef | null;
  /** The segments whose technical checks did not pass in the V1 outputs the stage holds now (what the last V1 attempt left), in P1 order. */
  failed_segments: string[];
}

/** Checks of the V1 validator that are about the whole stage, not one segment. */
const SCOPE_CHECKS: ReadonlySet<string> = new Set(["video:complete_P1_scope"]);
/**
 * The segment a V1 check is about. The validator names a check after the output slot it looked at (`video:S02:full_decode`, `segment_contract:S02:P1_field:dialogue`); the plain slots
 * (`video:full_decode`) are the first segment's. Null for a check about the whole stage.
 */
export function segmentOfV1Check(checkId: string, ids: readonly string[]): string | null {
  if (SCOPE_CHECKS.has(checkId)) return null;
  const slot = /^(video|segment_contract):/.exec(checkId);
  if (!slot) return null;
  const rest = checkId.slice(slot[0].length);
  return ids.slice(1).find(id => rest.startsWith(`${id}:`)) ?? ids[0] ?? null;
}

/** Null while the run has not reached the step (F1 not accepted yet), or when what it needs cannot be read. */
export async function shotsFactsOf(context: DramaKindContext, run: DramaSopRun): Promise<ShotsFacts | null> {
  if (run.stages.find(s => s.stage === "F1")?.status !== "accepted") return null;
  let planning: SopSegmentsDocument;
  try {
    const bytes = acceptedBytes(context, run, "P1", "segments");
    if (!bytes) return null;
    planning = SopSegmentsDocument.parse(JSON.parse(bytes.toString("utf8")));
  } catch { return null; }
  let matches: boolean | null = null;
  try {
    const node = context.graph?.getGraph(run.project_id).nodes.find(n => n.id === dramaNodeId("R1"));
    const config = node?.params.render_config;
    if (config) matches = planning.segments.every(s => snapshotHash({ delivery: s.delivery, audio_mode: s.audio_mode }) === snapshotHash(config));
  } catch { matches = null; }
  const r1 = run.stages.find(s => s.stage === "R1"), ref = r1?.status === "accepted" ? r1.outputs.find(o => o.slot === "render_contract")?.artifact : undefined;
  const v1 = run.stages.find(s => s.stage === "V1"), ids = planning.segments.map(s => s.id), failed = new Set<string>();
  for (const item of v1?.status === "accepted" ? [] : v1?.validation?.checks ?? []) {
    const segment = item.passed === true ? null : segmentOfV1Check(item.check_id, ids);
    if (segment) failed.add(segment);
  }
  return { segments: v1SegmentShapes(planning), render_config_matches: matches, render_contract: ref ? { material_id: ref.material_id, revision: ref.revision, sha256: ref.sha256 } : null,
    failed_segments: ids.filter(id => failed.has(id)) };
}
