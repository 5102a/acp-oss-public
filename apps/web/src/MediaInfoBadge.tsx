import React, { useEffect, useRef, useState } from "react";
import { MediaInfoLine } from "./design-system/index.ts";
import { materialIdFromUrl } from "./runtime-api.ts";
import { useMediaInfo, type MediaInfoState } from "./media-info.ts";
import type { MediaInfoDisplayInput } from '@acp/contract/media-info';

export interface MediaInfoBadgeProps {
  /** The Runtime material to describe. Without it the id is read from `url` (a /api/materials/<id>/download or /poster link). */
  materialId?: string | null;
  url?: string | null;
  /** Audio has no size: nothing is shown. */
  kind?: "image" | "video" | "audio";
  /** `compact`: size and aspect only (library and catalog cards). */
  variant?: "full" | "compact";
  /** Delay list-card metadata until near the viewport; previews read immediately by default. */
  lazy?: boolean;
  /** The size the page measured by decoding the media itself; shown, marked as such, only when the Runtime has none. */
  browserSize?: { width: number; height: number } | null;
  className?: string;
  /** Measured metadata for bundled media with no Runtime material id. */
  staticInfo?: MediaInfoDisplayInput;
}

const waiting = new Map<Element, () => void>();
let viewportObserver: IntersectionObserver | undefined;
function observeMediaInfo(element: Element, visible: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") { visible(); return () => {}; }
  viewportObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const notify = waiting.get(entry.target);
      if (!notify) continue;
      waiting.delete(entry.target); viewportObserver!.unobserve(entry.target); notify();
    }
  }, { rootMargin: "200px" });
  waiting.set(element, visible); viewportObserver.observe(element);
  return () => { waiting.delete(element); viewportObserver!.unobserve(element); };
}

/** The pure content of a badge for a read state (exported so the states can be rendered and tested without a Runtime). */
export function MediaInfoBadgeView({ state, kind, variant = "full", browserSize, className }: { state: MediaInfoState; kind?: "image" | "video"; variant?: "full" | "compact"; browserSize?: { width: number; height: number } | null; className?: string }): JSX.Element | null {
  if (state.status === "hidden" || state.status === "idle") return null;
  if (state.status === "loading") return <MediaInfoLine loading className={className} />;
  // The read itself failed: say so, and never claim the media has no recorded model.
  if (state.status === "error") return <MediaInfoLine className={className} info={{ kind: "other", probe: "failed" }} title={state.message} variant={variant} />;
  const info = state.info;
  if (info.kind === "other" && info.probe === "unavailable") return null;
  const useBrowser = info.width === null && browserSize && info.probe !== "pending";
  return <MediaInfoLine className={className} variant={variant}
    info={useBrowser ? { ...info, width: browserSize.width, height: browserSize.height, aspect: null, aspect_exact: null, aspect_reduced: null, megapixels: null, probe: "ready", measured_by: "browser" } : info} />;
}

/**
 * The size, aspect and generating model line under a preview ("1080×1920 · 9:16 · Krea 2"). Reads the Runtime through the batched reader; hides itself for
 * audio, for media that is not a Runtime material (a /showcase/ sample) and when an older Runtime has no media info. Add it to every new place that previews a
 * generated image or video (apps/web/AGENTS.md).
 */
export function MediaInfoBadge({ materialId, url, kind, variant = "full", browserSize, className, staticInfo, lazy = false }: MediaInfoBadgeProps): JSX.Element | null {
  const id = kind === "audio" || staticInfo ? null : materialId ?? materialIdFromUrl(url);
  const target = useRef<HTMLDivElement>(null), [visibleId, setVisibleId] = useState<string | null>(null);
  const deferred = Boolean(lazy && id && visibleId !== id);
  const state = useMediaInfo(deferred ? null : id);
  useEffect(() => {
    if (!deferred || !target.current || !id) return;
    return observeMediaInfo(target.current, () => setVisibleId(id));
  }, [deferred, id]);
  if (kind === 'audio') return null;
  if (staticInfo) return <MediaInfoLine info={staticInfo} variant={variant} className={className} />;
  if (!id) return null;
  const line = <MediaInfoBadgeView state={deferred || lazy && state.status === "idle" ? { status: "loading" } : state} kind={kind === "video" ? "video" : "image"} variant={variant} browserSize={browserSize} className={className} />;
  return deferred ? <div ref={target}>{line}</div> : line;
}
