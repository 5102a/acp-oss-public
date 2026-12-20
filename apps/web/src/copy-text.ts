/** Shared browser clipboard helper; a blocked clipboard reports false without losing the caller's input. */
export interface ClipboardLike { writeText(text: string): Promise<void> }

export async function copyText(text: string, clipboard: ClipboardLike | undefined = typeof navigator === "undefined" ? undefined : navigator.clipboard): Promise<boolean> {
  if (!clipboard || typeof clipboard.writeText !== "function") return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
