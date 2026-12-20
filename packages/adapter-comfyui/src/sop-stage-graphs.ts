import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AtomicComfyGraph } from "./h3-singing.ts";

/**
 * The platform's canonical API graphs of the drama-SOP cloud stages (docs/plans/portable-runninghub-workflows-20261110.md, phase 2; docs/portable-workflows-inline-capabilities.md
 * section 4). The SOP's cloud plans used to name the workflows saved on the cn site (A1 assets and voices, S1 storyboards, V1 videos); each is now a repo resource with the
 * three files the library keeps for a workflow: the API graph that runs, the UI document (`nodes`, the widget order every named port binds through) and the named-port schema.
 * One graph serves both RunningHub sites; nothing here talks to a provider.
 *
 * The files are the exact bytes pinned below, so a changed graph, document or port schema is a deliberate change: a capability whose graph hash changed is `pending` on every
 * site again until one real successful run (see capability-inline-graphs.ts). What was changed from the cn read-back of each graph is listed in `resources/sop/manifest.json`.
 */
export const SOP_STAGE_IDS = [
  "sop-a1-t2i", "sop-a1-krea2-t2i", "sop-a1-voice", "sop-s1-five-ref", "sop-s1-targeted-edit", "sop-s1-masked-edit", "sop-s1-three-ref", "sop-s1-four-ref",
  "sop-v1-h3-3pic-2audio", "sop-v1-h3-4pic-2audio", "sop-v1-h3-4pic-1audio",
] as const;
export type SopStageId = typeof SOP_STAGE_IDS[number];
export type SopStageKind = "A1" | "S1" | "V1";

interface Pins { file: string; stage: SopStageKind; api_sha256: string; visual_sha256: string; io_sha256: string }
const PINS: Record<SopStageId, Pins> = {
  "sop-a1-t2i": { file: "sop_a1_t2i", stage: "A1", api_sha256: "fdbc6e987da475574c6ecfa6e7f145a414b52632c057ed4e10d5688582fa1ee4", visual_sha256: "f4789d79e9dbb499bc8ee5f4baaf8194b1ea96fec1fdb15723f414bf6552ff3b", io_sha256: "85b5872d54a8630aeff903fbeefae27e7d34104a00531a1bd645a98a0c47f007" },
  "sop-a1-krea2-t2i": { file: "sop_a1_krea2_t2i", stage: "A1", api_sha256: "f870f07f6c1c8679e6aadf12d90528363130bcfbbfb7ec3e4a073c469f3fcb0a", visual_sha256: "18dbf81b584b7e5da4f25c77fe62861f0727c35ac424d687614c41532e7c7049", io_sha256: "144680ec2a49444b8f725d792cb933719087711d74183dbf3070d6acc9c929ec" },
  "sop-a1-voice": { file: "sop_a1_voice", stage: "A1", api_sha256: "6d05f3a3b904144c0005b4ff377d80e9592792554388f8bc7f37ebfde35271d8", visual_sha256: "6efcd2c8950b653494598e014d39ffe697c83f9bb5595c6673357cc504beeb2f", io_sha256: "564779996f90177281160ec6e0c16ad5d55b9ec6e8926130e6d39b42ed210dc0" },
  "sop-s1-five-ref": { file: "sop_s1_five_ref", stage: "S1", api_sha256: "bdcaa723f43c19504ff5b17a9037e48d98e856d317c548579b50f757b1b1b5b2", visual_sha256: "7cfc983fad2009d41515204a30d5929f1b1f101000ada10a9d4b06c8f9f6bb65", io_sha256: "a60a752cdea062d3624b265a4f15f07393a5021148911df30a76715ad2d7e2ab" },
  "sop-s1-targeted-edit": { file: "sop_s1_targeted_edit", stage: "S1", api_sha256: "f6e90262a6a7d73a998006de7b9eff703dc42ceaf7fcd2c13f308118347e0bed", visual_sha256: "0ffb4c2bcd58975e5d85b6f22522732f5203934d949730f287d022b16a7de611", io_sha256: "95379bf1ca1fdc902acd14158e72cd95aa2380bf0e0e1f9fcc467a6c0dc15cf1" },
  "sop-s1-masked-edit": { file: "sop_s1_masked_edit", stage: "S1", api_sha256: "c6e38018e51bc53af7e99cfd96064dcc0598ecaba071962751500a6172e317c3", visual_sha256: "055bd385db23d845d269654473b50015382b95f4c73d127c15f7d00c328685cb", io_sha256: "a9619d0348bd2d04f22e365784fc13e6cf83792d97fde2479696da511a621b41" },
  "sop-s1-four-ref": { file: "sop_s1_four_ref", stage: "S1", api_sha256: "87652f553861d74803e34280b5f0e4b543e21414c6e046aebb6a05549abbd49b", visual_sha256: "1fd722848a45c55207857179e9e97badb846a092cd5b6f3fc1345d2bc5fed83b", io_sha256: "b9d7f15195c9c4da5cb8eca0cf68b9dab2ba6e5194c417434e140cc8e102d674" },
  "sop-s1-three-ref": { file: "sop_s1_three_ref", stage: "S1", api_sha256: "f75006269c7dfd7bb0e5d8a7caa46225669417b252eb652d0415186522df998d", visual_sha256: "72f11e7e1563bfd462eea533e87e40c43dac45e84e1d91677b821e45c722d8c7", io_sha256: "9af9fc74d60769534c13eb54baa04aee13e197c5a38420dd55928a589ae172b3" },
  "sop-v1-h3-3pic-2audio": { file: "sop_v1_h3_3pic_2audio", stage: "V1", api_sha256: "9c532739c0f2dd486b241551fcb6723c3c3f8e99ccc8f3bf80e5da4f0fb7ad79", visual_sha256: "1f61eb98c3aac5bdc418caf76db15cd7f0dfc4e08b39614d014e14a3b56e63f6", io_sha256: "95aa9694e79a45e7050c4b9847389fc47aea269f6e5704d9537604de0a17ee56" },
  "sop-v1-h3-4pic-2audio": { file: "sop_v1_h3_4pic_2audio", stage: "V1", api_sha256: "c98d872466525184469aa7138baaa5ac135c46341c67006c0b1dcba1795a509b", visual_sha256: "578b988a6596f237eac787b8d52e6b528e55eccbcdfa327f392c25412ee4b3d8", io_sha256: "2b204d54eaffec34436780129060aef91505fb4c4e28d1e0851eb6cfb009cc30" },
  "sop-v1-h3-4pic-1audio": { file: "sop_v1_h3_4pic_1audio", stage: "V1", api_sha256: "63668aade36e0e3f54f80a0a98b817896d424605fdefdaeb6ab9c2fe06c59478", visual_sha256: "3aa6267393acc305aed3f9ec016117ff2716f84c9cb25ae3f9da8d29896253df", io_sha256: "8205f0eff46d527de83d1fb5f6232f2a7564ab032b381d479d02d295593fe83c" },
};

