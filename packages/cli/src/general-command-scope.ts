/** Which commands the offline self-explanation gate covers (`acp help <group> <sub>` details, check:cli-help, the spec requirement of check:cli).
 * Every registered command: the music, MV, production-plan and production-media commands that an earlier rollout kept outside are inside since 2026-11-05.
 * Kept as a function so callers (and tests that walk "the explained commands") have one name for the scope. */
export function isGeneralCliCommand(_key: string): boolean {
  return true;
}
