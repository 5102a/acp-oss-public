import { z } from "zod";

/**
 * What the asset writer (an OMP job of the autopilot, plan section 9.3 step 4) returns: for every character state and every scene the A1 stage must make, the English description
 * the image model draws from (`asset_scope`, the one value of a text-to-image task that is not taken from an accepted parent). Which assets are needed is fixed before the writer is asked
 * (the accepted P1 names every character state and scene its segments use); the writer only describes them, and the check against that list is `checkAssetReply` in the Runtime.
 *
 * Voices are not described here: the voice task takes its direction from the Bible and its spoken line from P1, and the speaker prefix is derived from the Bible's gender and age.
 */
export const DramaAssetScope = z.string().min(40).max(900);
export const DramaAssetDraft = z.object({
  schema: z.literal("drama-asset-draft-v1"),
  characters: z.array(z.object({ id: z.string().min(1).max(40), state_id: z.string().min(1).max(40), scope: DramaAssetScope }).strict()).min(1).max(8),
  scenes: z.array(z.object({ id: z.string().min(1).max(40), scope: DramaAssetScope }).strict()).min(1).max(8),
}).strict();
export type DramaAssetDraft = z.infer<typeof DramaAssetDraft>;
