import React from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { Card, CardFooter, StatusChip } from "../../design-system/index.ts";
import { pipelineStageUserSteps } from "@acp/contract/pipeline";
import type { PaidConfirmation, PipelineSong, PipelineStage } from "./music-pipeline-client.ts";
import { formatCoins, formatPipelineTime, paidConfirmationRows, paidConfirmationTotal, stageOf } from "./stage-model.ts";

export interface PaidConfirmationCardProps {
  confirmation: PaidConfirmation;
}

/** Read-only legacy queue audit; only executing/resuming the CLI advances a render. */
export function PaidConfirmationCard({ confirmation }: PaidConfirmationCardProps): JSX.Element {
  const rows = paidConfirmationRows(confirmation);
  const total = paidConfirmationTotal(confirmation);
  return (
    <Card as="article" variant="sleeve" className="mp-card mp-paid-card" aria-label={`自动渲染队列 ${confirmation.batch_id}`}>
      <header className="ds-inline is-between mp-card-head">
        <StatusChip tone="run"><UiIcon name="cloud" size={14} />默认自动渲染</StatusChip>
        <span className="ds-hint" title={confirmation.batch_id}>批次 {confirmation.batch_id || "—"}</span>
      </header>
      <ul className="mp-paid-items">
        {rows.map((row) => (
          <li key={row.key}>
            <span className="mp-paid-title" title={row.title}>{row.title}</span>
            <span className="ds-hint">{row.mode || "—"}{row.attempt > 1 ? ` · 第 ${row.attempt} 次` : ""}</span>
            <span className="ds-num">{formatCoins(row.coins)} 金币</span>
          </li>
        ))}
        {rows.length === 0 && <li className="ds-hint">这批没有列出歌曲</li>}
      </ul>
      <div className="mp-paid-total">
        <span className="ds-hint">预计合计</span>
        <strong className="ds-num">{formatCoins(total)} 金币</strong>
        {confirmation.estimate.basis && <span className="ds-hint">（{confirmation.estimate.basis}）</span>}
      </div>
      <CardFooter className="mp-card-foot">
        <span className="ds-hint">{formatPipelineTime(confirmation.created_at)} 提交</span>
        <span className="ds-hint">无需付费确认；执行或续跑流水线后按常设授权提交。此页面不会启动后台渲染。</span>
      </CardFooter>
    </Card>
  );
}

/** What a card asks: the stage's own detail while it waits for the user, else the user's steps inside a stage the agent's part blocks. */
const asked = (stage: PipelineStage | undefined): string | undefined => (stage && pipelineStageUserSteps(stage)) || undefined;

/** One "waiting for you" card: a clickable sleeve with the state, the song, what is asked and where to go. */
function WaitCard({ song, onOpen, label, stageText, fallback, go, icon, time }: {
  song: PipelineSong; onOpen: (songId: string) => void; label: string; stageText: string | undefined; fallback: string; go: string;
  icon: "audio" | "circleAlert" | "check" | "film"; time: string | null | undefined;
}): JSX.Element {
  return (
    <Card as="button" variant="sleeve" tone="decide" className="mp-card mp-wait-card" onClick={() => onOpen(song.song_id)}>
      <span className="ds-inline is-between mp-card-head">
        <StatusChip tone="decide"><UiIcon name={icon} size={14} />{label}</StatusChip>
        <span className="ds-hint ds-num">{formatPipelineTime(time ?? song.updated_at)}</span>
      </span>
      <strong className="mp-card-title ds-kai" title={song.title}>{song.title}</strong>
      <span className="ds-hint mp-card-detail">{stageText ?? fallback}</span>
      <span className="mp-card-go">{go} <UiIcon name="arrowRight" size={14} /></span>
    </Card>
  );
}

/** 待试听: one card per song waiting for the user's listening decision (stage 用户试听定稿). */
export function ListeningWaitCard({ song, onOpen }: { song: PipelineSong; onOpen: (songId: string) => void }): JSX.Element {
  const stage = stageOf(song, "user_final");
  return <WaitCard song={song} onOpen={onOpen} label="待你试听" icon="audio" time={stage?.updated_at} stageText={asked(stage)} fallback="模型听审已完成，等你试听后决定" go="去试听" />;
}

/** 发行前等你: the release precheck waits on page steps only the user can do (YuE2 license, whole-song listening); the detail lists them. */
export function ReleaseStepsWaitCard({ song, onOpen }: { song: PipelineSong; onOpen: (songId: string) => void }): JSX.Element {
  const stage = stageOf(song, "release_package");
  return <WaitCard song={song} onOpen={onOpen} label="发行前等你" icon="circleAlert" time={stage?.updated_at} stageText={asked(stage)} fallback="发行预检还差你在页面完成的步骤" go="去处理" />;
}

/** 待授权发行: one card per song whose release precheck passed and whose package waits for the user's 「授权发行」. */
export function AuthorizationWaitCard({ song, onOpen }: { song: PipelineSong; onOpen: (songId: string) => void }): JSX.Element {
  const stage = stageOf(song, "release_authorized");
  return <WaitCard song={song} onOpen={onOpen} label="待你授权发行" icon="check" time={stage?.updated_at} stageText={asked(stage)} fallback="发行预检已通过，等你确认发行包后授权发行" go="去授权" />;
}

/** 待确认 MV: one card per song whose proposed MV waits for the user's 「确认 MV」 (stage MV 确认). */
export function MVWaitCard({ song, onOpen }: { song: PipelineSong; onOpen: (songId: string) => void }): JSX.Element {
  const stage = stageOf(song, "mv_confirm");
  return <WaitCard song={song} onOpen={onOpen} label="待你确认 MV" icon="film" time={stage?.updated_at} stageText={asked(stage)} fallback="MV 已就绪，等你观看后确认或不认可" go="去看 MV" />;
}
