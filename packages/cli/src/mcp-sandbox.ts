import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { machineConfig } from './machine-config.ts';
import { MCP_OWNER_PID_ENV, mcpInstanceOf } from './surface.ts';

/**
 * The sandbox of one MCP server process (docs/plans/mcp-capability-boundary-plan-20261107.md, section 3 item 4): `<dataDir>/mcp-io/<instance>/`.
 * It is where an MCP caller's output files go (an `--out` path, an overflow file) and the only place its own staged input files may sit. The CLI creates it lazily, only when a call
 * really needs it (ensureSandbox); a call that never writes through the MCP surface leaves no folder behind.
 *
 * Cleanup. `owner.pid` names the MCP server process that owns the folder. Once per process and data folder, ensureSandbox sweeps the sibling instance folders that are certainly dead:
 *   - its owner.pid names a process that no longer exists (a pid that is alive or cannot be probed counts as alive; a recycled pid therefore keeps a folder, never loses one), AND
 *   - nothing in it was touched for 7 days (the newest mtime of the folder, its owner.pid and its top-level entries).
 * A folder WITHOUT a readable owner.pid is never touched: its owner is unknown, and deleting data whose owner cannot be told is the unsafe side. (Such a folder only exists when a
 * crash hit between mkdir and the owner.pid write, or somebody created it by hand.) A symlink or junction in place of an instance folder is never followed, never removed through.
 * Everything here is best effort: a failure to sweep or to write owner.pid never fails the call.
 */
export const MCP_IO_DIRNAME = 'mcp-io';
/** The instance folder used when the marker came without a usable ACP_MCP_INSTANCE (a hand-set ACP_SURFACE=mcp). */
export const UNNAMED_INSTANCE = 'unnamed';
/** How long an orphaned sandbox is kept (the plan: 7 days). */
export const SANDBOX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const OWNER_FILE = 'owner.pid';

type Env = Readonly<Record<string, string | undefined>>;

/** `<dataDir>/mcp-io`: the folder that holds every instance sandbox and the path-policy audit log. */
export const mcpIoRoot = (env: Env): string => join(machineConfig(env).dataDir, MCP_IO_DIRNAME);

export const instanceNameOf = (env: Env): string => mcpInstanceOf(env) ?? UNNAMED_INSTANCE;

/** `<dataDir>/mcp-io/<instance>`. Pure: nothing is created. */
export const sandboxDir = (env: Env): string => join(mcpIoRoot(env), instanceNameOf(env));

/** The owner pid from ACP_MCP_OWNER_PID when it is a positive safe integer. */
export function ownerPidOf(env: Env): number | undefined {
  const raw = env[MCP_OWNER_PID_ENV]?.trim();
  if (!raw || !/^\d{1,10}$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Whether a process with this pid exists. EPERM (exists, not ours) and anything unexpected count as alive: the sweep must err on keeping. */
export function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

const sweptRoots = new Set<string>();

/** Creates `<dataDir>/mcp-io/<instance>/` (once), records owner.pid, and sweeps dead sibling sandboxes once per process. Returns the sandbox path. */
export function ensureSandbox(env: Env): string {
  const dir = sandboxDir(env);
  mkdirSync(dir, { recursive: true });
  const owner = ownerPidOf(env);
  if (owner !== undefined) {
    try {
      const file = join(dir, OWNER_FILE);
      let current: string | undefined;
      try { current = readFileSync(file, 'utf8').trim(); } catch { current = undefined; }
      if (current !== String(owner)) writeFileSync(file, `${owner}\n`, 'utf8');
    } catch { /* best effort */ }
  }
  sweepDeadSandboxes(env);
  return dir;
}

const newestMtimeMs = (dir: string): number => {
  let newest = statSync(dir).mtimeMs;
  try {
    for (const name of readdirSync(dir).slice(0, 200)) {
      try { newest = Math.max(newest, statSync(join(dir, name)).mtimeMs); } catch { /* vanished */ }
    }
  } catch { /* unreadable: the folder mtime stands */ }
  return newest;
};

/** The sandbox folders removed by one sweep (for tests); `now` and `keepMs` are injectable. Skips the own instance, files, links, folders without a readable owner.pid, live owners and recent folders. */
export function sweepDeadSandboxes(env: Env, options: { now?: number; keepMs?: number; force?: boolean } = {}): string[] {
  const removed: string[] = [];
  try {
    const root = mcpIoRoot(env);
    if (!options.force) { if (sweptRoots.has(`${root}|${instanceNameOf(env)}`)) return removed; sweptRoots.add(`${root}|${instanceNameOf(env)}`); }
    const own = instanceNameOf(env), now = options.now ?? Date.now(), keepMs = options.keepMs ?? SANDBOX_KEEP_MS;
    let realRoot: string;
    try { realRoot = realpathSync.native(root); } catch { return removed; }
    for (const name of readdirSync(root)) {
      if (name === own || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue;
      try {
        const folder = join(root, name), info = lstatSync(folder);
        // A link is not a folder of ours (and removing "through" it could reach outside); a file is the audit log.
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        if (dirname(realpathSync.native(folder)).toLowerCase() !== realRoot.toLowerCase()) continue;
        let pid: number;
        try { const text = readFileSync(join(folder, OWNER_FILE), 'utf8').trim(); if (!/^\d{1,10}$/.test(text)) continue; pid = Number(text); } catch { continue; }
        if (processExists(pid)) continue;
        if (now - newestMtimeMs(folder) < keepMs) continue;
        rmSync(folder, { recursive: true, force: true, maxRetries: 2 });
        removed.push(folder);
      } catch { /* one folder failing must not stop the sweep */ }
    }
  } catch { /* the sweep is best effort */ }
  return removed;
}
