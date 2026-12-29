import React from "react";
import { Alert, Card, StatusChip } from "../../../design-system/index.ts";
import { OFFLINE_MODES } from "./mv-wizard-model.ts";
import type { AvsRenderMode, MVLipSyncMode, RenderQaReportV1 } from "@acp/contract/video";
import "./mv-wizard.css";

const LIP_SYNC_MODE_LABELS: Record<MVLipSyncMode, string> = {
  none: "免口型纯视觉模式",
  ambient: "氛围叙事免口型模式",
  sing: "演唱对口型模式",
};

const OVERLAY_MODE_LABELS = {
  overlay_layer: "RGBA 透明叠层（overlay_layer）",
  ass_burnin: "ASS 烧录（ass_burnin）",
  none: "无歌词叠层（none）",
} as const;

export interface AvsCodeMotionSummaryProps {
  lipSyncMode?: MVLipSyncMode | undefined;
  qa?: RenderQaReportV1 | undefined;
  mode?: AvsRenderMode | undefined;
  compact?: boolean;
}

/**
 * Displays AVS zero-paid offline rendering badges and QA diagnostics aligned with
 * frozen render_artifact_receipt.v1 (80ms beat-cut sync, 4 anomaly categories,
 * lyric safe margin, structured rework_shots[], verify_ok, and unchecked items).
 */
export function AvsCodeMotionSummary({ mode = "code_motion", lipSyncMode = "ambient", qa, compact = false }: AvsCodeMotionSummaryProps): JSX.Element {
  const beatSync = qa?.beat_cut_sync;
  const margin = qa?.lyric_safe_margin;
  const rework = qa?.rework_shots ?? [];
  const anomalies = qa?.anomalies;
  const detectedAnomalies: string[] = [];
  if (anomalies) {
    if (anomalies.black_frames.detected || anomalies.black_frames.count > 0) {
      detectedAnomalies.push(`黑帧 ${anomalies.black_frames.count}（最长连续 ${anomalies.black_frames.max_consecutive} 帧）`);
    }
    if (anomalies.freeze_frames.detected || anomalies.freeze_frames.count > 0) {
      detectedAnomalies.push(`定格 ${anomalies.freeze_frames.count}（最长 ${anomalies.freeze_frames.max_duration_ms}ms${anomalies.freeze_frames.shot_ids.length ? `，镜头 ${anomalies.freeze_frames.shot_ids.join("、")}` : ""}）`);
    }
    if (anomalies.silence_gaps.detected || anomalies.silence_gaps.count > 0) {
      detectedAnomalies.push(`静音断层 ${anomalies.silence_gaps.count}（最长 ${anomalies.silence_gaps.max_duration_ms}ms）`);
    }
    if (anomalies.flash_frames.detected || anomalies.flash_frames.count > 0) {
      detectedAnomalies.push(`闪帧 ${anomalies.flash_frames.count}`);
    }
  }
  const hasAlert = Boolean(
    rework.length > 0
    || detectedAnomalies.length > 0
    || (qa && !qa.verify_ok)
    || (beatSync && !beatSync.pass)
    || (margin && margin.pass === false),
  );

  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="零付费离线渲染与节奏质检">
    <header className="ds-inline is-between mvw-card-head">
      <h4 className="mvw-title">{compact ? "离线质检" : OFFLINE_MODES[mode] + " · 离线质检"}</h4>
      <span className="ds-inline">
        <StatusChip tone="done">本地合成 · 0 金币</StatusChip>
        {mode !== "code_motion" && <StatusChip tone="neutral">Seedance 2.6 Flash · 离线 Mock 压测</StatusChip>}
        <StatusChip tone="neutral">{LIP_SYNC_MODE_LABELS[lipSyncMode]}</StatusChip>
      </span>
    </header>
    {!compact && <p className="mvw-hint">付费门禁（PaidSubmissionGate）已阻止远端提交。仅使用本地模板和已核验片段，跳过口型评分。</p>}
    {!qa && <p className="mvw-hint">暂无 AVS 质检回执；离线渲染完成后这里会展示 80ms 切点-拍点同步偏差、歌词安全边距与四类画面/音频异常告警。</p>}
    {qa && <>
      <dl className="ds-info-list mvw-kv">
        <dt>综合核验（verify_ok）</dt>
        <dd>{qa.verify_ok ? <StatusChip tone="done">通过</StatusChip> : <StatusChip tone="decide">未通过</StatusChip>}</dd>
        <dt>切点-拍点同步（阈值 {beatSync!.threshold_ms}ms）</dt>
        <dd>
          {beatSync!.pass ? <StatusChip tone="done">通过</StatusChip> : <StatusChip tone="decide">需复核</StatusChip>}
          {" "}最大偏差 {beatSync!.max_offset_ms ?? "—"}ms · 平均偏差 {beatSync!.mean_offset_ms ?? "—"}ms
          {beatSync!.p95_offset_ms !== undefined && beatSync!.p95_offset_ms !== null ? ` · P95 ${beatSync!.p95_offset_ms}ms` : ""}
          {`（评估 ${beatSync!.cuts_evaluated} 个切点，超限 ${beatSync!.outliers.length} 个）`}
        </dd>
        <dt>歌词安全边距</dt>
        <dd>
          {margin!.pass === true ? <StatusChip tone="done">通过</StatusChip> : margin!.pass === false ? <StatusChip tone="decide">越界告警</StatusChip> : <StatusChip tone="neutral">未检查</StatusChip>}
          {" "}水平最小边距 {margin!.min_horizontal_margin_ratio !== null ? `${(margin!.min_horizontal_margin_ratio * 100).toFixed(1)}%` : "—"}
          {" "}· 垂直最小边距 {margin!.min_vertical_margin_ratio !== null ? `${(margin!.min_vertical_margin_ratio * 100).toFixed(1)}%` : "—"}
          {margin!.overflow_line_ids.length > 0 ? ` · 溢出歌词行 ${margin!.overflow_line_ids.join("、")}` : ""}
        </dd>
        <dt>字幕叠层模式</dt>
        <dd>{OVERLAY_MODE_LABELS[margin!.mode]}</dd>
        {qa.unchecked.length > 0 && <><dt>未覆盖项</dt><dd>{qa.unchecked.join("、")}</dd></>}
      </dl>
      {beatSync!.outliers.length > 0 && <ul className="mvw-notes" aria-label="拍点偏差超限切点">
        {beatSync!.outliers.map(item => <li key={`${item.shot_id}-${item.cut_frame}`}>镜头 {item.shot_id}：切点第 {item.cut_frame} 帧，最近拍点第 {item.nearest_beat_frame} 帧，偏差 {item.offset_ms}ms</li>)}
      </ul>}
      {rework.length > 0 && <Alert tone="warn" title={`待返修镜头（${rework.length}）`}>
        <ul className="mvw-notes" aria-label="待返修镜头详情">
          {rework.map(item => <li key={`${item.shot_id}-${item.frame_range[0]}-${item.frame_range[1]}`}>
            [{item.severity}] 镜头 {item.shot_id}（帧 {item.frame_range[0]}–{item.frame_range[1]}，原因：{item.reasons.join("、")}）：{item.detail}
          </li>)}
        </ul>
      </Alert>}
      {detectedAnomalies.length > 0 && <ul className="mvw-notes" aria-label="质检异常列表">
        {detectedAnomalies.map(text => <li key={text}>{text}</li>)}
      </ul>}
      {!hasAlert && <p className="mvw-hint">全部切点、安全边距与四类画面/音频质检指标均在阈值内，无返修告警。</p>}
    </>}
  </Card>;
}
