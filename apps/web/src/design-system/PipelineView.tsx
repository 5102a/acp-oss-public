import React, { useEffect, useId, useRef, useState } from "react";
import { PIPELINE_JOB_STATE_LABELS, type PipelineJob, type PipelineJobCounts, type PipelineJobEvidence, type PipelineJobState } from "@acp/contract/pipeline";
import { cx } from "./cx.ts";
import { HumanOnly } from "./Layout.tsx";
import { CopyText } from "./CopyText.tsx";
import { Tabs } from "./Tabs.tsx";
import { StateGlyph } from "./glyphs.tsx";

/** Stage states of every CI-style flow (the music pipeline's words); `stalled` adds 「可能停滞」 on top. */
export type PipelineStageState = "done" | "running" | "waiting_user" | "blocked" | "pending" | "skipped";
export interface PipelineViewStage {
  id: string;
  label: string;
  state: PipelineStageState;
  stalled?: boolean;
  /** The stage's one-line summary, shown above its jobs. */
  detail?: string;
  owner?: "user" | "agent" | "system";
  last_progress_at?: string | null;
  jobs: readonly PipelineJob[];
  counts: PipelineJobCounts;
}

const STAGE_WORDS: Record<PipelineStageState, string> = { done: "完成", running: "进行中", waiting_user: "等你", blocked: "受阻", pending: "未开始", skipped: "跳过" };
const STAGE_TONE: Record<PipelineStageState, string> = { done: "done", running: "run", waiting_user: "decide", blocked: "fail", pending: "queued", skipped: "skipped" };
const JOB_TONE: Record<PipelineJobState, string> = {
  passed: "done", failed: "fail", blocked: "fail", running: "run", waiting_user: "decide", queued: "queued", skipped: "skipped", canceled: "skipped",
};
const svgProps = { viewBox: "0 0 12 12", "aria-hidden": true, focusable: false } as const;

/** The job's shape (spec 4.8 plus two): tick, cross, turning record, solid dot, hollow circle = queued, slash = skipped / canceled. */
export function JobGlyph({ tone, className }: { tone: string; className?: string }): JSX.Element {
  const cls = cx("ds-glyph", `is-${tone}`, className);
  switch (tone) {
    case "done": return <svg className={cls} {...svgProps}><path d="M2 6.5l2.6 2.6L10 3.4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>;
    case "fail": return <svg className={cls} {...svgProps}><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" /></svg>;
    case "run": return <StateGlyph tone="run" className={className} />;
    case "decide": return <svg className={cls} {...svgProps}><circle cx="6" cy="6" r="3.6" fill="currentColor" /></svg>;
    case "skipped": return <svg className={cls} {...svgProps}><circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.1" /><path d="M3 9l6-6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>;
    default: return <svg className={cls} {...svgProps}><circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>;
  }
}

