import React, { useEffect, useId, useRef, useState } from "react";
import { Page, PageHeader, Tabs, Loading, useSkin } from "../../design-system/index.ts";
import { isMusicFrameMessage } from "./music-frame.ts";
import { MusicPipelinePage } from "./MusicPipelinePage.tsx";
import { LazySuspense } from "../../lazy-recovery.tsx";
import "../workbench/usage-line.css";

const MusicCreatePanel = React.lazy(() => import("./MusicCreatePanel.tsx").then(module => ({ default: module.MusicCreatePanel })));
const InstrumentStudio = React.lazy(() => import('./InstrumentStudio.tsx').then(module => ({ default: module.InstrumentStudio })));
type View = "pipeline" | "create" | "library" | "instruments";
function readView(): View {
  const view = new URLSearchParams(window.location.search).get("view");
  return view === "create" || view === "library" || view === "instruments" ? view : "pipeline";
}

/** One ACP music entry, combining pipeline, creation plans, instrument atlas, and Runtime catalogue. */
export function MusicWorkspace({ searchTerm = "" }: { searchTerm?: string }): JSX.Element {
  const tabId = useId();
  const { skin, mode, scheme } = useSkin();
  const [view, setView] = useState<View>(readView);
  const [query, setQuery] = useState(window.location.search);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const sync = () => { setView(readView()); setQuery(window.location.search); };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    const syncSelection = (event: MessageEvent) => {
      if (!isMusicFrameMessage(event, frame.current?.contentWindow, window.location.origin, 'acp-library-selection') || typeof event.data.songId !== 'string') return;
      const url = new URL(window.location.href);
      url.searchParams.set('song', event.data.songId);
      window.history.replaceState(null, '', url);
    };
    window.addEventListener('message', syncSelection);
    return () => window.removeEventListener('message', syncSelection);
  }, []);
  const navigate = (next: View) => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", next);
    window.history.pushState(null, "", url);
    setView(next); setQuery(url.search);
  };
  const songId = new URLSearchParams(query).get("song");
  const libraryQuery = new URLSearchParams({ embedded: "1" });
  if (songId) libraryQuery.set("song", songId);
  const frameSource = `/api/music-library/view#${libraryQuery}`;
  if (searchTerm.trim()) libraryQuery.set("q", searchTerm.trim());
  const source = `/api/music-library/view#${libraryQuery}`;
  const syncSearch = () => { if (view === 'library') frame.current?.contentWindow?.postMessage({ type: 'acp-library-search', query: searchTerm }, window.location.origin); };
  useEffect(syncSearch, [view, searchTerm, frameSource]);
  const syncSkin = () => frame.current?.contentWindow?.postMessage({ type: 'acp-skin', id: skin.id, mode }, window.location.origin);
  useEffect(() => {
    syncSkin();
    const ready = (event: MessageEvent) => {
      if (isMusicFrameMessage(event, frame.current?.contentWindow, window.location.origin, 'acp-skin-ready')) syncSkin();
    };
    window.addEventListener('message', ready);
    return () => window.removeEventListener('message', ready);
  }, [skin.id, mode, scheme, frameSource]);
  const independentSource = new URL(source, window.location.href);
  independentSource.searchParams.set('skin', skin.id);
  independentSource.searchParams.set('appearance', mode);
  useEffect(() => {
    const element = frame.current;
    if (view !== 'library' || !element) return;
    const fit = () => {
      const tokens = getComputedStyle(element);
      element.style.setProperty('--music-frame-height', `${Math.max(parseFloat(tokens.getPropertyValue('--c-s-28')) * 4,
        window.innerHeight - element.getBoundingClientRect().top - parseFloat(tokens.getPropertyValue('--c-s-8')))}px`);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(element.parentElement!); window.addEventListener('resize', fit); fit();
    return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
  }, [view, frameSource]);
  const views = [['pipeline', '歌曲队列'], ['create', 'Agent 的方案'], ['instruments', '乐器试听台'], ['library', '创作曲库']] as const;
  return <Page className="music-workspace">
    <PageHeader
      title="音乐创作"
      actions={<>
        {view === "library" && <a className="ds-btn" href={independentSource.pathname + independentSource.search + independentSource.hash} target="_blank" rel="noreferrer">独立打开 ↗</a>}
      </>}
    />
    <Tabs className="music-workspace-tabs" aria-label="音乐工作区" value={view} onChange={(next) => navigate(next as View)} items={views.map(([value, label]) => ({ value, label, id: `${tabId}-tab-${value}`, controls: `${tabId}-panel` }))} />
    <div id={`${tabId}-panel`} role="tabpanel" aria-labelledby={`${tabId}-tab-${view}`} tabIndex={0}>{view === "pipeline" ? <MusicPipelinePage searchTerm={searchTerm} /> : view === "create" ? <LazySuspense fallback={<Loading block label="正在读取 Agent 的方案…" />}><MusicCreatePanel /></LazySuspense> : view === 'instruments' ? <React.Suspense fallback={<Loading label="正在加载乐器试听台…" />}><InstrumentStudio /></React.Suspense> :
      <iframe ref={frame} key={frameSource} className="music-workspace-frame is-library" title="创作曲库" src={frameSource} onLoad={() => { syncSearch(); syncSkin(); }} />}</div>
  </Page>;
}
