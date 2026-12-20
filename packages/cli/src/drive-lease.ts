/** Runtime drive leases for the long drivers (`music-workspace auto`, `mv auto`): one live lease per song / MV run says who drives it, across shells, agents and machines.
 * The driver's local lock stays the first guard on one host; this adds the claim the other hosts can see. A driver takes the lease before it advances the flow, keeps it alive
 * with heartbeats while it runs, and releases it at the end. A dead driver's lease runs out by itself (the Runtime's clock decides); on the same host a holder whose process is
 * gone is released at once. A Runtime without the lease routes (older version) is not an error: the driver goes on with its local lock only and says so on stderr. */
import { hostname, userInfo } from 'node:os';
import { DRIVE_LEASE_DEFAULT_TTL_SECONDS, PlatformError, type AcquireDriveLeaseInput, type AcquireDriveLeaseResult, type DriveLease, type DriveLeaseListQuery, type DriveLeaseListResponse, type HeartbeatDriveLeaseInput, type ReleaseDriveLeaseResult } from '@acp/contract';

/** The lease methods of the SDK (`api.system`). Anything that lacks them (a stand-in client, an older SDK) counts as "no lease support". */
export interface LeaseApi {
  acquireLease(input: AcquireDriveLeaseInput): Promise<AcquireDriveLeaseResult>;
  heartbeatLease(leaseId: string, input?: HeartbeatDriveLeaseInput): Promise<DriveLease>;
  releaseLease(leaseId: string): Promise<ReleaseDriveLeaseResult>;
  listLeases(query?: DriveLeaseListQuery): Promise<DriveLeaseListResponse>;
}
export const LEASE_HEARTBEAT_MS = 30_000;

/** The label a driver holds a lease under: ACP_LEASE_HOLDER (an agent or session name), else `<user>@<host>#<pid>`. The pid lets another process on the same host tell a dead holder from a live one. */
export function driveHolder(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): string {
  const named = env.ACP_LEASE_HOLDER?.trim();
  if (named) return named.slice(0, 160);
  let user = 'user';
  try { user = userInfo().username || user; } catch { /* no passwd entry: keep the placeholder */ }
  return `${user}@${hostname()}#${pid}`.slice(0, 160);
}

