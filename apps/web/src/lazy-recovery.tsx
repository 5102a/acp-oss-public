import React, { Suspense } from 'react';
import { Alert, Button, Loading } from './design-system/index.ts';

/**
 * Recovery from a stale page. After the web build is replaced, a tab opened on the old build still points at chunk files that no longer exist, so the
 * first lazy section it opens fails to import and (without a boundary) React unmounts the whole app to a blank page.
 *
 *  - A chunk-load failure reloads the whole page once (guarded by a sessionStorage stamp, at most once per CHUNK_RELOAD_WINDOW_MS) so the tab picks up the
 *    current build. The failure is seen twice on purpose: Vite's `vite:preloadError` event (installChunkRecovery) and the boundary around every lazy region.
 *  - If the failure persists after that reload (or the stamp cannot be kept), the region shows a clear notice with a 「刷新页面」 button instead of nothing.
 */

export const CHUNK_RELOAD_STAMP_KEY = 'acp.web.chunk-reload-at';
export const CHUNK_RELOAD_WINDOW_MS = 60_000;

// Chrome / Firefox / Safari wording for a failed dynamic import, Vite's CSS preload failure, a chunk answered with index.html (wrong MIME), webpack-style names.
const CHUNK_LOAD_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Failed to load module script|Loading (CSS )?chunk [\w-]+ failed|ChunkLoadError/i;

/** True for the errors a dynamic import raises when the chunk file is gone (an old tab after a rebuild) or cannot be fetched. */
export function isChunkLoadError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const text = typeof error === 'string' ? error
    : typeof error === 'object' ? `${String((error as { name?: unknown }).name ?? '')}: ${String((error as { message?: unknown }).message ?? '')}` : '';
  return CHUNK_LOAD_ERROR.test(text);
}

export interface ChunkRecoveryEnv {
  /** Where the last-reload stamp lives; null when the browser gives no storage (then no automatic reload is attempted, so it can never loop). */
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  now: () => number;
  reload: () => void;
}
export type ChunkRecoveryResult = 'reloading' | 'suppressed';
export interface ChunkRecovery {
  /** True once this page has scheduled its reload. */
  readonly pending: boolean;
  /** Reloads the page unless it already did within the window. Never throws. */
  recover: () => ChunkRecoveryResult;
}

export function createChunkRecovery(env: () => ChunkRecoveryEnv, windowMs = CHUNK_RELOAD_WINDOW_MS): ChunkRecovery {
  let pending = false;
  return {
    get pending() { return pending; },
    recover() {
      if (pending) return 'reloading';
      const { storage, now, reload } = env();
      try {
        if (!storage) return 'suppressed';
        const at = now(), last = Number(storage.getItem(CHUNK_RELOAD_STAMP_KEY));
        if (Number.isFinite(last) && last > 0 && at - last >= 0 && at - last < windowMs) return 'suppressed';
        storage.setItem(CHUNK_RELOAD_STAMP_KEY, String(at));
      } catch { return 'suppressed'; }
      pending = true;
      try { reload(); } catch { pending = false; return 'suppressed'; }
      return 'reloading';
    },
  };
}

function browserEnv(): ChunkRecoveryEnv {
  let storage: Storage | null = null;
  try { storage = window.sessionStorage; } catch { storage = null; }
  return { storage, now: () => Date.now(), reload: () => window.location.reload() };
}

/** The recovery of this page (one reload per window, shared by the event listener and every boundary). */
export const chunkRecovery: ChunkRecovery = createChunkRecovery(browserEnv);

/**
 * Listens to Vite's `vite:preloadError` (a lazy import's script or CSS preload failed). The event is not cancelled, so the import still rejects and the
 * boundary around the lazy region reports it if the reload is not possible.
 */
export function installChunkRecovery(target: Pick<Window, 'addEventListener'> = window, recovery: ChunkRecovery = chunkRecovery): void {
  target.addEventListener('vite:preloadError', () => { recovery.recover(); });
}

interface BoundaryProps {
  /** A change of this value clears a shown error (the user moved to another section). */
  resetKey?: unknown;
  recovery?: ChunkRecovery;
  children?: React.ReactNode;
}
interface BoundaryState { error: unknown; failed: boolean; reloading: boolean; resetKey: unknown }

const reloadPage = () => window.location.reload();

/** Catches a failed lazy import (or any render error) of its region and shows what happened and how to fix it, never a blank area. */
export class LazyErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, failed: false, reloading: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> { return { error, failed: true, reloading: false }; }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    return Object.is(props.resetKey, state.resetKey) ? null : { error: null, failed: false, reloading: false, resetKey: props.resetKey };
  }

  componentDidCatch(error: unknown): void {
    if (isChunkLoadError(error) && (this.props.recovery ?? chunkRecovery).recover() === 'reloading') this.setState({ reloading: true });
  }

  render(): React.ReactNode {
    const { failed, error, reloading } = this.state;
    if (!failed) return this.props.children;
    if (reloading) return <Loading label="网页刚更新，正在重新载入…" />;
    if (isChunkLoadError(error)) {
      return (
        <Alert tone="warn" title="网页已更新，这个页面需要刷新才能打开" role="alert">
          <p>你打开的是旧版本的页面，新版本里找不到这一块内容。点「刷新页面」载入最新版本即可。</p>
          <Button variant="primary" onClick={reloadPage}>刷新页面</Button>
        </Alert>
      );
    }
    const detail = error instanceof Error && error.message ? error.message : '';
    return (
      <Alert tone="danger" title="这一块内容没能打开">
        {detail && <p>{detail}</p>}
        <p>可以刷新页面再试一次。</p>
        <Button variant="primary" onClick={reloadPage}>刷新页面</Button>
      </Alert>
    );
  }
}

/** `Suspense` for lazy sections: the same loading fallback, plus a boundary so a failed import shows the refresh notice instead of a blank page. */
export function LazySuspense({ fallback, resetKey, children }: { fallback?: React.ReactNode; resetKey?: unknown; children?: React.ReactNode }): JSX.Element {
  return <LazyErrorBoundary resetKey={resetKey}><Suspense fallback={fallback}>{children}</Suspense></LazyErrorBoundary>;
}
