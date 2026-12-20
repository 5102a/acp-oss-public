import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';

/**
 * The one global lock of the local OMP adapter (`<receiptDir>/native-state.lock`): one native OMP turn at a time. It is created exclusively (`wx`) before a turn starts and removed when the turn
 * ends. A process that is killed in the middle leaves the file behind, and every later turn would fail until somebody deleted it (docs/plans/production-autopilot-20261111.md, risk R3). So the file
 * says who holds it (pid, boot id, time) and a lock whose holder is gone is reclaimed by the next turn instead of blocking it.
 *
 * Losing the lock is not a submission: nothing was written for the session and no process started, so the caller may try the same session again. `OmpBusyError` (code OMP_BUSY) says so.
 */
export const OMP_LOCK_FILE = 'native-state.lock';
/** No turn runs for 30 minutes (the longest deadline is 15); a lock older than that is not held by a working turn. */
export const OMP_LOCK_MAX_AGE_MS = 30 * 60_000;
/** The boot time is derived from the uptime, which drifts when the machine sleeps; two boots are told apart only by a larger difference than this. */
const BOOT_TOLERANCE_SECONDS = 600;
const GUARD_MAX_AGE_MS = 60_000;

/**
 * The lock is busy: another turn holds it (or is reclaiming it). The text is the one Node's exclusive create used to throw (`EEXIST: file already exists, open '<lock>'`), because the receipts
 * of earlier lock collisions carry it and the native AV lock reconcile recognizes a pre-start lock failure by it; `name` stays "Error" so `String(error)` is the same text as well.
 */
export class OmpBusyError extends Error {
  readonly code = 'OMP_BUSY';
  readonly lock_path: string;
  readonly holder_pid: number | null;
  constructor(lockPath: string, holderPid: number | null) {
    super(`EEXIST: file already exists, open '${lockPath}'`);
    this.name = 'Error';
    this.lock_path = lockPath;
    this.holder_pid = holderPid;
  }
}
export const isOmpBusyError = (error: unknown): error is OmpBusyError => (error as { code?: unknown } | null)?.code === 'OMP_BUSY';

export type OmpLockState =
  | { state: 'free' }
  | { state: 'live'; reason: 'holder_alive' | 'legacy_recent'; pid: number | null; session_id: string | null }
  | { state: 'stale'; reason: 'holder_gone' | 'other_boot' | 'too_old' | 'leaked_in_process' | 'legacy_old'; pid: number | null; session_id: string | null };

/** Boot time in seconds since the epoch, derived from the uptime (the platform has no portable boot id that Node can read). */
export const currentBootId = (now = Date.now()): string => String(Math.round(now / 1000 - uptime()));
const sameBoot = (recorded: string, now: number): boolean => {
  const a = Number(recorded), b = Number(currentBootId(now));
  return Number.isFinite(a) && Math.abs(a - b) <= BOOT_TOLERANCE_SECONDS;
};
const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
/** Locks this process holds right now (its own turns in flight). A lock file that names this process but is not in the set was leaked by an earlier turn. */
const heldHere = new Set<string>();

interface LockBody { session_id?: unknown; pid?: unknown; boot_id?: unknown; created_at?: unknown }
function readBody(lock: string): LockBody | null {
  try { const value = JSON.parse(readFileSync(lock, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value as LockBody : null; } catch { return null; }
}

/** Read only: is the lock free, held by a live turn, or left behind by a holder that is gone? */
export function ompLockState(lock: string, now = Date.now()): OmpLockState {
  if (!existsSync(lock)) return { state: 'free' };
  let age = 0;
  try { age = now - statSync(lock).mtimeMs; } catch { return { state: 'free' }; }
  const body = readBody(lock);
  const sessionId = typeof body?.session_id === 'string' ? body.session_id : null;
  const pid = typeof body?.pid === 'number' && Number.isInteger(body.pid) && body.pid > 0 ? body.pid : null;
  // A lock from before the holder was recorded (or one cut off in the middle of its write) cannot be checked against a process: only its age can tell.
  if (pid === null || typeof body?.boot_id !== 'string') return age > OMP_LOCK_MAX_AGE_MS ? { state: 'stale', reason: 'legacy_old', pid: null, session_id: sessionId } : { state: 'live', reason: 'legacy_recent', pid: null, session_id: sessionId };
  if (age > OMP_LOCK_MAX_AGE_MS) return { state: 'stale', reason: 'too_old', pid, session_id: sessionId };
  if (!sameBoot(body.boot_id, now)) return { state: 'stale', reason: 'other_boot', pid, session_id: sessionId };
  if (!pidAlive(pid)) return { state: 'stale', reason: 'holder_gone', pid, session_id: sessionId };
  if (pid === process.pid && !heldHere.has(lock)) return { state: 'stale', reason: 'leaked_in_process', pid, session_id: sessionId };
  return { state: 'live', reason: 'holder_alive', pid, session_id: sessionId };
}

/** Takes a stale lock out of the way. Only one reclaimer at a time (a guard file), and the state is judged again under the guard, so a lock another turn has taken in the meantime is never removed. */
function reclaimStale(lock: string): void {
  const guard = `${lock}.reclaim`;
  try { writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try { if (Date.now() - statSync(guard).mtimeMs > GUARD_MAX_AGE_MS) rmSync(guard, { force: true }); } catch { /* the other reclaimer finished */ }
    throw new OmpBusyError(lock, null);
  }
  try {
    const again = ompLockState(lock);
    if (again.state === 'stale') {
      rmSync(lock, { force: true });
      console.error('[omp] reclaimed a stale native-state.lock', { lock, reason: again.reason, holder_pid: again.pid, session_id: again.session_id });
    }
  } finally { rmSync(guard, { force: true }); }
}

/**
 * Creates the lock for one turn; returns the function that removes it. Throws `OmpBusyError` when a live turn holds it. A lock whose holder is gone is reclaimed and the create is tried again.
 * The release only removes a lock that still names this turn, never one another turn took after a reclaim.
 */
export function acquireOmpLock(lock: string, sessionId: string): () => void {
  const body = JSON.stringify({ session_id: sessionId, pid: process.pid, boot_id: currentBootId(), created_at: new Date().toISOString() });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(lock, body, { flag: 'wx', mode: 0o600 });
      heldHere.add(lock);
      return () => {
        heldHere.delete(lock);
        const mine = readBody(lock);
        if (mine && mine.session_id !== sessionId) return;
        rmSync(lock, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const state = ompLockState(lock);
      if (state.state === 'free') continue;
      if (state.state === 'live') throw new OmpBusyError(lock, state.pid);
      reclaimStale(lock);
    }
  }
  throw new OmpBusyError(lock, null);
}
