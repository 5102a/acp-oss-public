import React, { useEffect, useState } from 'react';
import { LazySuspense } from './lazy-recovery.tsx';
import { canvasPath, homePath, parseAppRoute, type HomeSection } from './app-route.ts';
import type { SubjectView } from './api.ts';
import { Loading } from './design-system/index.ts';

const HomeShell = React.lazy(() => import('./HomeShell.tsx').then(module => ({ default: module.HomeShell })));
const MvEval = React.lazy(() => import('./features/mv-eval/MvEval.tsx'));
const StudioApp = React.lazy(() => import('./StudioApp.tsx').then(module => ({ default: module.StudioApp })));

/** The workbench does not load the canvas. Once opened, the studio owns its pending saves for this session. */
export function App() {
  const initial = parseAppRoute(location.pathname);
  const [studio, setStudio] = useState(initial.kind === 'canvas');
  const [section, setSection] = useState<HomeSection>(initial.kind === 'home' ? initial.section : 'projects');
  const [subject, setSubject] = useState<SubjectView>();
  useEffect(() => {
    if (!studio) document.documentElement.dataset.surface = 'home';
  }, [studio]);
  useEffect(() => {
    const update = () => { const route = parseAppRoute(location.pathname); if (route.kind === 'canvas') setStudio(true); else setSection(route.section); };
    window.addEventListener('popstate', update); return () => window.removeEventListener('popstate', update);
  }, []);
  const navigate = (next: HomeSection) => {
    if (location.pathname !== homePath(next)) history.pushState({}, '', homePath(next));
    // The 漫剧与 MV page keeps the open production in the query: its own menu entry goes back to the list (the page re-reads the address on popstate).
    else if (next === 'productions' && location.search) { history.pushState({}, '', homePath(next)); window.dispatchEvent(new PopStateEvent('popstate')); }
    setSection(next);
  };
  return <LazySuspense resetKey={studio ? "studio" : section} fallback={<Loading block label="正在打开工作区…" />}>
    {location.pathname.replace(/\/$/, '') === '/mv-eval' ? <MvEval /> : studio ? <StudioApp initialSubject={subject} /> : <HomeShell initialSection={section} onNavigateSection={navigate}
      onEnterProject={id => { localStorage.setItem('acp.currentProject', id); history.pushState({}, '', canvasPath(id)); setStudio(true); }}
      onProjectsChanged={id => { if (id && localStorage.getItem('acp.currentProject') === id) localStorage.removeItem('acp.currentProject'); }}
      onPlaceSubject={value => { setSubject(value); setStudio(true); }} />}
  </LazySuspense>;
}
