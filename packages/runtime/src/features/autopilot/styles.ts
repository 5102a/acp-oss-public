/**
 * The style presets a brief names, as the writing prompts of the kinds use them (plan sections 5 and 9: the user picks up to four presets on the page; the director and the bible writer
 * are told their words). The Runtime hands the kinds its StylePresetService as `styles`; a kind turns the brief's references into a snapshot with `resolveStyleSnapshots`, so the MV and
 * the drama read one resolution and a test fakes one small `get`.
 */
export interface AutopilotStyleSource {
  /** Throws when the preset does not exist (the StylePresetService does). */
  get(id: string): { definition: { name: string; prompt: { zh: string } } };
}

/** A preset resolved at the time the prompt is written: its name and its Chinese prompt text. */
export interface AutopilotStyleSnapshot {
  id: string;
  name: string;
  text: string;
}

/**
 * One snapshot per reference, in the brief's order. A preset that is gone, disabled away or unreadable (or no source at all, as in a bare fake) falls back to the name the user saw on the
 * page, so a prompt never waits on the style library and never carries a stale id.
 */
export function resolveStyleSnapshots(source: AutopilotStyleSource | undefined, refs: ReadonlyArray<{ id: string; name: string }>): AutopilotStyleSnapshot[] {
  return refs.map(ref => {
    try {
      const definition = source?.get(ref.id).definition;
      const text = definition?.prompt.zh.trim();
      return { id: ref.id, name: definition?.name || ref.name, text: text ? text : ref.name };
    } catch {
      return { id: ref.id, name: ref.name, text: ref.name };
    }
  });
}
