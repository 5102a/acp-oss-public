/** Where the music/image/video `run` commands keep their resume receipts, and which of them `acp workbench tasks` lists.
 * Write place (one `<kind>-runs` folder each), first that applies: ACP_RUN_RECEIPTS_DIR; <ACP_DATA_DIR>/run-receipts when ACP_DATA_DIR (or its alias ACP_DATA_ROOT) is set and that
 * place can be written, so every agent that works against the same Runtime data folder finds the receipt; otherwise <home>/.acp/run-receipts, which is independent of the
 * checkout and of the data folder. Reads look in all of these, in this order: the write folder, <home>/.acp/run-receipts, <data dir>/run-receipts (the data dir ACP_DATA_DIR names,
 * else the default one, so a shell without ACP_DATA_DIR still finds what a shell with it wrote there) and the checkout's .workbench/<kind>-runs (the oldest place), so every receipt
 * ever written is still found. The first folder that has a task id wins, and a task id is listed once.
 * Listing rule (listLocalRuns): a receipt's age is the newer of its own mtime and its outcome file's mtime (a run that printed a result a minute ago is
 * recent whatever the receipt's age). An unfinished receipt stays listed for 30 days: no outcome file, or an outcome whose exit code says "continue later"
 * (6 Runtime unreachable, 21 waiting for the user, 24 in progress, 25 outcome unknown, 26 Runtime draining, 27/28/29 paid gate). A finished one (exit 0 or any
 * other terminal code) is listed for 14 days. */
import { accessSync, constants, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { machineDataDir } from './machine-config.ts';

export type RunKind = 'music' | 'image' | 'video';
export const RUN_KINDS: readonly RunKind[] = ['music', 'image', 'video'];
const LEGACY_ROOT = resolve(import.meta.dirname, '../../../.workbench');

/** Whether `dir` could be created and written: its nearest existing ancestor is a writable folder. Checks only; creates nothing (listing receipts must not make folders). */
function creatable(dir: string): boolean {
  for (let current = dir; ; current = dirname(current)) {
    try { if (!statSync(current).isDirectory()) return false; accessSync(current, constants.W_OK); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) return false; }
  }
}
export function receiptDirs(kind: RunKind, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): { write: string; read: string[] } {
  const homeBase = resolve(home, '.acp', 'run-receipts'), dataBase = join(machineDataDir(env), 'run-receipts');
  const dataSet = Boolean(env.ACP_DATA_DIR?.trim() || env.ACP_DATA_ROOT?.trim());
  const base = env.ACP_RUN_RECEIPTS_DIR?.trim() ? resolve(env.ACP_RUN_RECEIPTS_DIR) : dataSet && creatable(dataBase) ? dataBase : homeBase;
  const folder = (root: string) => join(root, `${kind}-runs`), write = folder(base);
  return { write, read: [...new Set([write, folder(homeBase), folder(dataBase), join(LEGACY_ROOT, `${kind}-runs`)])] };
}
/** The receipt file of a task in the first folder that has it, or null. */
export function findReceipt(dirs: string[], taskId: string): string | null {
  for (const dir of dirs) { const file = resolve(dir, taskId + '.json'); if (existsSync(file)) return file; }
  return null;
}

export interface RunOutcome { state: string; exit_code: number; at: string }
/** The last result a run printed, kept beside its receipt (`<task_id>.outcome.json`) so the receipt itself stays the original request and ids. */
export const outcomeFile = (receipt: string): string => receipt.replace(/\.json$/, '.outcome.json');
export function writeOutcome(receipt: string, outcome: RunOutcome): void {
  const file = outcomeFile(receipt), temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(outcome)); renameSync(temporary, file);
}
export function readOutcome(receipt: string): RunOutcome | null {
  try { const data = JSON.parse(readFileSync(outcomeFile(receipt), 'utf8')); return typeof data?.state === 'string' ? { state: data.state, exit_code: Number(data.exit_code), at: String(data.at ?? '') } : null; }
  catch { return null; }
}