/** "1:05" / "12 秒" / null when the job has not both started and finished. */
export function jobDuration(job: Pick<PipelineJob, "started_at" | "finished_at">): string | null {
  if (!job.started_at || !job.finished_at) return null;
  const seconds = Math.max(0, Math.round((Date.parse(job.finished_at) - Date.parse(job.started_at)) / 1000));
  if (!Number.isFinite(seconds)) return null;
  if (seconds < 60) return `${seconds} 秒`;
  const hours = Math.floor(seconds / 3600), minutes = Math.floor((seconds % 3600) / 60), rest = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** 「n 项通过 · m 项失败 · k 项等你」 over the whole pipeline (zero parts left out, except passes). */
export function pipelineTally(stages: readonly Pick<PipelineViewStage, "counts">[]): string {
  const sum = (key: keyof PipelineJobCounts) => stages.reduce((total, stage) => total + stage.counts[key], 0);
  const parts = [`${sum("passed")} 项通过`];
  if (sum("failed")) parts.push(`${sum("failed")} 项失败`);
  if (sum("waiting_user")) parts.push(`${sum("waiting_user")} 项等你`);
  if (sum("running")) parts.push(`${sum("running")} 项进行中或排队`);
  if (sum("skipped")) parts.push(`${sum("skipped")} 项跳过`);
  return parts.join(" · ");
}

/** Later completed stages prove progress; historical blockers stay inspectable without stealing the initial selection. */
export function defaultPipelineStage(stages: readonly Pick<PipelineViewStage, "id" | "state">[]): string | null {
  const lastDone = stages.reduce((last, stage, index) => stage.state === "done" ? index : last, -1);
  for (const state of ["blocked", "waiting_user", "running"] as const) {
    const hit = stages.slice(lastDone + 1).find(stage => stage.state === state);
    if (hit) return hit.id;
  }
  return stages[lastDone]?.id ?? stages[0]?.id ?? null;
}

export interface PipelineViewProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "onSelect"> {
  stages: readonly PipelineViewStage[];
  /** The whole pipeline's next step (who does what), shown under the tally. */
  nextStep?: React.ReactNode;
  /** Controlled selection; omit to let the view pick defaultPipelineStage and track clicks itself. */
  selectedStageId?: string | null;
  onSelectStage?: (stageId: string) => void;
  /**
   * Renders the control for a job's action. user_button jobs get the page's real button here (the view never calls an approval itself);
   * return null to fall back to the default (a copyable command, or the label as text).
   */
  renderAction?: (job: PipelineJob, stage: PipelineViewStage) => React.ReactNode;
  /** Link target for an evidence item; without it evidence shows as plain labels. */
  evidenceHref?: (evidence: PipelineJobEvidence) => string;
  renderEvidence?: (evidence: PipelineJobEvidence) => React.ReactNode;
}

function DefaultAction({ job }: { job: PipelineJob }): JSX.Element | null {
  const action = job.action;
  if (!action) return null;
  if (action.command) return <CopyText className="ds-pipe-cmd" text={action.command} title={action.label}>{action.label}</CopyText>;
  return <span className="ds-pipe-action-label">{action.label}{action.where ? `（${action.where}）` : ""}</span>;
}

function JobRow({ job, stage, renderAction, evidenceHref, renderEvidence, renderMeta }: { job: PipelineJob; stage?: PipelineViewStage; renderMeta?: (job: PipelineJob) => React.ReactNode } & Pick<PipelineViewProps, "renderAction" | "evidenceHref" | "renderEvidence">): JSX.Element {
  const tone = JOB_TONE[job.state];
  const duration = jobDuration(job);
  const failed = job.state === "failed" || job.state === "blocked";
  const custom = renderAction?.(job, stage as PipelineViewStage);
  const longDetail = job.detail.length > 120;
  const hasMore = failed || longDetail || Boolean(job.log) || job.evidence.length > 0 || Boolean(renderMeta) || Boolean(job.attempt);
  const action = custom ?? (job.action ? <DefaultAction job={job} /> : null);
  return (
    <li className={cx("ds-pipe-job", `is-${tone}`)} data-job={job.id}>
      <div className="ds-pipe-job-main">
        <div className="ds-pipe-job-head">
          <span className="ds-pipe-job-state"><JobGlyph tone={tone} />{PIPELINE_JOB_STATE_LABELS[job.state]}</span>
          <span className="ds-pipe-job-label">{job.label}</span>
          {duration && <span className="ds-pipe-job-time">{duration}</span>}
        </div>
        {!longDetail && job.detail && <p className="ds-pipe-job-detail">{job.detail}</p>}
        {hasMore && <details className="ds-pipe-job-more"><summary>{longDetail ? "点击查看详情" : "查看处理记录"}</summary>
          {longDetail && <p className="ds-pipe-reason">{job.detail}</p>}
          <div className="ds-pipe-job-meta"><span>负责人：{{ user: "你", agent: "Agent", system: "系统" }[job.owner]}</span>
            {renderMeta?.(job)}
            {job.attempt && <span>尝试 {job.attempt.n}{job.attempt.max ? ` / ${job.attempt.max}` : ""}</span>}
            {failed && job.retryable && <span>可重试</span>}{failed && job.recoverable && <span>可恢复</span>}
          </div>
          {job.log && <pre className="ds-pipe-log">{job.log}</pre>}
          {job.evidence.length > 0 && <ul className="ds-pipe-evidence">{job.evidence.map(item => <li key={item.material_id}>
            {renderEvidence ? renderEvidence(item) : evidenceHref ? <a href={evidenceHref(item)}>{item.label}</a> : item.label}
          </li>)}</ul>}
        </details>}
      </div>
      {action && (job.action?.kind === "agent_command" ? <details className="ds-pipe-command"><summary>执行方式</summary>{action}</details> : <div className="ds-pipe-job-action">
        {action}{job.action?.kind === "user_button" && <HumanOnly />}
      </div>)}
    </li>
  );
}

/**
 * CI-style view of a gated flow (docs/design-system/pipeline-ci.md): a stage strip (icon, name, passed/total, joined by a groove; the strip
 * scrolls horizontally on phones) and the selected stage's jobs, passes included. Logs and settled jobs stay collapsed; waiting jobs carry the
 * page's own button marked 「只供你本人」; agent commands are copyable.
 */
export function PipelineView({ stages, nextStep, selectedStageId, onSelectStage, renderAction, evidenceHref, renderEvidence, children, className, ...rest }: PipelineViewProps): JSX.Element {
  const id = useId();
  const view = useRef<HTMLElement>(null);
  const [ownSelection, setOwnSelection] = useState<string | null>(null);
  const currentId = defaultPipelineStage(stages);
  const requested = selectedStageId !== undefined ? selectedStageId : ownSelection;
  const selectedId = stages.some(stage => stage.id === requested) ? requested : currentId;
  const selected = stages.find(stage => stage.id === selectedId) ?? null;
  const settledJobs = selected?.jobs.filter(job => ["passed", "skipped", "canceled"].includes(job.state)) ?? [];
  const openJobs = selected?.jobs.filter(job => !["passed", "skipped", "canceled"].includes(job.state)) ?? [];
  useEffect(() => setOwnSelection(null), [currentId]);
  useEffect(() => {
    const strip = view.current?.querySelector<HTMLElement>('[role="tablist"]');
    if (!strip) return;
    const scroll = () => strip.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "center" });
    scroll();
    const resize = new ResizeObserver(scroll);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [selectedId]);
  const select = (id: string) => { setOwnSelection(id); onSelectStage?.(id); };
  return (
    <section {...rest} ref={view} className={cx("ds-pipe", className)}>
      <header className="ds-pipe-summary">
        <details><summary>流程记录</summary><span className="ds-pipe-tally">{pipelineTally(stages)}</span></details>
        {nextStep && <span className="ds-pipe-next">{nextStep}</span>}
      </header>
      <Tabs className="ds-pipe-stages" aria-label="流水线阶段" value={selectedId ?? ""} onChange={select}
        items={stages.map(stage => {
          const tone = stage.stalled ? "stall" : STAGE_TONE[stage.state];
          return { value: stage.id, id: `${id}-tab-${stage.id}`, controls: `${id}-panel`, label: (
            <span className="ds-pipe-stage" data-tone={tone}>
                <JobGlyph tone={tone === "stall" ? "run" : tone} />
                <span className="ds-pipe-stage-label">{stage.label}</span>
                <span className="ds-pipe-stage-count">{stage.stalled ? "可能停滞" : STAGE_WORDS[stage.state]} · {stage.counts.passed}/{stage.counts.total}</span>
            </span>
          ) };
        })} />
      {selected && <div id={`${id}-panel`} className="ds-pipe-panel" role="tabpanel" aria-labelledby={`${id}-tab-${selected.id}`} tabIndex={0}>
        <div className="ds-pipe-panel-head">
          <strong>{selected.label}</strong>
          <span>{selected.stalled ? "可能停滞" : STAGE_WORDS[selected.state]}</span>
          {selected.owner && <span>负责人：{{ user: "你", agent: "Agent", system: "系统" }[selected.owner]}</span>}
          {selected.last_progress_at && <time dateTime={selected.last_progress_at}>最近进展 {new Date(selected.last_progress_at).toLocaleString("zh-CN")}</time>}
          {selected.detail && <details className="ds-pipe-panel-detail"><summary>阶段说明</summary><p>{selected.detail}</p></details>}
        </div>
        {openJobs.length > 0 && <ol className="ds-pipe-jobs">{openJobs.map(job => <JobRow key={job.id} job={job} stage={selected} renderAction={renderAction} evidenceHref={evidenceHref} renderEvidence={renderEvidence} />)}</ol>}
        {settledJobs.length > 0 && <details><summary>已处理任务（{settledJobs.length}）</summary>
          <ol className="ds-pipe-jobs">{settledJobs.map(job => <JobRow key={job.id} job={job} stage={selected} renderAction={renderAction} evidenceHref={evidenceHref} renderEvidence={renderEvidence} />)}</ol>
        </details>}
        {!selected.jobs.length && <p className="ds-pipe-empty">这个阶段尚未保存分项任务记录。</p>}
        {children}
      </div>}
    </section>
  );
}

