import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { WorkbenchCapabilityId } from '@acp/contract/video';
import { formatApiError } from '../../runtime-api.ts';
import { capabilitiesApi } from './capabilities-api.ts';
import { capabilitiesPending, capabilityAvailable, capabilityBindingIds, capabilityReason, createCapabilityStore, localGpuOn, type CapabilitiesState } from './capabilities-store.ts';

/** One store for the whole page: every workspace and the canvas share the same cached read. */
export const workbenchCapabilityStore = createCapabilityStore(() => capabilitiesApi.capabilities(), { describe: formatApiError });

export interface WorkbenchCapabilitiesView {
  state: CapabilitiesState;
  /** No answer yet: entries stay hidden. */
  pending: boolean;
  localGpuEnabled: boolean;
  available(id: WorkbenchCapabilityId): boolean;
  reason(id: WorkbenchCapabilityId): string;
  bindingIds(id: WorkbenchCapabilityId): string[];
  reload(): void;
}

/**
 * Reads GET /workbench/capabilities once when the component mounts (cached for a minute across components) and never polls it.
 * `enabled: false` leaves the read alone, for screens that do not show creation entries.
 */
export function useWorkbenchCapabilities(options: { enabled?: boolean } = {}): WorkbenchCapabilitiesView {
  const enabled = options.enabled !== false;
  const state = useSyncExternalStore(workbenchCapabilityStore.subscribe, workbenchCapabilityStore.get, workbenchCapabilityStore.get);
  useEffect(() => { if (enabled) void workbenchCapabilityStore.load(); }, [enabled]);
  const reload = useCallback(() => { void workbenchCapabilityStore.load(true); }, []);
  return {
    state, pending: capabilitiesPending(state), localGpuEnabled: localGpuOn(state),
    available: id => capabilityAvailable(state, id), reason: id => capabilityReason(state, id), bindingIds: id => capabilityBindingIds(state, id), reload,
  };
}
