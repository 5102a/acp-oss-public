import React from "react";
import { Alert, Card, StatusChip } from "../../../design-system/index.ts";
import type { MVLipSyncMode, RenderQaReportV1 } from "@acp/contract/video";
import "./mv-wizard.css";

const LIP_SYNC_MODE_LABELS: Record<MVLipSyncMode, string> = {
  none: "免口型纯视觉模式",
  ambient: "氛围叙事免口型模式",
  sing: "演唱对口型模式",
};

export interface AvsCodeMotionSummaryProps {
  lipSyncMode?: MVLipSyncMode | undefined;
  qa?: RenderQaReportV1 | undefined;
  compact?: boolean;
}

/**
 * Displays AVS zero-paid offline rendering badges and QA diagnostics (80ms beat-cut sync,
 * anomalies, lyric safe margin, rework shots) using existing design-system primitives only.
 */
export function AvsCodeMotionSummary({ lipSyncMode = "ambient", qa, compact = false }: AvsCodeMotionSummaryProps): JSX.Element {
  const beatSync = qa?.beat_cut_sync;
  const margin = qa?.lyric_safe_margin;
  const rework = qa?.rework_shots ?? [];
  const anomalies = qa?.anomalies ?? [];
  const hasAlert = Boolean(rework.length || anomalies.some(item => item.severity !== "info") || (beatSync && !beatSync.passed) || (margin && !margin.passed));

  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="零付费离线渲染与节奏质检">
    <header className="ds-inline is-between mvw-card-head">
      <h4 className="mvw-title">{compact ? "离线质检" : "零付费离线渲染（AVS code_motion）"}</h4>
      <span className="ds-inline">
        <StatusChip tone="done">0 金币 · 离线确定性渲染</StatusChip>
        <StatusChip tone="neutral">{LIP_SYNC_MODE_LABELS[lipSyncMode]}</StatusChip>
      </span>
    </header>
    {!compact && <p className="mvw-hint">本次由本地 AVS 确定性视觉模板引擎离线渲染，不提交任何付费云端视频任务，不做口型对齐评分（SyncNet: not_applicable）。</p>}
    {!qa && <p className="mvw-hint">暂无 AVS 质检回执；离线渲染完成后这里会展示 80ms 切点-拍点同步偏差、歌词安全边距与异常告警。</p>}
    {qa && <>
      <dl className="ds-info-list mvw-kv">
        <dt>切点-拍点同步（阈值 {beatSync!.threshold_ms}ms）</dt>
        <dd>
          {beatSync!.passed ? <StatusChip tone="done">通过</StatusChip> : <StatusChip tone="decide">需复核</StatusChip>}
          {" "}最大偏差 {beatSync!.max_offset_ms}ms · 平均偏差 {Number(beatSync!.mean_offset_ms.toFixed(1))}ms（{beatSync!.cuts_within_threshold}/{beatSync!.cuts_checked} 个切点达标）
        </dd>
        <dt>歌词安全边距</dt>
        <dd>
          {margin!.passed ? <StatusChip tone="done">通过</StatusChip> : <StatusChip tone="decide">越界告警</StatusChip>}
          {" "}最小边距 {(margin!.min_margin_ratio * 100).toFixed(1)}%{margin!.overflow_cues > 0 ? ` · 溢出 ${margin!.overflow_cues} 句` : ""}
        </dd>
        {qa.lyrics_overlay_mode && <><dt>字幕叠层模式</dt><dd>{qa.lyrics_overlay_mode === "overlay_layer" ? "RGBA 透明叠层（overlay_layer）" : "ASS 烧录（ass_burnin）"}</dd></>}
      </dl>
      {beatSync!.outliers.length > 0 && <ul className="mvw-notes" aria-label="拍点偏差超限切点">
        {beatSync!.outliers.map(item => <li key={`${item.shot_id}-${item.cut_ms}`}>镜头 {item.shot_id}：切点 {item.cut_ms}ms，最近拍点 {item.nearest_beat_ms}ms，偏差 {item.offset_ms}ms</li>)}
      </ul>}
      {rework.length > 0 && <Alert tone="warn" title={`待返修镜头（${rework.length}）`}>
        <p className="mvw-text">以下镜头被 AVS 标记为 needs_review，请在下表调整模板 ID、参数 JSON 或种子后重排：{rework.join("、")}</p>
      </Alert>}
      {anomalies.length > 0 && <ul className="mvw-notes" aria-label="质检异常列表">
        {anomalies.map((item, idx) => <li key={`${item.code}-${item.shot_id ?? idx}`}>[{item.severity}] {item.code}{item.shot_id ? ` (${item.shot_id})` : ""}：{item.message}</li>)}
      </ul>}
      {!hasAlert && <p className="mvw-hint">全部切点、安全边距与画面质检指标均在阈值内，无返修告警。</p>}
    </>}
  </Card>;
}