const resources = new URL("../resources/sop/", import.meta.url);
export const isSopStageId = (value: unknown): value is SopStageId => typeof value === "string" && Object.hasOwn(PINS, value);
function pins(id: string): Pins {
  if (!isSopStageId(id)) throw new Error(`unknown SOP stage graph ${String(id)}`);
  return PINS[id];
}
function verified(id: SopStageId, kind: "api" | "visual" | "io"): unknown {
  const entry = pins(id), bytes = readFileSync(new URL(`${entry.file}.${kind}.json`, resources));
  if (createHash("sha256").update(bytes).digest("hex") !== entry[`${kind}_sha256`]) throw new Error(`SOP stage resource ${entry.file}.${kind}.json differs from its pinned bytes`);
  return JSON.parse(bytes.toString("utf8"));
}

/** The pinned file hashes of a stage's resources (what the code pins; the capability catalog pins the graph hash a run's receipt names). */
export function sopStageResourcePins(id: SopStageId): { stage: SopStageKind; api_sha256: string; visual_sha256: string; io_sha256: string } {
  const { file: _file, ...rest } = pins(id);
  return rest;
}

/** The API graph that runs on every site, as a fresh copy. */
export function sopStageCanonicalGraph(id: SopStageId): AtomicComfyGraph {
  return verified(id, "api") as AtomicComfyGraph;
}

/** The library workflow of a stage as `workflows create` stores it: the UI document and the named-port schema, both pinned. A fresh copy. */
export function sopStageWorkflowResources(id: SopStageId): { doc: Record<string, unknown>; io_schema: Record<string, unknown> } {
  return { doc: verified(id, "visual") as Record<string, unknown>, io_schema: verified(id, "io") as Record<string, unknown> };
}

export interface SopStageManifestEntry {
  file: string; stage: SopStageKind; title: string;
  resource_kind?: string; source?: string | Record<string, unknown>;
  changes_from_source: Array<Record<string, unknown>>;
}
/** Where the graph came from and what was changed from the cn read-back (documentation; nothing is verified against it at run time). */
export function sopStageManifest(id: SopStageId): SopStageManifestEntry {
  pins(id);
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", resources), "utf8")) as { stages: Record<string, SopStageManifestEntry> };
  const entry = manifest.stages[id];
  if (!entry) throw new Error(`SOP stage ${id} has no manifest entry`);
  return entry;
}
