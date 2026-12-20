import React, { useCallback, useEffect, useState } from "react";
import { Button, Loading, Page } from "../../design-system/index.ts";
import { LazySuspense } from "../../lazy-recovery.tsx";
import { parseProductionSearch, productionSearch } from "./sop-wizard-model.ts";
import { DramaRunPage } from "./DramaRunPage.tsx";
import { ProductionsIndex } from "./ProductionsIndex.tsx";
import { AutopilotEarlyPage } from "./autopilot/AutopilotEarlyPage.tsx";
import { AutopilotRunTop } from "./autopilot/AutopilotRunTop.tsx";
import "./sop-wizard.css";
import "./sop-wizard-bodies.css";
import "./autopilot/autopilot.css";

const MvRunPage = React.lazy(() => import("./MvRunPage.tsx").then(module => ({ default: module.MvRunPage })));

/**
 * The 漫剧与 MV page. `/productions` is the list; `?drama=<project>:<run>` and `?mv=<song>:<9x16|16x9>` (with an optional `&step=<step id>`) open one production in its
 * step-by-step page, and `?production=<id>` opens an autopilot production whose run is not built yet (it moves on to the run page by itself once the run exists). The URL is the
 * state, so every view survives a refresh and the back button; the separator and the encoding are in sop-wizard-model (productionSearch).
 */
export function ProductionsWorkspace(): JSX.Element {
  const [search, setSearch] = useState(() => window.location.search);
  useEffect(() => {
    const onPop = () => setSearch(window.location.search);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const { link, step } = parseProductionSearch(search);
  const go = useCallback((url: string, replace = false) => {
    if (replace) window.history.replaceState(null, "", url); else window.history.pushState(null, "", url);
    setSearch(new URL(url, window.location.origin).search);
  }, []);
  const onStepChange = useCallback((stepId: string | null) => { if (link) go(`/productions${productionSearch(link, stepId)}`, true); }, [link, go]);
  return <Page role="region" aria-label="漫剧与 MV" className="sw-workspace">
    {link === null && <ProductionsIndex onOpen={href => go(href)} />}
    {link !== null && <>
      <div className="sw-back"><Button size="sm" variant="quiet" icon="chevronLeft" onClick={() => go("/productions")}>全部制作</Button></div>
      {link.kind === "production" && <AutopilotEarlyPage key={link.productionId} productionId={link.productionId} onNavigate={go} />}
      {link.kind === "drama" && <AutopilotRunTop key={`${link.projectId}:${link.runId}`} link={link} onNavigate={href => go(href)}>
        <DramaRunPage projectId={link.projectId} runId={link.runId} requestedStep={step} onStepChange={onStepChange} />
      </AutopilotRunTop>}
      {link.kind === "mv" && <AutopilotRunTop key={`${link.songId}:${link.aspect}`} link={link} onNavigate={href => go(href)}>
        <LazySuspense fallback={<Loading block label="正在打开 MV 制作…" />}><MvRunPage songId={link.songId} aspect={link.aspect} requestedStep={step} onStepChange={onStepChange} /></LazySuspense>
      </AutopilotRunTop>}
    </>}
  </Page>;
}
