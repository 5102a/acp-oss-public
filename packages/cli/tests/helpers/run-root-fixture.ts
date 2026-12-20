/** Temp directories for CLI tests; cleanup refuses anything outside the temp directory, so tests never touch the real runtime-data.
 * (The fake `music-eval auto` run_root builder went with the old music routes on 2026-11-07.) */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export function tempRoot(prefix = 'acp-p4-run-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
export function cleanup(dir: string): void {
  const target = resolve(dir);
  if (!target.startsWith(resolve(tmpdir()) + sep)) throw new Error(`refusing to delete outside the temp directory: ${target}`);
  rmSync(target, { recursive: true, force: true });
}
