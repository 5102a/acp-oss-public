import React, { useMemo, useState } from "react";
import type { MvAspectView, MvPipelineView } from "@acp/contract/video";
import { Alert, Button, EmptyState, Loading } from "../../design-system/index.ts";
import { defaultMvClient, type MvClient } from "../mv/mv-client.ts";
import { MV_POLL_MS, NO_MV_TEXT, failureText, presentAspects, type MVAspectRatio } from "../mv/mv-model.ts";
import { MV_STEP_BODIES, MvStoryboardStep } from "./mv/MvStepBodies.tsx";
import { useMvStoryboardController } from "./mv/use-mv-storyboard-controller.ts";
import { MV_BODY_DECISION_STEPS, mvAspectIsOver, mvWizardRun } from "./mv-run-model.ts";
import { MusicPipelineClient } from "../music/music-pipeline-client.ts";
import { usePolledRead } from "./use-polled-read.ts";
import { viewedIndexOf } from "./sop-wizard-model.ts";
import { WizardRunHeader } from "./WizardRunHeader.tsx";
import { WizardStepFrame } from "./WizardStepFrame.tsx";

const LEADS: Record<string, string> = {
  song: "MV 只基于你已经定稿的歌来做：歌、版本、类型和画幅在这里读到，建立之后不在页面上改。",
  window: "Agent 从歌里选约 30 秒的窗口（或整曲）；选定后，分镜只排这一段。",
  cast: "检查本次人物外观、服装、场景和画风；即使歌手库已确认形象，或这次只出场景，也要由你确认本次方案后才能进入分镜。",
  storyboard: "按音乐时间轴排开每一镜，每一镜自己决定是否对口型；开了对口型的镜必须落在有人声的时段、画面里有人。改了对口型或写了说明，由 Agent 重排后你再确认。",
  shots: "Agent 为全部镜头各出一版，画质与成片相同；每镜最多 3 个成功版本，失败不计次数，结果未知的只对账、不重新提交。",
  samples: "把全部镜头拼成样片给你看。你认可的镜头直接定为成片镜头，不再付费；不满意就点名镜头不认可。",
  review: "从头看一遍成片。满意就「确认 MV」；不满意点名镜头不认可，Agent 返修后再给你看。",
  delivery: "成片确认后存平台草稿；正式发布由你在平台上点。",
};

const CODE_MOTION_LEADS: Record<string, string> = {
  song: "零付费离线视觉 MV 支持导入外部成品歌（单轨母带 + 可选歌词），免人声分轨、免口型对齐（0 金币）。",
  storyboard: "按音乐分析时间轴与乐段自动分配 14 项确定性视觉模板；可在镜头清单中调整模板 ID、参数 JSON 与种子，零付费离线渲染。",
  shots: "本地 AVS 渲染器离线合成全部镜头（0 金币，不调用任何付费云端 API）；失败可安全重跑。",
  samples: "观看离线合成样片及 80ms 切点-拍点偏差、安全边距与待返修告警；满意即可定稿，不满意可按镜头调整模板参数。",
  review: "从头审看成片与 AVS 质检结果；满意后确认 MV，不满意可标记镜头返修。",
};

export interface MvRunPageProps {
  songId: string;
  aspect: MVAspectRatio;
  requestedStep?: string | null;
  onStepChange?: (stepId: string | null) => void;
  client?: MvClient;
  /** Reads the song's title once (a test seam). */
  titleClient?: { getSong(songId: string): Promise<{ title: string }> };
}
const defaultTitleClient = new MusicPipelineClient();

interface LoadedProps extends Omit<MvRunPageProps, "client" | "titleClient" | "aspect"> {
  active: MvAspectView;
  title: string | null;
  reload: () => Promise<void>;
  refreshing: boolean;
  error: string | null;
  client: MvClient;
}

function scrollToDecision(): void {
  const node = document.getElementById("sw-decision");
  node?.scrollIntoView({ behavior: "smooth", block: "start" });
  node?.focus({ preventScroll: true });
}

