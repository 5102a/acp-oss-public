import { createReadCoordinator, type ReadCoordinator } from "../sop-wizard/read-coordinator.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { Alert, IconButton, Loading, Tabs } from "../../design-system/index.ts";
import { defaultMvClient, type MvClient } from "./mv-client.ts";
import { MvAspectBody } from "./MvAspectBody.tsx";
import { productionHref } from "../sop-wizard/sop-wizard-model.ts";
import { MV_POLL_MS, NO_MV_TEXT, aspectLabel, chooseAspect, failureText, presentAspects, type MVAspectRatio, type MvPipelineView } from "./mv-model.ts";

export interface MvPipelinePanelProps {
  songId: string;
  active?: boolean;
  /** The finalized version the song's MV confirmation posts to (the Runtime's ready-made request wins when it names one). */
  versionId: string | null;
  /** Bump to reload at once (after the page changed something else). */
  refreshKey?: number;
  /** Called after one of the user's MV decisions was recorded, so the song detail can reload too. */
  onChanged?: () => void;
  /** Test seam; the page uses the shared client. */
  client?: MvClient;
}

/**
 * The full-MV section of a song (docs/product-spec.md section 3, 7.2): one stepper per aspect (9:16 Douyin, 16:9 Bilibili) with the seven stages, who owns each
 * one, the last progress time, the stall mark and, under the stage that waits for the user, the card that holds the decision.
 * Read-only polling every 15 s while mounted; every write happens only on an explicit click and is followed by an immediate reload.
 */
export function MvPipelinePanel({ songId, active: enabled = true, versionId, refreshKey = 0, onChanged, client = defaultMvClient }: MvPipelinePanelProps): JSX.Element {
  const [view, setView] = useState<MvPipelineView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [choice, setChoice] = useState<MVAspectRatio | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const reader = useRef<ReadCoordinator | null>(null);
  const lastRefresh = useRef(refreshKey);
  const load = useCallback(() => reader.current?.reload() ?? Promise.resolve(), []);

  useEffect(() => { setView(null); setError(null); setLoading(true); setChoice(null); }, [songId]);
  useEffect(() => {
    if (!enabled) return;
    const mine = createReadCoordinator({
      read: signal => client.pipeline(songId, signal),
      onData: next => { setView(next); setError(null); setNow(Date.now()); setLoading(false); },
      onError: failure => { setError(failureText("读取 MV 进度失败", failure)); setLoading(false); },
    });
    reader.current = mine;
    const poll = () => { if (!document.hidden) void mine.run(); };
    poll();
    const timer = setInterval(poll, MV_POLL_MS);
    document.addEventListener('visibilitychange', poll); window.addEventListener('focus', poll);
    return () => { mine.dispose(); if (reader.current === mine) reader.current = null; clearInterval(timer); document.removeEventListener('visibilitychange', poll); window.removeEventListener('focus', poll); };
  }, [client, songId, enabled]);
  useEffect(() => {
    if (lastRefresh.current === refreshKey) return;
    lastRefresh.current = refreshKey;
    if (enabled) void load();
  }, [refreshKey, enabled, load]);

  const aspects = presentAspects(view);
  const selected = chooseAspect(aspects, choice);
  const active = aspects.find(item => item.aspect === selected) ?? null;

  const changed = useCallback(() => { void load(); onChanged?.(); }, [load, onChanged]);
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); }
  };

  return <section className="mv-panel" aria-label="MV 流水线">
    <header className="mv-panel-head">
      <h4 className="mv-panel-title"><UiIcon name="film" size={15} />MV 流水线</h4>
      {aspects.length > 0 && <Tabs aria-label="画幅" value={selected ?? ""} onChange={value => setChoice(value as MVAspectRatio)} items={aspects.map(item => ({ value: item.aspect,
        label: <>{aspectLabel(item.aspect)}{item.stages.some(stage => stage.state === "waiting_user") && <span className="mv-dot" title="这个画幅有等你决定的步骤" aria-label="等你决定" />}</> }))} />}
      {selected && <a className="ds-btn is-quiet is-sm mv-open-wizard" href={productionHref({ kind: "mv", songId, aspect: selected })}>在分步页面打开</a>}
      <IconButton aria-label="刷新 MV 进度" icon="rotateCw" disabled={loading} onClick={() => void load()} />
    </header>

    {error && <Alert tone="danger">{error}</Alert>}
    {loading && !view && !error && <Loading label="正在读取 MV 进度…" />}
    {view && aspects.length === 0 && <p className="mv-empty">{NO_MV_TEXT}</p>}

    {active && <MvAspectBody key={active.aspect} aspect={active} songId={songId} versionId={versionId} now={now} client={client}
      copied={copied} onCopy={copy} onChanged={changed} />}
  </section>;
}