export interface LocalRun { kind: RunKind; task_id: string; file: string; runtime_url: string; project_id: string | null; node_id: string | null; job_id: string | null; confirm: string | null;
  /** The quote's confirm_token saved with an exit-27 result (the task waits for the user): the resume command carries it while `confirm` is still empty. */
  pending_confirm?: string | null;
  /** Set on the receipt of `acp music-workspace auto` (one per song): the song it drives. Its resume command is the auto command, not `run --resume`. */
  auto_song_id?: string | null; outcome: RunOutcome | null; mtime_ms: number }
/** Exit codes of a run that is not over: the same command (or the user's answer) continues it. */
export const CONTINUE_LATER_EXIT_CODES: ReadonlySet<number> = new Set([6, 21, 24, 25, 26, 27, 28, 29]);
/** No outcome yet, or one that says "continue later". */
export const outcomeUnfinished = (outcome: Pick<RunOutcome, 'exit_code'> | null): boolean => outcome === null || CONTINUE_LATER_EXIT_CODES.has(outcome.exit_code);
export const UNFINISHED_DAYS = 30, FINISHED_DAYS = 14;
const mtimeOf = (file: string): number => { try { return statSync(file).mtimeMs; } catch { return 0; } };
/** Receipts still worth showing (see the file header for the age rule), read leniently (a damaged or foreign file is skipped). Used to give `acp workbench tasks` its resume commands. */
export function listLocalRuns(env: NodeJS.ProcessEnv = process.env, now = Date.now(), home: string = homedir()): LocalRun[] {
  const seen = new Set<string>(), runs: LocalRun[] = [];
  for (const kind of RUN_KINDS) for (const dir of receiptDirs(kind, env, home).read) {
    let names: string[] = [];
    try { names = readdirSync(dir).filter(name => name.endsWith('.json') && !name.endsWith('.outcome.json')); } catch { continue; }
    for (const name of names) {
      const file = join(dir, name);
      try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof data?.task_id !== 'string' || typeof data.runtime_url !== 'string' || seen.has(data.task_id)) continue;
        seen.add(data.task_id);
        const outcome = readOutcome(file), touched = Math.max(statSync(file).mtimeMs, mtimeOf(outcomeFile(file)));
        if (now - touched > (outcomeUnfinished(outcome) ? UNFINISHED_DAYS : FINISHED_DAYS) * 86_400_000) continue;
        const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
        runs.push({ kind, task_id: data.task_id, file, runtime_url: data.runtime_url, project_id: text(data.project_id), node_id: text(data.node_id), job_id: text(data.job_id), confirm: text(data.confirm), pending_confirm: text(data.pending_confirm),
          auto_song_id: text(data.auto_song_id), outcome, mtime_ms: touched });
      } catch { /* not a run receipt */ }
    }
  }
  return runs;
}
/** The command that continues a local run (the same text the run command prints as `next.command`). */
export function resumeCommandOf(run: Pick<LocalRun, 'kind' | 'task_id' | 'runtime_url' | 'project_id' | 'confirm'> & { pending_confirm?: string | null; auto_song_id?: string | null; outcome?: Pick<RunOutcome, 'exit_code'> | null }): string {
  if (run.kind === 'music' && run.auto_song_id && run.project_id) return `acp music-workspace auto ${run.project_id} --song ${run.auto_song_id} --base-url ${JSON.stringify(run.runtime_url)}`;
  const project = run.kind === 'music' && run.project_id ? ` ${run.project_id}` : '';
  // A receipt whose last result was exit 27 (waiting for the user's confirmation) and that has no confirm yet continues with the quote's token, as the run's own next.command does.
  const token = run.confirm || (run.outcome?.exit_code === 27 ? run.pending_confirm : null);
  return `acp ${run.kind}-workspace run${project} --resume ${run.task_id} --base-url ${JSON.stringify(run.runtime_url)}${token ? ` --confirm ${JSON.stringify(token)}` : ''}`;
}
