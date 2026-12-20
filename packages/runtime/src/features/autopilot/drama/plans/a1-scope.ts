import { StructuredProductionBible, type SopCloudPlan, type SopSegmentsDocument } from "@acp/contract";

/**
 * What the A1 stage has to make for one drama (plan section 9.3 step 4), derived from the accepted P1 (every character state, scene and speaker its segments name; the SOP checks A1
 * against exactly this set, `assets:exact_P1_coverage`) and the accepted Bible (who the characters are). Pure: bytes and documents in, plain data out.
 */
export interface A1Speaker { id: string; /** The first spoken line of this speaker in P1 (the voice task's text); null when P1 declares the speaker but writes no line for them. */ text: string | null; segment_index: number; dialogue_index: number }
export interface A1Scope {
  /** One entry per character state, in the order of first appearance. */
  characters: Array<{ id: string; state_id: string }>;
  scenes: string[];
  speakers: A1Speaker[];
}

export function a1ScopeOf(planning: SopSegmentsDocument): A1Scope {
  const characters: A1Scope["characters"] = [], scenes: string[] = [], speakerIds: string[] = [];
  for (const segment of planning.segments) {
    for (const id of segment.characters) {
      const state_id = segment.character_states[id]!;
      if (!characters.some(c => c.id === id && c.state_id === state_id)) characters.push({ id, state_id });
    }
    if (!scenes.includes(segment.scene_id)) scenes.push(segment.scene_id);
    for (const id of segment.speakers) if (!speakerIds.includes(id)) speakerIds.push(id);
  }
  const speakers = speakerIds.map((id): A1Speaker => {
    // A spoken line is the best voice sample; a voice-over line is the fallback.
    for (const mode of ["dialogue", "vo"] as const) {
      for (const [segment_index, segment] of planning.segments.entries()) {
        const dialogue_index = segment.dialogue.findIndex(line => line.speaker === id && line.mode === mode);
        if (dialogue_index >= 0) return { id, text: segment.dialogue[dialogue_index]!.text, segment_index, dialogue_index };
      }
    }
    return { id, text: null, segment_index: -1, dialogue_index: -1 };
  });
  return { characters, scenes, speakers };
}

/** The Bible a baseline holds, parsed with the structured contract the A1 identity and style contracts rely on. Throws when the baseline is not a structured Bible. */
export function structuredBibleOf(baselineBytes: Uint8Array) {
  const baseline = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(baselineBytes)) as { production_bible?: unknown };
  return StructuredProductionBible.parse(baseline.production_bible);
}

type Task = SopCloudPlan["tasks"][number];
export const A1_STYLE_POINTER = "/production_bible/visual_style" as const;

/** The style contract every image task carries: the structured visual style of the accepted baseline, projected for the role of the asset (character, scene). */
export function a1StyleContract(baselineSha256: string): NonNullable<Task["style_contract"]> {
  return { port: "baseline_style", source: { stage: "B0", slot: "baseline", pointer: A1_STYLE_POINTER }, projection: "structured-style-v2", role_policy: "asset-role-v1", source_sha256: baselineSha256 };
}

/** The identity contract of a character task: gender, state and age come from the accepted Bible, never from the writer. */
export function a1IdentityContract(args: { characterIndex: number; id: string; gender: "female" | "male" | "nonbinary"; baselineSha256: string }): NonNullable<Task["identity_contract"]> {
  return { logical_id: args.id, expected_gender: args.gender, prompt_port: "baseline_style", scope_parameter: "asset_scope",
    source: { stage: "B0", slot: "baseline", pointer: `/production_bible/characters/${args.characterIndex}/gender` }, source_sha256: args.baselineSha256 };
}

/** The speaker line a voice sample says: a short H3 clip length (17k+5 frames at 24 fps, 3 to 10.125 s) that fits the line with room for breath. */
export function voiceFrames(text: string): number {
  const seconds = Math.min(10.125, Math.max(3, text.length / 3.5 + 2));
  return 17 * Math.ceil((seconds * 24 - 5) / 17) + 5;
}

/** The fixed speaker description the voice graph opens with: one adult speaker, the gender and age of the accepted Bible. */
export function voiceRolePrefix(character: { gender: "female" | "male" | "nonbinary"; age_years: number }): string {
  const who = character.gender === "female" ? "woman" : character.gender === "male" ? "man" : "person";
  return `A single ${character.age_years}-year-old adult ${who} speaks Mandarin Chinese. One speaker only, no music, no other voices.`;
}
