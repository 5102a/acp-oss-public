import { useEffect, useState } from "react";
import type { MediaInfoData } from "@acp/contract/media-info";
import { formatApiError } from "./runtime-api.ts";
import { readMaterialMediaInfo } from "./material-library-api.ts";

/**
 * Batched reader of the Runtime's media info (size, aspect, model) with a per-material memory cache. Every preview and card asks for one material;
 * the asks of one tick are sent together (up to 100 ids per request). Material bytes never change, so a ready answer is kept for the page's life.
 * A video whose size is still being read answers `pending`; while observed it is asked again a few times, then shown as unread.
 * An older Runtime without the endpoint (404) hides the line everywhere instead of reporting an error on every card.
 */
export type MediaInfoState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; info: MediaInfoData }
  | { status: "hidden" }
  | { status: "error"; message: string };

export interface MediaInfoReaderOptions {
  fetchBatch: (ids: string[]) => Promise<MediaInfoData[]>;
  /** Called with the HTTP status of a failed batch (undefined for a network error); true = the Runtime does not know the endpoint. */
  isMissingEndpoint?: (error: unknown) => boolean;
  describeError?: (error: unknown) => string;
  schedule?: (task: () => void, delayMs: number) => unknown;
  maxBatch?: number;
  pendingRetryMs?: number;
  pendingRetries?: number;
  errorRetryMs?: number;
}

type Listener = () => void;
type Entry = { state: MediaInfoState; listeners: Set<Listener>; retries: number; queued: boolean; retryAt: number; exhausted: boolean; retryVersion: number };

export interface MediaInfoReader {
  get(id: string): MediaInfoState;
  /** Starts reading when nothing is known yet (or a retry is due); returns at once. */
  request(id: string): void;
  /** The first returning observer resumes unfinished probing; the last one leaving stops automatic repeats. */
  subscribe(id: string, listener: Listener): () => void;
  /** Forgets everything (tests; a changed Runtime). */
  reset(): void;
}

export function createMediaInfoReader(options: MediaInfoReaderOptions): MediaInfoReader {
  const { fetchBatch, schedule = (task, delay) => setTimeout(task, delay) } = options;
  const maxBatch = Math.min(100, options.maxBatch ?? 100), pendingRetryMs = options.pendingRetryMs ?? 2000, pendingRetries = options.pendingRetries ?? 15, errorRetryMs = options.errorRetryMs ?? 30_000;
  const describe = options.describeError ?? (error => (error instanceof Error ? error.message : String(error)));
  const entries = new Map<string, Entry>(), queue: string[] = [];
  let flushScheduled = false, endpointMissing = false;
  const entry = (id: string): Entry => { let value = entries.get(id); if (!value) { value = { state: { status: "idle" }, listeners: new Set(), retries: 0, queued: false, retryAt: 0, exhausted: false, retryVersion: 0 }; entries.set(id, value); } return value; };
  const set = (id: string, state: MediaInfoState) => { const value = entry(id); value.state = state; for (const listener of [...value.listeners]) listener(); };
  const enqueue = (id: string) => {
    const value = entry(id);
    if (value.queued) return;
    value.queued = true; queue.push(id);
    if (!flushScheduled) { flushScheduled = true; schedule(() => { flushScheduled = false; void flush(); }, 0); }
  };
  async function flush(): Promise<void> {
    while (queue.length) {
      const batch = queue.splice(0, maxBatch).filter(id => {
        const value = entry(id);
        if (!value.listeners.size && value.state.status === "ready" && value.state.info.probe === "pending") { value.queued = false; return false; }
        return true;
      });
      if (!batch.length) continue;
      if (endpointMissing) { for (const id of batch) { entry(id).queued = false; set(id, { status: "hidden" }); } continue; }
      let items: MediaInfoData[];
      try { items = await fetchBatch(batch); }
      catch (error) {
        if (options.isMissingEndpoint?.(error)) { endpointMissing = true; for (const id of batch) set(id, { status: "hidden" }); continue; }
        for (const id of batch) {
          const value = entry(id);
          set(id, { status: "error", message: describe(error) });
          value.retryAt = Date.now() + errorRetryMs;
        }
        continue;
      } finally { for (const id of batch) entry(id).queued = false; }
      const byId = new Map(items.map(item => [item.material_id, item]));
      for (const id of batch) {
        const item = byId.get(id), value = entry(id);
        if (!item) { set(id, { status: "hidden" }); continue; }
        if (item.probe === "pending" && value.retries < pendingRetries) {
          value.retries += 1;
          set(id, { status: "ready", info: item });
          const version = ++value.retryVersion;
          if (value.listeners.size) schedule(() => {
            if (entries.get(id) === value && value.retryVersion === version && value.listeners.size) enqueue(id);
          }, pendingRetryMs * (1 + Math.floor(value.retries / 5)));
        } else if (item.probe === "pending") {
          value.exhausted = true; value.retries = 0; value.retryAt = Date.now() + errorRetryMs * 2;
          set(id, { status: "ready", info: { ...item, probe: "failed", probe_note: "尺寸还没读出来，稍后重新打开预览再看" } });
        }
        else set(id, { status: "ready", info: item });
      }
    }
  }
  return {
    get: id => entries.get(id)?.state ?? { status: "idle" },
    request(id) {
      const value = entry(id);
      if (value.exhausted && Date.now() >= value.retryAt) { value.exhausted = false; enqueue(id); return; }
      if (value.state.status === "idle" || (value.state.status === "error" && Date.now() >= value.retryAt)) {
        if (value.state.status === "idle") value.state = { status: "loading" };
        enqueue(id);
      }
    },
    subscribe(id, listener) {
      const value = entry(id), resume = !value.listeners.size && value.state.status === "ready" && value.state.info.probe === "pending";
      value.listeners.add(listener);
      if (resume) { value.retryVersion++; enqueue(id); }
      return () => { value.listeners.delete(listener); if (!value.listeners.size) value.retryVersion++; };
    },
    reset() { entries.clear(); queue.length = 0; endpointMissing = false; },
  };
}

/** True when the Runtime has no media-info route (an older Runtime): 404/405, or the 400 of /materials-v2/:id refusing the unknown `ids` query key. The badge then hides. */
export function missingMediaInfoEndpoint(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { httpStatus, message } = error as { httpStatus?: number; message?: unknown };
  return httpStatus === 404 || httpStatus === 405 || (httpStatus === 400 && typeof message === "string" && /Unrecognized key/.test(message) && /ids/.test(message));
}

const runtimeReader = createMediaInfoReader({
  fetchBatch: async ids => (await readMaterialMediaInfo(ids)).items,
  isMissingEndpoint: missingMediaInfoEndpoint,
  describeError: formatApiError,
});

/** The state of one material's media info; asks the Runtime once per page. Pass null for media that has no Runtime record (nothing is read). */
export function useMediaInfo(materialId: string | null | undefined, reader: MediaInfoReader = runtimeReader): MediaInfoState {
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!materialId) return;
    const unsubscribe = reader.subscribe(materialId, () => rerender(value => value + 1));
    reader.request(materialId);
    // Re-render once for a state that arrived between render and subscribe.
    rerender(value => value + 1);
    return unsubscribe;
  }, [materialId, reader]);
  return materialId ? reader.get(materialId) : { status: "idle" };
}

/** The model label of a material for places that show only a name ("Krea 2"); null while unread, unknown or hidden. */
export function useMediaModelLabel(materialId: string | null | undefined): string | null {
  const state = useMediaInfo(materialId);
  return state.status === "ready" ? state.info.model.label : null;
}
