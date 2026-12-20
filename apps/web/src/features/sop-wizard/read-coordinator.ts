/**
 * The rules of a polled read, without React (so they can be tested): one read in flight at a time, a poll tick that finds one running joins it instead of starting or aborting
 * another, a reload asked for by the user waits for the running read and then reads once more (its answer is never older than the request), disposing aborts the read and drops
 * its answer, and `stopWhen` marks the data as final (a finished run) so the page stops polling it.
 */
export interface ReadCoordinatorOptions<T> {
  read: (signal: AbortSignal) => Promise<T>;
  onData: (data: T) => void;
  onError: (error: unknown) => void;
  stopWhen?: (data: T) => boolean;
}
export interface ReadCoordinator {
  /** A poll tick, a focus or the first read: starts a read, or joins the one running. */
  run: () => Promise<void>;
  /** The user (or a decision) asked for fresh data. */
  reload: () => Promise<void>;
  /** True once the last answer said nothing will change any more. */
  readonly over: boolean;
  /** How many reads were actually started (tests read it). */
  readonly started: number;
  dispose: () => void;
}

export function createReadCoordinator<T>(options: ReadCoordinatorOptions<T>): ReadCoordinator {
  let flight: Promise<void> | null = null, controller: AbortController | null = null, disposed = false, over = false, started = 0;
  const run = (): Promise<void> => {
    if (flight) return flight;
    if (disposed) return Promise.resolve();
    const abort = new AbortController();
    controller = abort;
    started++;
    const current: Promise<void> = (async () => {
      try {
        const data = await options.read(abort.signal);
        if (disposed) return;
        over = Boolean(options.stopWhen?.(data));
        options.onData(data);
      } catch (error) {
        if (!disposed && !abort.signal.aborted) options.onError(error);
      }
    })().finally(() => { if (flight === current) flight = null; });
    flight = current;
    return current;
  };
  const reload = async (): Promise<void> => {
    const running = flight;
    if (running) await running;
    await run();
  };
  return { run, reload, get over() { return over; }, get started() { return started; }, dispose: () => { disposed = true; controller?.abort(); flight = null; } };
}