export interface PipelineJobsProps extends Omit<React.HTMLAttributes<HTMLElement>, "style" | "children"> {
  jobs: readonly PipelineJob[];
  /** The control for a job's action (the page's own button for a user_button job); return null for the default. */
  renderAction?: (job: PipelineJob) => React.ReactNode;
  evidenceHref?: PipelineViewProps["evidenceHref"];
  renderEvidence?: PipelineViewProps["renderEvidence"];
  /** Extra marks in the job's head line, after the owner: where it ran (国际站 / 国内站 / 本机). */
  renderMeta?: (job: PipelineJob) => React.ReactNode;
}

/**
 * Only the job rows of one step (no stage strip): open jobs first, settled ones collapsed under 「已处理任务（n）」. The step pages of a wizard use it for
 * their 「本步任务」 list, so a step reads the same as the music and MV pipelines.
 */
export function PipelineJobs({ jobs, renderAction, evidenceHref, renderEvidence, renderMeta, className, ...rest }: PipelineJobsProps): JSX.Element {
  const settled = jobs.filter(job => ["passed", "skipped", "canceled"].includes(job.state));
  const open = jobs.filter(job => !["passed", "skipped", "canceled"].includes(job.state));
  const rows = (list: readonly PipelineJob[]) => <ol className="ds-pipe-jobs">{list.map(job => <JobRow key={job.id} job={job}
    renderAction={renderAction ? (item => renderAction(item)) : undefined} evidenceHref={evidenceHref} renderEvidence={renderEvidence} renderMeta={renderMeta} />)}</ol>;
  return <section {...rest} className={cx("ds-pipe-list", className)}>
    {open.length > 0 && rows(open)}
    {settled.length > 0 && <details open={open.length === 0}><summary>已处理任务（{settled.length}）</summary>{rows(settled)}</details>}
    {jobs.length === 0 && <p className="ds-pipe-empty">这一步还没有分项任务记录。</p>}
  </section>;
}