/** The label for a lease taken by hand (`acp leases acquire`): the process is gone when the command returns, so no pid in it. */
export function manualHolder(env: NodeJS.ProcessEnv = process.env): string {
  return driveHolder(env).replace(/#\d+$/, '');
}

export interface DriveLeaseHandle {
  readonly lease_id: string; readonly scope: string; readonly holder: string; readonly expires_at: string;
  /** The Runtime no longer knows this lease (it ran out and another driver took the scope over): stop advancing the flow. */
  lost(): boolean;
  /** Stops the heartbeat and deletes the lease. Never throws: a lease that cannot be deleted runs out by itself. */
  release(): Promise<void>;
}
export type DriveLeaseOutcome =
  | { kind: 'held'; handle: DriveLeaseHandle }
  | { kind: 'busy'; scope: string; holder: string; expires_at: string; retry_after_seconds: number }
  | { kind: 'unsupported' };
export interface DriveLeaseOptions {
  holder?: string; ttlSeconds?: number; heartbeatMs?: number; now?: () => number;
  /** One line to stderr by default. */
  warn?: (line: Record<string, unknown>) => void;
  /** Whether a process on this host is alive (default: signal 0). */
  pidAlive?: (pid: number) => boolean;
}

/** Told when this process takes a drive lease (a `held` outcome of acquireDriveLease): operation-run.ts records the lease id of the run that took it. An observer never affects the lease. */
export interface HeldDriveLease { lease_id: string; scope: string }
const leaseObservers = new Set<(lease: HeldDriveLease) => void>();
export function observeDriveLeases(observer: (lease: HeldDriveLease) => void): () => void {
  leaseObservers.add(observer);
  return () => { leaseObservers.delete(observer); };
}

const defaultAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
/** The Runtime answers an unknown route with 404 (an older Runtime), or says the table is missing (a database before migration 72). */
export const leaseUnsupported = (error: unknown): boolean => error instanceof PlatformError && (error.httpStatus === 404 || (error.code === 'ADAPTER_UNAVAILABLE' && /drive_leases/.test(error.message)));

/** `user@host#pid` of a holder this process could have written: the part before `#` and the pid. */
function localHolder(holder: string): { who: string; pid: number } | null {
  const match = /^(.+)#(\d+)$/.exec(holder);
  return match ? { who: match[1]!, pid: Number(match[2]) } : null;
}

export async function acquireDriveLease(api: Partial<LeaseApi> | undefined, scope: string, options: DriveLeaseOptions = {}): Promise<DriveLeaseOutcome> {
  if (!api || typeof api.acquireLease !== 'function' || typeof api.heartbeatLease !== 'function' || typeof api.releaseLease !== 'function') return { kind: 'unsupported' };
  const client = api as LeaseApi, holder = options.holder ?? driveHolder(), ttlSeconds = options.ttlSeconds ?? DRIVE_LEASE_DEFAULT_TTL_SECONDS, now = options.now ?? Date.now;
  const warn = options.warn ?? ((line: Record<string, unknown>) => { process.stderr.write(JSON.stringify(line) + '\n'); });
  const alive = options.pidAlive ?? defaultAlive;
  const ask = (): Promise<AcquireDriveLeaseResult> => client.acquireLease({ scope, holder, ttl_seconds: ttlSeconds });
  let answer: AcquireDriveLeaseResult;
  try { answer = await ask(); }
  catch (error) {
    if (!leaseUnsupported(error)) throw error;
    warn({ lease: 'unsupported', scope, warning: 'Runtime 没有驱动租约路由（旧版本）：这次只用本机锁，别的机器上的驱动看不到这次运行。' });
    return { kind: 'unsupported' };
  }
  if (!answer.acquired && answer.current_holder && typeof client.listLeases === 'function') {
    // A holder from this very user and host whose process is gone left its lease behind (a crash, a kill): release it now instead of waiting for it to run out.
    const mine = localHolder(holder), theirs = localHolder(answer.current_holder.holder);
    if (mine && theirs && mine.who === theirs.who && theirs.pid !== process.pid && !alive(theirs.pid)) {
      const stale = (await client.listLeases({ scope })).leases.find(lease => lease.holder === answer.current_holder!.holder);
      if (stale) { await client.releaseLease(stale.lease_id); answer = await ask(); }
    }
  }
  if (!answer.acquired || !answer.lease_id || !answer.expires_at) {
    const expires = answer.current_holder?.expires_at ?? new Date(now()).toISOString();
    return { kind: 'busy', scope, holder: answer.current_holder?.holder ?? 'unknown', expires_at: expires, retry_after_seconds: Math.max(1, Math.ceil((Date.parse(expires) - now()) / 1000)) };
  }
  const leaseId = answer.lease_id;
  let lost = false, stopped = false;
  const heartbeat = setInterval(() => {
    if (stopped) return;
    client.heartbeatLease(leaseId, { ttl_seconds: ttlSeconds }).catch((error: unknown) => {
      // 404 = taken over or released by somebody else. Any other failure (the Runtime restarting) is retried at the next beat: the lease still exists and may be renewed after it ran out.
      if (error instanceof PlatformError && error.httpStatus === 404) lost = true;
    });
  }, options.heartbeatMs ?? LEASE_HEARTBEAT_MS);
  heartbeat.unref();
  for (const observer of leaseObservers) { try { observer({ lease_id: leaseId, scope }); } catch { /* an observer must not touch the lease */ } }
  return { kind: 'held', handle: { lease_id: leaseId, scope, holder, expires_at: answer.expires_at, lost: () => lost,
    async release() { stopped = true; clearInterval(heartbeat); try { await client.releaseLease(leaseId); } catch { /* it runs out by itself */ } } } };
}

/** The sentence every busy result uses: who drives the flow and when the claim runs out unless they keep it alive. */
export const leaseBusyMessage = (what: string, busy: Extract<DriveLeaseOutcome, { kind: 'busy' }>): string =>
  `${what}正由 ${busy.holder} 驱动（Runtime 驱动租约，不再心跳则约 ${busy.retry_after_seconds} 秒后到期：${busy.expires_at}）`;
