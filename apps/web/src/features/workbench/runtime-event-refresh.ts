export type RuntimeEventStream = Pick<EventSource, 'addEventListener' | 'removeEventListener' | 'close'> & { readonly readyState?: number };
export const WORKBENCH_EVENTS = ['graph.job.updated', 'task.updated', 'workbench.changed', 'production.node.updated', 'production.completed', 'production.failed', 'production.resumed'] as const;
// Long-lived streams share the browser's per-origin connection budget with media.
const streams = new Map<string, { stream: RuntimeEventStream; users: number }>();

/** Coalesce invalidations, re-read after reconnect/focus, and never start a polling loop or perform writes. */
export function subscribeRuntimeRefresh(load: () => Promise<unknown>, options: {
  projectId?: string;
  taskId?: string;
  events?: readonly string[];
  connect?: (url: string) => RuntimeEventStream;
  focusTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  visibilityTarget?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
  onConnection?: (state: 'connected' | 'disconnected') => void;
  onError?: (error: unknown) => void;
  initialRead?: boolean;
} = {}) {
  const visibility = options.visibilityTarget ?? (typeof document === 'undefined' ? undefined : document);
  let stopped = false, running = false, pending = false;
  let initialPending = options.initialRead === true, initialTimer: ReturnType<typeof setTimeout> | undefined;
  const invalidate = () => {
    if (stopped) return;
    pending = true;
    if (running || visibility?.hidden) return;
    running = true;
    void (async () => {
      try {
        while (pending && !stopped && !visibility?.hidden) {
          pending = false;
          try { await load(); } catch (error) { if (!stopped) options.onError?.(error); }
        }
      } finally { running = false; }
    })();
  };
  const query = [options.projectId ? 'project_id=' + encodeURIComponent(options.projectId) : '', options.taskId ? 'task_id=' + encodeURIComponent(options.taskId) : ''].filter(Boolean).join('&');
  const url = `/api/events/stream${query ? '?' + query : ''}`;
  const events = options.events ?? WORKBENCH_EVENTS;
  let shared: { stream: RuntimeEventStream; users: number } | undefined;
  const initial = () => { if (initialPending) { initialPending = false; clearTimeout(initialTimer); invalidate(); } };
  const opened = () => { initialPending = false; clearTimeout(initialTimer); options.onConnection?.('connected'); invalidate(); };
  const failed = () => { options.onConnection?.('disconnected'); initial(); };
  const attach = () => {
    if (stopped || visibility?.hidden || shared) return;
    shared = (!options.connect && streams.get(url)) || { stream: (options.connect ?? (url => new EventSource(url)))(url), users: 0 };
    if (!options.connect) streams.set(url, shared);
    shared.users++;
    shared.stream.addEventListener('open', opened); shared.stream.addEventListener('error', failed);
    for (const event of events) shared.stream.addEventListener(event, invalidate);
    if (initialPending) initialTimer = setTimeout(initial, 250);
    if (shared.stream.readyState === 1) opened();
  };
  const detach = () => {
    clearTimeout(initialTimer);
    if (!shared) return;
    const current = shared; shared = undefined;
    current.stream.removeEventListener('open', opened); current.stream.removeEventListener('error', failed);
    for (const event of events) current.stream.removeEventListener(event, invalidate);
    if (--current.users === 0) {
      current.stream.close();
      if (!options.connect) streams.delete(url);
    }
  };
  const focused = () => { if (!running && !initialPending) invalidate(); };
  const visible = () => {
    if (visibility?.hidden) { detach(); options.onConnection?.('disconnected'); }
    else if (!shared) { initialPending = true; attach(); }
  };
  options.focusTarget?.addEventListener('focus', focused);
  visibility?.addEventListener('visibilitychange', visible);
  attach();
  return () => {
    if (stopped) return;
    stopped = true;
    detach();
    options.focusTarget?.removeEventListener('focus', focused);
    visibility?.removeEventListener('visibilitychange', visible);
  };
}
