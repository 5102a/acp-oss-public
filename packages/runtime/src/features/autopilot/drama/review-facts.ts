import { createHash } from "node:crypto";
import type { DramaSopRun } from "@acp/contract";
import type { DramaKindContext } from "./facts.ts";
import type { ArtifactRef } from "./model.ts";

/**
 * What the review and delivery steps (C1, E1, D1) read from the SOP run, read only (plan section 9.3 steps 7 and 8). Owned by phase 3 line C: the fields are its own; facts.ts only calls
 * the reader and puts the answer in `kind_facts.review`. The user's E1 decision is `kind_facts.e1_checkpoint` (read by facts.ts like A1's). Collecting never writes.
 *
 * The states of C1, E1 and D1 are in `kind_facts.run.stages` already; this adds the episode cut the user is asked to look at: which file it is and how long it runs (from the small E1
 * contract next to it, never by reading the video), so that the card can say what waits. The video bytes are never read here.
 */
export interface ReviewEpisodeFacts {
  /** The cut E1 holds now (waiting for the user's look, or accepted). */
  episode: ArtifactRef;
  /** Its length by the E1 contract; null when the contract cannot be read or does not match the cut. */
  duration_sec: number | null;
}
export interface ReviewFacts {
  /** The episode cut of E1, once E1 has one; null before. */
  episode: ReviewEpisodeFacts | null;
}

const refOf = (artifact: { material_id: string; revision: number; sha256: string }): ArtifactRef => ({ material_id: artifact.material_id, revision: artifact.revision, sha256: artifact.sha256 });

/** The length the E1 contract gives the cut, when the contract's bytes are what the run names and it binds this very cut. */
function contractSeconds(context: Pick<DramaKindContext, "runtime">, contract: ArtifactRef | undefined, episode: ArtifactRef): number | null {
  if (!contract) return null;
  try {
    const { bytes } = context.runtime.readMaterialV2Bytes(contract.material_id);
    if (createHash("sha256").update(bytes).digest("hex") !== contract.sha256) return null;
    const document = JSON.parse(bytes.toString("utf8")) as { episode_sha256?: unknown; duration_sec?: unknown };
    return document.episode_sha256 === episode.sha256 && typeof document.duration_sec === "number" && Number.isFinite(document.duration_sec) && document.duration_sec > 0 ? document.duration_sec : null;
  } catch { return null; }
}

/** Null while the run has not reached the step, or when what it needs cannot be read. */
export async function reviewFactsOf(context: DramaKindContext, run: DramaSopRun): Promise<ReviewFacts | null> {
  const e1 = run.stages.find(stage => stage.stage === "E1");
  if (!e1) return null;
  const cut = e1.outputs.find(output => output.slot === "episode")?.artifact;
  if (!cut) return { episode: null };
  const episode = refOf(cut), contract = e1.outputs.find(output => output.slot === "episode_contract")?.artifact;
  return { episode: { episode, duration_sec: contractSeconds(context, contract ? refOf(contract) : undefined, episode) } };
}
