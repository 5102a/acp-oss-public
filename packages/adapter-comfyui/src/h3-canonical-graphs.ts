import { readFileSync } from "node:fs";
import type { AtomicComfyGraph } from "./h3-singing.ts";

/**
 * The platform's canonical API graphs of the H3 shot workflows (docs/plans/portable-runninghub-workflows-20261110.md): the single graph every RunningHub site and a later
 * local ComfyUI run, instead of the copy a site has saved under a workflow id. The graphs are the repo resources the singing executor already validates against
 * (`validateSingingExecutionGraph`); nothing here talks to a provider, and a changed resource is a changed graph (the canonical hash a qualification run pinned no longer matches).
 *
 * Per-run values (size, length, seed, delivery frames, source files, text, UNET) are overridden by the workflow's named ports on every run; the values in the graph are only
 * its defaults, and the site's node catalog is checked against them when the graph is compiled for a site.
 */
const resources = new URL("../resources/singing/", import.meta.url);
const readGraph = (name: string): AtomicComfyGraph => JSON.parse(readFileSync(new URL(name, resources), "utf8")) as AtomicComfyGraph;

/** The UNET of the account's "MV制作｜歌曲片段生成镜头（H3）" apps (profile `official20`); the singing graph's default is the Singularity UNET. */
export const MV_H3_UNET = "MiniMax-H3-Ref2VA-int8-convrot.safetensors";

/** Digital-human singing: one shot (`single`) or a latent-continued shot (`continuation`), with the resource's default (Singularity) UNET. */
export function h3SingingCanonicalGraph(mode: "single" | "continuation"): AtomicComfyGraph {
  return readGraph(mode === "single" ? "h3_singing_single.api.json" : "h3_singing_continuation.api.json");
}

/** MV shot: the same graph as the singing single shot (their nodes and links are identical); only the UNET differs, as the MV apps run the Ref2VA model. */
export function mvShotCanonicalGraph(): AtomicComfyGraph {
  const graph = readGraph("h3_singing_single.api.json");
  const unet = graph["127"];
  if (!unet || unet.class_type !== "UNETLoader") throw new Error("H3 singing resource lacks the UNETLoader node 127");
  unet.inputs.unet_name = MV_H3_UNET;
  return graph;
}

/** The workflow document and named-port schema of a singing graph, as the project workflow library stores them (`workflows create`): the same resource the singing executor registers. */
export function h3SingingWorkflowResources(mode: "single" | "continuation"): { doc: Record<string, unknown>; io_schema: Record<string, unknown> } {
  const name = mode === "single" ? "h3_singing_single" : "h3_singing_continuation";
  return { doc: JSON.parse(readFileSync(new URL(`${name}.visual.json`, resources), "utf8")) as Record<string, unknown>, io_schema: JSON.parse(readFileSync(new URL(`${name}.io.json`, resources), "utf8")) as Record<string, unknown> };
}
