/**
 * Which creation entries have a ready route right now (GET /workbench/capabilities, docs/product-spec.md 4.3).
 *
 * The read is expensive on the Runtime (it re-qualifies every cloud binding), so the page never polls it: one shared, single-flight read that
 * stays cached for a short time. A failed read is not cached, but the entries stay hidden meanwhile: a failure never opens everything up.
 */
import type { WorkbenchCapabilities, WorkbenchCapabilityId } from '@acp/contract/video';

export const CAPABILITIES_TTL_MS = 60_000;

export type CapabilitiesState =
  | { status: 'idle' }
  | { status: 'loading'; previous: WorkbenchCapabilities | null }
  | { status: 'ready'; capabilities: WorkbenchCapabilities; loadedAt: number }
  | { status: 'error'; message: string };

export interface CapabilityStore {
  get(): CapabilitiesState;
  /** Returns the cached value while it is fresh; otherwise one shared read (concurrent callers share it). `force` skips the cache. */
  load(force?: boolean): Promise<CapabilitiesState>;
  subscribe(listener: () => void): () => void;
}

export function createCapabilityStore(read: () => Promise<WorkbenchCapabilities>, options: { ttlMs?: number; now?: () => number; describe?: (error: unknown) => string } = {}): CapabilityStore {
  const ttl = options.ttlMs ?? CAPABILITIES_TTL_MS, now = options.now ?? Date.now;
  const describe = options.describe ?? ((error: unknown) => error instanceof Error ? error.message : String(error));
  let state: CapabilitiesState = { status: 'idle' }, flight: Promise<CapabilitiesState> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: CapabilitiesState) => { state = next; for (const listener of [...listeners]) listener(); };
  return {
    get: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load(force = false) {
      if (!force && state.status === 'ready' && now() - state.loadedAt < ttl) return Promise.resolve(state);
      if (flight) return flight;
      set({ status: 'loading', previous: state.status === 'ready' ? state.capabilities : null });
      flight = read().then(
        capabilities => { set({ status: 'ready', capabilities, loadedAt: now() }); return state; },
        error => { set({ status: 'error', message: describe(error) }); return state; },
      ).finally(() => { flight = null; });
      return flight;
    },
  };
}

const known = (state: CapabilitiesState): WorkbenchCapabilities | null =>
  state.status === 'ready' ? state.capabilities : state.status === 'loading' ? state.previous : null;

/** The entry is shown only when the Runtime says its route is ready. A first read in flight and a failed read hide it; a refresh keeps showing the last answer. */
export function capabilityAvailable(state: CapabilitiesState, id: WorkbenchCapabilityId): boolean {
  return known(state)?.entries[id].available === true;
}
/** Why an entry is not shown (for a quiet note), or '' when it is available or still unknown. */
export function capabilityReason(state: CapabilitiesState, id: WorkbenchCapabilityId): string {
  if (state.status === 'error') return `可用入口暂时读不到：${state.message}`;
  const entry = known(state)?.entries[id];
  return !entry || entry.available ? '' : entry.reason;
}
/** The ready bindings behind an entry (empty while unknown or unavailable). */
export function capabilityBindingIds(state: CapabilitiesState, id: WorkbenchCapabilityId): string[] {
  const entry = known(state)?.entries[id];
  return entry?.available ? [...entry.binding_ids] : [];
}
/** The local GPU is an option only when the Runtime has it switched on; unknown counts as off. */
export function localGpuOn(state: CapabilitiesState): boolean {
  return known(state)?.local_gpu_enabled === true;
}
/** No answer yet (not asked, or the first read is still running). */
export function capabilitiesPending(state: CapabilitiesState): boolean {
  return state.status === 'idle' || (state.status === 'loading' && state.previous === null);
}