/** One MV aspect once it is read: the storyboard controller is made here ONCE and shared by the step body and the footer, so both show the same blockers. */
function MvRunLoaded({ songId, active, title, reload, refreshing, error, requestedStep = null, onStepChange, client }: LoadedProps): JSX.Element {
  const storyboard = active.storyboard;
  const changed = () => { void reload(); };
  const controller = useMvStoryboardController({ aspect: active, storyboard, songId, onChanged: changed, client });
  const run = useMemo(() => mvWizardRun({ aspect: active, storyboard, model: controller.model, title, songId }), [active, storyboard, controller.model, title, songId]);
  const [chosen, setChosen] = useState<{ key: string; stepId: string } | null>(null);
  const key = `${songId}:${active.aspect}`;
  const pick = chosen && chosen.key === key ? chosen.stepId : requestedStep;
  const viewedIndex = Math.min(viewedIndexOf(run, pick), run.liveIndex);
  const live = viewedIndex === run.liveIndex;
  const step = run.steps[viewedIndex]!;
  const open = (index: number) => {
    const target = run.steps[index];
    if (!target) return;
    const stepId = index === run.liveIndex ? null : target.id;
    setChosen({ key, stepId: stepId ?? "" });
    onStepChange?.(stepId);
  };
  const returnLive = () => { setChosen({ key, stepId: "" }); onStepChange?.(null); };
  const isStoryboard = step.id === "storyboard", userTurn = live && step.state === "waiting_user";
  const props = { aspect: active, storyboard, songId, onChanged: step.id === "cast" ? () => { returnLive(); changed(); } : changed, client, readOnly: !live, versionId: active.version_id };
  const Body = MV_STEP_BODIES[step.id as keyof typeof MV_STEP_BODIES];
  const ackBlocker = isStoryboard && userTurn && controller.needsAck && !controller.ack ? [{ message: `勾选「${controller.ackText ?? "花费以实际为准"}」` }] : [];
  const isCodeMotion = active.render_mode === "code_motion" || storyboard?.render_mode === "code_motion";
  const lead = (isCodeMotion ? CODE_MOTION_LEADS[step.id] : undefined) ?? LEADS[step.id] ?? "";
  return <div className="sw-page" data-kind="mv">
    <WizardRunHeader run={run} viewedIndex={viewedIndex} onOpenStep={open} onReturnLive={returnLive} onRefresh={() => void reload()} refreshing={refreshing} />
    {error && <Alert tone="warn" role="status">刷新没有成功，下面显示的是上一次读到的内容：{error}</Alert>}
    <WizardStepFrame run={run} viewedIndex={viewedIndex} lead={lead} onOpenStep={open} onReturnLive={returnLive}
      pageDecision={isStoryboard} bodyDecision={!isStoryboard && MV_BODY_DECISION_STEPS.includes(step.id)}
      onDecision={isStoryboard ? () => void controller.confirm() : scrollToDecision} decisionBusy={isStoryboard && controller.busy}
      extraBlockers={ackBlocker}>
      <div id="sw-decision" className="sw-decision" tabIndex={-1} aria-label="本步内容">
        {isStoryboard ? <MvStoryboardStep {...props} controller={controller} /> : <Body {...props} />}
      </div>
    </WizardStepFrame>
  </div>;
}

/** The MV wizard of one song and aspect: the existing MV pipeline view (polled like the song drawer's MV tab), the storyboard edits and the eight steps. */
export function MvRunPage({ songId, aspect, requestedStep, onStepChange, client = defaultMvClient, titleClient = defaultTitleClient }: MvRunPageProps): JSX.Element {
  // A run the user ended, or one with every stage done, no longer changes: it is read once and not polled any more.
  const read = usePolledRead<MvPipelineView>(`mv:${songId}`, signal => client.pipeline(songId, signal), MV_POLL_MS,
    data => { const found = presentAspects(data).find(item => item.aspect === aspect); return Boolean(found) && mvAspectIsOver(found!); });
  // The song's title is read once (not polled, not the whole production index); the song id stands in until it arrives or when it cannot be read.
  const named = usePolledRead(`mv-title:${songId}`, () => titleClient.getSong(songId), null);
  const view = read.data;
  const active = presentAspects(view).find(item => item.aspect === aspect) ?? null;
  const title = named.data?.title?.trim() || null;
  if (!view) {
    if (read.loading) return <Loading block label="正在读取这次 MV 制作…" />;
    return <EmptyState title="读不到这次 MV 制作" hint={failureText("读取 MV 进度失败", read.error)} action={<Button onClick={() => void read.reload()}>重试</Button>} />;
  }
  if (!active) return <EmptyState title="这个画幅还没有开始做 MV" hint={`${NO_MV_TEXT}；开始后会出现在「漫剧与 MV」的列表里。`} />;
  return <MvRunLoaded songId={songId} active={active} title={title} reload={async () => { await read.reload(); }} refreshing={read.loading} requestedStep={requestedStep} onStepChange={onStepChange}
    error={read.error ? failureText("读取 MV 进度失败", read.error) : null} client={client} />;
}
