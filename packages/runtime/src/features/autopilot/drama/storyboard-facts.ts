import { SopSegmentsDocument, type DramaSopRun } from "@acp/contract";
import { acceptedBytes, type DramaKindContext } from "./facts.ts";
import type { P1ShapeFacts } from "./p1-shape.ts";

/**
 * What the storyboard step (S1, F1) and the P1 shape check read from the SOP run, read only (plan section 9.3 steps 3 and 5). Owned by phase 3 line A: the fields are its own; facts.ts only calls
 * the reader and puts the answer in `kind_facts.storyboard`. Collecting never writes. Where the stages stand (started, attempt, accepted, outputs) is in `kind_facts.run`; this adds what is inside
 * the accepted documents.
 */
export interface StoryboardFacts {
  /** The accepted P1 as the two-hander shape check reads it; null when P1 is not accepted or cannot be read. */
  p1: P1ShapeFacts | null;
  /** How many segments the accepted P1 has (one storyboard frame each); null as for `p1`. */
  segments: number | null;
  /** How many storyboard frames the accepted S1 holds; null while S1 is not accepted or its document cannot be read. */
  storyboards: number | null;
}

/** The accepted P1 in the shape the checks read: the people of each segment, everyone who speaks in it, and the length plus dialogue windows the quality gate holds to a speaking pace. */
export function p1ShapeFactsOf(planning: SopSegmentsDocument, attempt: number): P1ShapeFacts {
  return { attempt, segments: planning.segments.map(s => ({ id: s.id, characters: [...s.characters], speakers: [...new Set([...s.speakers, ...s.dialogue.map(d => d.speaker)])] })),
    quality: planning.segments.map(s => ({ id: s.id, duration_sec: s.duration_sec, dialogue: s.dialogue.map(d => ({ speaker: d.speaker, text: d.text, start_sec: d.start_sec, end_sec: d.end_sec })) })) };
}

/** Null while the run has not accepted P1; the parts that cannot be read are null (the planner then waits for the step that reads them itself). */
export async function storyboardFactsOf(context: DramaKindContext, run: DramaSopRun): Promise<StoryboardFacts | null> {
  const p1 = run.stages.find(s => s.stage === "P1");
  if (p1?.status !== "accepted") return null;
  let planning: SopSegmentsDocument | null = null;
  try {
    const bytes = acceptedBytes(context, run, "P1", "segments");
    planning = bytes ? SopSegmentsDocument.parse(JSON.parse(bytes.toString("utf8"))) : null;
  } catch { planning = null; }
  let storyboards: number | null = null;
  try {
    const bytes = acceptedBytes(context, run, "S1", "storyboard");
    const document = bytes ? JSON.parse(bytes.toString("utf8")) as { storyboards?: unknown } : null;
    storyboards = Array.isArray(document?.storyboards) ? document.storyboards.length : null;
  } catch { storyboards = null; }
  return { p1: planning ? p1ShapeFactsOf(planning, p1.attempt) : null, segments: planning ? planning.segments.length : null, storyboards };
}
