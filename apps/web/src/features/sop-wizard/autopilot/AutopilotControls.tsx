import React, { useState } from "react";
import type { AutopilotProductionView } from "@acp/contract/autopilot";
import { formatApiError } from "../../../api.ts";
import { Alert, Button, Dialog, Field, Textarea } from "../../../design-system/index.ts";
import { AutopilotClient, REVISION_CONFLICT_CODE, defaultAutopilotClient } from "./autopilot-client.ts";
import { autopilotIsFinal } from "./autopilot-model.ts";

/** 结束这次制作: the user's own words are required (the production stops for good; what was already made stays where it is). */
function EndDialog({ view, client, onClose, onEnded, onStale }: { view: AutopilotProductionView; client: AutopilotClient; onClose: () => void; onEnded: () => void; onStale: () => void }): JSX.Element {
  const [words, setWords] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await client.end(view.production_id, words.trim(), view.revision); onEnded(); }
    catch (failure) {
      const stale = (failure as { code?: string }).code === REVISION_CONFLICT_CODE;
      setError(stale ? "这次制作刚刚有变化，已刷新，请再点一次「结束制作」。" : formatApiError(failure));
      if (stale) onStale();
    }
    finally { setBusy(false); }
  };
  return <Dialog open size="md" onClose={onClose} title="结束这次制作" description="结束后系统不再往下做；已经生成的东西还在，已花的费用不退。"
    footer={<><Button onClick={onClose}>先不结束</Button><Button variant="danger" busy={busy} disabled={!words.trim()} onClick={() => void submit()}>结束制作</Button></>}>
    <Field label="为什么结束" required hint="写一句话，会记在这次制作的记录里。">
      <Textarea value={words} rows={3} maxLength={500} onChange={event => setWords(event.target.value)} />
    </Field>
    {error && <Alert tone="warn">{error}</Alert>}
  </Dialog>;
}

/** 结束 and its dialog: the button of the panel's controls, and the one a card offers next to its other choice (「再来一轮」 / 「结束」 at a stop). */
export function EndButton({ view, client = defaultAutopilotClient, onChanged, label = "结束", variant = "quiet", size = "sm" }: { view: AutopilotProductionView; client?: AutopilotClient; onChanged: () => void; label?: string; variant?: "quiet" | "default"; size?: "sm" | "md" }): JSX.Element {
  const [ending, setEnding] = useState(false);
  return <>
    <Button size={size} variant={variant} onClick={() => setEnding(true)}>{label}</Button>
    {ending && <EndDialog view={view} client={client} onClose={() => setEnding(false)} onEnded={() => { setEnding(false); onChanged(); }} onStale={onChanged} />}
  </>;
}

export interface AutopilotControlsProps { view: AutopilotProductionView; client?: AutopilotClient; onChanged: () => void }

/** 继续处理 / 暂停 / 继续 / 结束. None of them starts paid work by itself: 继续处理 only wakes the driver, which starts nothing the planner would not start anyway. */
export function AutopilotControls({ view, client = defaultAutopilotClient, onChanged }: AutopilotControlsProps): JSX.Element | null {
  const [busy, setBusy] = useState<"drive" | "pause" | "resume" | null>(null), [error, setError] = useState<string | null>(null);
  if (autopilotIsFinal(view.state)) return null;
  const run = async (what: "drive" | "pause" | "resume") => {
    setBusy(what); setError(null);
    try {
      if (what === "drive") await client.drive(view.production_id);
      else if (what === "pause") await client.pause(view.production_id, view.revision);
      else await client.resume(view.production_id, view.revision);
      onChanged();
    } catch (failure) { setError(formatApiError(failure)); onChanged(); }
    finally { setBusy(null); }
  };
  const paused = view.state === "paused", draft = view.state === "draft";
  return <div className="ap-controls">
    {!paused && !draft && <Button size="sm" icon="rotateCw" busy={busy === "drive"} onClick={() => void run("drive")} title="叫醒驱动，立刻再看一遍现在该做什么">继续处理</Button>}
    {!paused && !draft && view.state !== "delivered" && <Button size="sm" busy={busy === "pause"} onClick={() => void run("pause")} title="不再开始新的步骤；已经在跑的会做完">暂停</Button>}
    {paused && <Button size="sm" variant="primary" busy={busy === "resume"} onClick={() => void run("resume")}>继续</Button>}
    <EndButton view={view} client={client} onChanged={onChanged} />
    {error && <Alert tone="warn" role="status">{error}</Alert>}
  </div>;
}
