import React, { useEffect, useMemo, useState } from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";
import { Alert, Button, Dialog, HumanOnly, Tabs } from "../../design-system/index.ts";
import { MusicPipelineClient, musicPipelineErrorMessage } from "../music/music-pipeline-client.ts";
import { EstimateTable } from "./autopilot/AutopilotCards.tsx";
import { defaultAutopilotClient, type AutopilotClient } from "./autopilot/autopilot-client.ts";
import { useEstimate, useStartProduction } from "./autopilot/use-new-production.ts";
import { DramaForm, EMPTY_DRAMA_FORM, EMPTY_MV_FORM, MvForm, type DramaFormState, type MvFormState } from "./NewProductionForms.tsx";
import { finalizedSongChoices, newDramaBrief, newScriptFirstMvBrief, type MvSongChoice } from "./new-production-model.ts";

const musicClient = new MusicPipelineClient();

/** 开工前: what the brief would cost, or what is still missing. An estimate, not a quote; the real prices are confirmed where the money is spent. */
function EstimateBlock({ missing, status, error, estimate }: { missing: string[]; status: ReturnType<typeof useEstimate>["status"]; error: string | null; estimate: ReturnType<typeof useEstimate>["estimate"] }): JSX.Element {
  if (missing.length) return <p className="sw-handover-missing" role="status">还差：{missing.join("；")}</p>;
  if (status === "error") return <Alert tone="danger">没能算出费用估算：{error}</Alert>;
  if (!estimate) return <p className="ds-hint ap-estimate-wait" role="status" aria-busy="true">正在估算费用…</p>;
  return <div className="sw-handover" role="status" aria-busy={status === "loading"}>
    <p className="sw-handover-lead">下面是开工前的费用估算。点「确认费用并开工」后，系统会自己往下做，只在需要你决定的地方停下来；超出这个范围的花费会先停下来等你确认。</p>
    <EstimateTable estimate={estimate} />
  </div>;
}

export interface NewProductionDialogProps {
  onClose: () => void;
  /** The production the user has just started (the dialog is closed by the caller, which also takes the user to it). */
  onStarted: (view: AutopilotProductionView) => void;
  initialKind?: "drama" | "mv";
  client?: AutopilotClient;
}

/**
 * 新建制作: pick 漫剧/短剧 or MV, fill the choices, see the estimate, and press the one button 「确认费用并开工」 (the user's own decision: the lock and 「只供你本人」). The page creates the
 * production and starts it; nothing is copied to an Agent any more.
 */
export function NewProductionDialog({ onClose, onStarted, initialKind = "mv", client = defaultAutopilotClient }: NewProductionDialogProps): JSX.Element {
  const [kind, setKind] = useState<"drama" | "mv">(initialKind);
  const [mv, setMv] = useState<MvFormState>(EMPTY_MV_FORM), [drama, setDrama] = useState<DramaFormState>(EMPTY_DRAMA_FORM);
  const [songs, setSongs] = useState<MvSongChoice[] | null>(null), [songsError, setSongsError] = useState("");
  useEffect(() => {
    let active = true;
    void musicClient.listSongs().then(list => { if (active) setSongs(finalizedSongChoices(list)); }, failure => { if (active) setSongsError(musicPipelineErrorMessage(failure)); });
    return () => { active = false; };
  }, []);
  const song = songs?.find(item => item.songId === mv.songId) ?? null;
  const draft = useMemo(() => kind === "mv"
    ? newScriptFirstMvBrief(song, mv.aspect)
    : newDramaBrief({ title: drama.title, idea: drama.idea, seconds: drama.seconds, aspect: drama.aspect, styles: drama.styles, site: drama.site, budget: drama.budget, storyboardReviewStop: drama.review }),
  [kind, song, mv, drama]);
  const estimate = useEstimate(kind === "drama" ? draft.brief : null, client);
  const starter = useStartProduction(client, estimate.refresh);
  const ready = draft.brief !== null && (kind === "mv" || estimate.status === "ready" && estimate.estimate !== null) && !starter.busy;
  const start = async () => {
    if (!draft.brief) return;
    const view = kind === "mv" ? await starter.createDraft(draft.brief) : estimate.estimate ? await starter.start(draft.brief, estimate.estimate) : null;
    if (view) onStarted(view);
  };
  return <Dialog open size="wide" onClose={onClose} title="新建一次制作" description="选一个模板开始；填好后先看费用估算，确认后系统自动往下做，只在需要你决定的步骤停下来。"
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <span className="ap-confirm">{kind === "drama" && <HumanOnly />}<Button variant="primary" busy={starter.busy} disabled={!ready} onClick={() => void start()}>{kind === "mv" ? "下一步：选择范围" : "确认费用并开工"}</Button></span>
    </>}>
    <Tabs aria-label="制作类型" value={kind} onChange={value => setKind(value as "drama" | "mv")} items={[{ value: "drama", label: "漫剧 / 短剧" }, { value: "mv", label: "MV" }]} />
    {kind === "mv" ? <MvForm value={mv} onChange={setMv} songs={songs} songsError={songsError} /> : <DramaForm value={drama} onChange={setDrama} />}
    {kind === "drama" ? <EstimateBlock missing={draft.missing} status={estimate.status} error={estimate.error} estimate={estimate.estimate} /> : draft.missing.length > 0 && <p className="sw-handover-missing">还差：{draft.missing.join("；")}</p>}
    {starter.notice && <Alert tone={starter.notice.tone}>{starter.notice.text}</Alert>}
  </Dialog>;
}
