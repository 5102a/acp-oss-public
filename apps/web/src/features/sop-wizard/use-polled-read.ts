import { useCallback, useEffect, useRef, useState } from "react";
import { createReadCoordinator, type ReadCoordinator } from "./read-coordinator.ts";

export const WIZARD_POLL_MS = 5_000;

export interface PolledRead<T> {
  data: T | null;
  /** The last failed read (cleared by the next good one); `data` keeps the last good answer so the page does not blank out on a hiccup. */
  error: unknown;
  /** True until the first answer or failure of the current key. */
  loading: boolean;
  reload: () => Promise<void>;
}

/**
 * One read, repeated every `intervalMs` while the tab is visible (a hidden tab skips the poll and reads again when it is shown or the window is focused). The rules of the
 * read are read-coordinator.ts's: one read in flight at a time (a tick, a focus or a reload that arrives while one runs joins it, so a read slower than the interval still gets
 * its answer), a key change or an unmount aborts the read and drops its answer. `stopWhen` ends the polling once the data says nothing will change any more (a finished run);
 * `intervalMs: null` never polls. The read must be light (the page polls it): the wizard views are SELECT-only routes.
 */
export function usePolledRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>, intervalMs: number | null = WIZARD_POLL_MS, stopWhen?: (data: T) => boolean): PolledRead<T> {
  const [state, setState] = useState<{ key: string; data: T | null; error: unknown; loading: boolean }>({ key, data: null, error: null, loading: true });
  const readRef = useRef(read), stopRef = useRef(stopWhen), coordinator = useRef<ReadCoordinator | null>(null);
  readRef.current = read;
  stopRef.current = stopWhen;
  useEffect(() => {
    setState(previous => previous.key === key ? previous : { key, data: null, error: null, loading: true });
    const mine = createReadCoordinator<T>({
      read: signal => readRef.current(signal),
      stopWhen: data => stopRef.current?.(data) ?? false,
      onData: data => setState({ key, data, error: null, loading: false }),
      onError: error => setState(previous => ({ key, data: previous.key === key ? previous.data : null, error, loading: false })),
    });
    coordinator.current = mine;
    void mine.run();
    const poll = () => { if (!document.hidden && !mine.over) void mine.run(); };
    const timer = intervalMs === null ? null : setInterval(poll, intervalMs);
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("focus", poll);
    return () => {
      mine.dispose();
      if (coordinator.current === mine) coordinator.current = null;
      if (timer !== null) clearInterval(timer);
      document.removeEventListener("visibilitychange", poll); window.removeEventListener("focus", poll);
    };
  }, [key, intervalMs]);
  const reload = useCallback((): Promise<void> => coordinator.current?.reload() ?? Promise.resolve(), []);
  const current = state.key === key;
  return { data: current ? state.data : null, error: current ? state.error : null, loading: current ? state.loading : true, reload };
}
