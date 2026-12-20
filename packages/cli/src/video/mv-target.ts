/**
 * The target a caller asked a run to execute on, recorded in the run_root (`run-target.json`) the moment a command carries `--site local` (`mv auto`, `mv prepare`).
 *
 * `local` (this machine's ComfyUI) is only ever chosen explicitly, and a run is pinned to it by its first prepare (mv-project.json `workflow.site`). But `mv auto --site local` stops at
 * the user's 确认分镜 (exit 21) before any prepare, and the continuation is run by whoever comes back: the Runtime's automatic MV execution and the make-mv skill's 「继续」 call
 * `mv auto` / `mv prepare` WITHOUT `--site`, which would fall back to the cloud site `mv plan` priced the run for and pin a run the caller asked to run locally to a paid site. The request is
 * therefore written down first; every call without `--site` reads it (resolveRunTarget in mv-prepare.ts), and a different `--site` is refused (MV_SITE_CHANGED), as it is once the run is pinned.
 * A cloud site needs no such record: `mv plan --site` already stores it in flow.json and every continuation follows that.
 */
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { readJsonFile, writeJsonAtomic, type MvDeps } from './mv-core.ts';
import { MV_LOCAL, type MvTarget } from './mv-graph.ts';
import { readProject, type RunPaths } from './mv-ledger.ts';

const RunTarget = z.object({ schema: z.literal('mv-run-target-v1'), target: z.literal(MV_LOCAL), requested_at: z.string(), requested_by: z.literal('cli_flag') }).strict();

/** The target the caller asked for before the run was pinned (only `local` is ever recorded), or null. */
export function readRequestedTarget(paths: RunPaths): MvTarget | null {
  return existsSync(paths.target) ? RunTarget.parse(readJsonFile(paths.target)).target : null;
}
/** Records the request once; a repeated call leaves the file (and its time) untouched. */
export function recordRequestedTarget(paths: RunPaths, deps: MvDeps): void {
  if (existsSync(paths.target)) return;
  writeJsonAtomic(paths.target, { schema: 'mv-run-target-v1', target: MV_LOCAL, requested_at: deps.now(), requested_by: 'cli_flag' });
}
/** Whether the run executes on this machine: the target its first prepare pinned, else the one the caller asked for. Cloud runs and runs that asked for nothing are not local. */
export function runIsLocal(paths: RunPaths): boolean {
  const workflow = existsSync(paths.project) ? readProject(paths).workflow : null;
  return workflow !== null ? workflow.site === MV_LOCAL : readRequestedTarget(paths) === MV_LOCAL;
}
