import { ActionBar, Stack, Alert, Button, Card, Checkbox, CopyText, Dialog, DrawerSection, Field, HumanOnly, Input, MediaFrame, Paper, PaperRows, Select, StatusChip, Textarea } from "../../design-system/index.ts";
import React, { useState } from "react";

import { materialDownloadUrl } from "../../runtime-api.ts";
import { AgentHandoffNotice, CopyLineButton } from "./ProductionBlock.tsx";
import { musicPipelineErrorMessage, type ConfirmPlatformBody, type PipelineProduction, type PipelineSongDetail, type PipelineYue2License, type PipelineYue2LicenseCurrent } from "./music-pipeline-client.ts";
import { formatClock } from "./listening-coverage.ts";
import { formatPipelineTime } from "./stage-model.ts";
import {
  cardPlatformNames, cardPreflightLines, cardPreflightSummary, cardProfileLines, cardPronunciationText, cardTermLines, confidenceText, continueNotice, LOW_CONFIDENCE_TITLE,
  lowConfidenceLines, nextStepView, nodeRecovery, platformChipTone, platformRows, STALL_LABEL, yue2LicenseView,
} from "./release-view.ts";

export function NodeRecoveryBlock({ detail, stageId, onRefresh }: { detail: PipelineSongDetail; stageId: string | null; onRefresh?: () => Promise<void> }): JSX.Element | null {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recovery = nodeRecovery(detail, stageId);
  if (!recovery) return null;
  const refresh = async () => {
    setBusy(true); setError(null);
    try { await onRefresh?.(); } catch { setError("刷新失败，请稍后重试"); } finally { setBusy(false); }
  };
  return <>
    <Button size="sm" onClick={() => setOpen(true)}>恢复／重试此节点</Button>
    <Dialog open={open} onClose={() => setOpen(false)} title={recovery.title} closeOnOverlay>
      <Stack className="mp-stack">
        <p>先核对已有结果，只恢复这个节点中未完成的部分。</p>
        {stageId === "music_distribution" && <Alert tone="warn">如果你已完成签署或关闭了网页，请先核对原作品与草稿。已提交的只同步状态。</Alert>}
        <p>将下面的恢复指令发送给浏览器助手，由它核对后继续；复制指令不会启动任务。</p>
        <p>{recovery.instruction}</p>
        <CopyLineButton text={recovery.instruction} />
        {onRefresh && <Button size="sm" disabled={busy} onClick={() => void refresh()}>{busy ? "刷新中…" : "已核对，刷新状态"}</Button>}
        {error && <Alert tone="danger">{error}</Alert>}
      </Stack>
    </Dialog>
  </>;
}

/** 「下一步」: who acts next (你 / Agent / 系统), the stall mark, and after the user's own decision the line to paste to the agent (「继续发行：<歌名>」). */
export function NextStepBlock({ detail, production }: { detail: PipelineSongDetail; production?: PipelineProduction | null }): JSX.Element | null {
  const view = nextStepView(detail);
  if (!view) return null;
  const { step } = view, notice = continueNotice(detail, production);
  const action = step.command?.startsWith("acp music-eval release-run")
    ? "发行资料已授权，等待提交到各平台；签约和最终提交需要你确认。"
    : step.command?.startsWith("acp music-eval release-prepare") && !step.action.includes("未通过")
      ? "整理发行资料并检查是否齐全。" : step.action;
  return (
    <DrawerSection aria-labelledby="mp-next-title" title={<span id="mp-next-title">下一步</span>}>
      <Stack className="mp-stack">
        <div className="mp-inline">
            {step.owner === "user" && <StatusChip tone="decide">需要你操作</StatusChip>}
            {step.stalled && <StatusChip tone="stall" title="Agent 或系统超过 15 分钟没有新进展">{STALL_LABEL}</StatusChip>}
            {view.since && <span className="ds-hint"> {view.since}</span>}
        </div>
        <p>{action}</p>
        {(step.command || notice) && <details className="mp-fold"><summary>执行详情</summary>
          <p className="ds-hint">处理方：{view.ownerText}</p>
          {step.command && <p><CopyText text={step.command} /></p>}
          {notice && <AgentHandoffNotice text={notice.text} line={notice.line} />}
        </details>}
      </Stack>
    </DrawerSection>
  );
}

/** One row per platform: its release state, when it last changed, and the final click the user still owes (highlighted). */
export function PlatformRowsBlock({ detail, onConfirm }: { detail: PipelineSongDetail; onConfirm?: (body: ConfirmPlatformBody) => Promise<void> }): JSX.Element | null {
  const [form, setForm] = useState<ConfirmPlatformBody | null>(null);
  const [checked, setChecked] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const rows = platformRows(detail.platforms);
  const pkg = detail.release;
  const canConfirm = !!onConfirm && !!pkg?.release_slug && !!pkg.manifest_sha256 && !!pkg.version_id && detail.finalization?.version_id === pkg.version_id;
  const open = (platform: string) => {
    const row = detail.platforms.find(item => item.platform === platform)!;
    setForm({ version_id: pkg!.version_id!, release_slug: pkg!.release_slug!, manifest_sha256: pkg!.manifest_sha256!, platform,
      expected_updated_at: row.updated_at, state: ['submitted', 'under_review', 'approved', 'published', 'rejected', 'withdrawn'].includes(row.state) ? row.state as ConfirmPlatformBody['state'] : 'submitted',
      platform_work_id: row.platform_work_id ?? '', source_url: row.source_url ?? '', note: '' });
    setChecked(false); setError(null); setSaved(false);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form || !checked || busy || !onConfirm) return;
    setBusy(true); setError(null);
    try { await onConfirm(form); setSaved(true); setForm(null); }
    catch (error) { setError(musicPipelineErrorMessage(error)); }
    finally { setBusy(false); }
  };
  if (rows.length === 0) return null;
  return (
    <DrawerSection aria-labelledby="mp-platforms-title" title={<span id="mp-platforms-title">各平台发行状态</span>}>
      {canConfirm && <p className="ds-hint">已在平台完成操作？逐平台手动确认即可同步流程，无需等待 Agent。全部目标平台已上线后，音乐发行节点自动完成。</p>}
      {saved && <Alert tone="ok" role="status">已保存人工确认，流程已同步。</Alert>}
      <ul className="mp-platform-list" aria-label="各平台发行状态">
        {rows.map((row) => (
          <Card as="li" variant="block" key={row.platform} className={`mp-platform-row${row.waitingForUser ? " is-waiting-user" : ""}`} selected={row.waitingForUser} data-platform={row.platform}>
            <strong>{row.name}</strong>
            <StatusChip tone={platformChipTone(row.tone)}>{row.label}</StatusChip>
            {row.time && <span className="ds-hint">{row.time}</span>}
            {row.note && <span className="ds-hint">{row.note}</span>}
            {row.workId && <span className="ds-hint ds-mono" title="平台作品编号">{row.workId}</span>}
            {row.sourceUrl && <a className="ds-chip is-neutral" href={row.sourceUrl} target="_blank" rel="noreferrer">平台页面</a>}
            {row.action && <Alert tone="warn" role="note" className="mp-platform-action">{row.action}</Alert>}
            {canConfirm && <Button size="sm" onClick={() => open(row.platform)} aria-label={`手动确认${row.name}状态`}>手动确认状态</Button>}
          </Card>
        ))}
      </ul>
      <Dialog open={!!form} onClose={() => { if (!busy) setForm(null); }} title={`手动确认${detail.platforms.find(row => row.platform === form?.platform)?.name ?? ''}状态`}>
        {form && <form className="ds-stack mp-stack" onSubmit={event => void save(event)}>
          <p>确认对象：{detail.title} · 定稿 v{detail.versions.find(version => version.version_id === form.version_id)?.version ?? '—'}</p>
          <p>请按平台实际结果填写。已提交或审核中仍需等待上线；此操作只登记结果，不会重新上传或提交。</p>
          <Field label="实际状态" required><Select value={form.state} disabled={busy} onValueChange={state => setForm({ ...form, state: state as ConfirmPlatformBody['state'] })}>
            <option value="submitted">已提交</option><option value="under_review">审核中</option><option value="approved">审核通过</option><option value="published">已上线</option><option value="rejected">审核未通过</option><option value="withdrawn">已撤回</option>
          </Select></Field>
          <Field label="平台作品 ID" required><Input value={form.platform_work_id} maxLength={200} disabled={busy} onChange={event => setForm({ ...form, platform_work_id: event.target.value })} /></Field>
          <Field label="平台或作品链接" required hint="填写普通页面链接，不含登录令牌等凭据。"><Input type="url" value={form.source_url} maxLength={2000} disabled={busy} onChange={event => setForm({ ...form, source_url: event.target.value })} /></Field>
          <Field label="确认说明" required hint="记录你核对到的结果，保留在发行记录中。"><Textarea value={form.note} maxLength={300} disabled={busy} onChange={event => setForm({ ...form, note: event.target.value })} /></Field>
          <Checkbox checked={checked} disabled={busy} onCheckedChange={setChecked} label="我已亲自核对这首歌在该平台的状态" />
          <HumanOnly />
          {error && <Alert tone="danger">{error}</Alert>}
          <Button type="submit" variant="primary" busy={busy} disabled={!checked || busy || !form.platform_work_id.trim() || !form.source_url.trim() || !form.note.trim()}>确认并同步流程</Button>
        </form>}
      </Dialog>
    </DrawerSection>
  );
}

/**
 * 「授权发行」 summary sheet: everything the user authorizes, read from the release manifest the authorization binds to (its sha256) and the release precheck.
 * If the manifest on disk is no longer those bytes, the sheet says so and carries no manifest values. It is a paper sheet (a formal document); `children` is the
 * authorization itself (the 授权发行 button, or the record that it was given), which sits at the foot of the same sheet. Without a summary (an older Runtime) the sheet
 * holds the authorization alone.
 */
export function ReleaseCardBlock({ detail, children }: { detail: PipelineSongDetail; children?: React.ReactNode }): JSX.Element | null {
  const card = detail.release_card;
  const stamp = detail.release_authorization ? "已授权" : undefined;
  if (!card) return children == null ? null : <Paper className="mp-release-card" aria-label="授权发行" title="授权发行" stamp={stamp}>{children}</Paper>;
  const pronunciation = cardPronunciationText(card);
  const termLines = cardTermLines(card), preflightLines = cardPreflightLines(card);
  const rows: Array<readonly [React.ReactNode, React.ReactNode]> = [
    ["提交平台", cardPlatformNames(card).join("、") || "发行包没有写要提交的平台"],
    ["授权条款", termLines.length
      ? <ul className="mp-paper-list">{termLines.map((line) => <li key={line.platform}><strong>{line.name}</strong>：{line.text}</li>)}</ul>
      : "发行包没有写授权条款"],
    ["发音匹配", <strong key="pron" className={pronunciation.ok === false ? "mp-paper-warn" : undefined}>{pronunciation.text}</strong>],
    ["发行预检", <span key="pre">
      <span className={card.preflight.release_ready === true ? undefined : "mp-paper-warn"}>{cardPreflightSummary(card)}</span>
      {card.preflight.checked_at && <span className="mp-paper-note"> {formatPipelineTime(card.preflight.checked_at)}</span>}
      {preflightLines.length > 0 && <ul className="mp-paper-list">{preflightLines.map((line) => <li key={line.platform} data-state={line.state}><strong>{line.name}</strong>：{line.text}</li>)}</ul>}
    </span>],
    ["长期资料", <ul key="profile" className="mp-paper-list">{cardProfileLines(card).map((line) => <li key={line.label}>{line.label}：{line.value}</li>)}</ul>],
  ];
  return (
    <Paper className="mp-release-card" aria-label="授权发行摘要" data-manifest-sha={card.manifest_sha256} stamp={stamp} title={card.title ?? detail.title}>
      <div className="mp-paper-head">
        <MediaFrame variant="print" ratio="square" className="mp-paper-cover">
          {card.cover.material_id
            ? <img src={materialDownloadUrl(card.cover.material_id)} alt={`${card.title ?? detail.title} 封面`} loading="lazy" />
            : <div className="mp-paper-nocover" aria-label="封面还没有">{card.manifest_matches ? "无封面" : "—"}</div>}
        </MediaFrame>
        <div className="mp-paper-note">
          {card.manifest_matches && <div>{card.artist ?? "艺人名未写"}</div>}
          <div className="ds-mono" title={card.manifest_sha256}>发行包 {card.release_slug} · 清单 SHA {card.manifest_sha256.slice(0, 12)}…</div>
        </div>
      </div>
      {!card.manifest_matches && <p className="mp-paper-warn" role="alert">{card.blocker ?? "发行包清单已不是授权时的那份，请重新预检"}</p>}
      {card.manifest_matches && <PaperRows rows={rows} />}
      {children}
    </Paper>
  );
}

/** The ASR draft is released as the automatic timeline; the lines it is unsure about are listed so the user can listen from their start. Never asks for a ruling. */
export function LowConfidenceLinesBlock({ detail, canSeek, onSeek }: { detail: PipelineSongDetail; canSeek: boolean; onSeek: (seconds: number | null) => void }): JSX.Element | null {
  const review = detail.lyrics_alignment_review;
  if (review?.state !== "auto_aligned_unreviewed") return null;
  const lines = lowConfidenceLines(detail);
  return (
    <div className="mp-low-confidence" aria-label="歌词时间轴把握">
      <p className="ds-hint" role="note">歌词时间轴已自动对齐，可以直接发行，不需要你逐句判断。</p>
      {lines.length > 0 && <>
        <div className="ds-label">{LOW_CONFIDENCE_TITLE}</div>
        <ul className="mp-lines">
          {lines.map((line) => (
            <li key={line.line_id}>
              <Button size="sm" className="mp-time-link" disabled={!canSeek} onClick={() => onSeek(line.start)} title="从这一句开始听">{formatClock(line.start)}</Button>
              <span>{line.text}</span>
              <span className="ds-hint">{confidenceText(line.confidence)}</span>
            </li>
          ))}
        </ul>
      </>}
    </div>
  );
}

/** YuE2 license (product spec 1.11): the agent hands over the official terms, the user reads them here and confirms once. */
export function Yue2LicenseBlock({ summary, current, error, busy, result, onConfirm }: {
  summary: PipelineYue2License | null; current: PipelineYue2LicenseCurrent | null; error?: string | null; busy: boolean;
  result: { text: string; tone: "ok" | "warn" | "danger" } | null; onConfirm?: () => void;
}): JSX.Element | null {
  const view = yue2LicenseView(summary, current);
  if (!view.applies) return null;
  const license = view.offered;
  return (
    <DrawerSection aria-labelledby="mp-yue2-title" title={<span id="mp-yue2-title">YuE2 许可</span>}>
      <Stack className="mp-stack">
        <Alert tone={view.confirmed ? "ok" : "warn"} role="status">{view.statusText}</Alert>
        {error && <Alert tone="danger">读取许可条款失败：{error}</Alert>}
        {license && <>
          <dl className="mp-dl">
            <dt>版本</dt><dd>{license.version}</dd>
            <dt>来源</dt><dd><a href={license.url} target="_blank" rel="noreferrer">{license.url}</a></dd>
            <dt>条款 SHA</dt><dd className="ds-mono" title={license.text_sha256}>{license.text_sha256.slice(0, 12)}…</dd>
          </dl>
          <details className="mp-fold" open={!view.confirmed}>
            <summary>许可条款全文</summary>
            <pre className="mp-license-text">{license.text}</pre>
          </details>
        </>}
        {!view.confirmed && license && (
          <ActionBar className="mp-actions">
            <span className="ds-hint">只确认你上面看到的这一份条款；确认后，原生 YuE2 版本可以按条款发行</span>
            <HumanOnly />
            <Button variant="primary" icon="check" busy={busy} disabled={!view.canConfirm || !onConfirm} onClick={onConfirm}>{busy ? "正在提交…" : "确认"}</Button>
          </ActionBar>
        )}
        {result && <Alert tone={result.tone} role="status">{result.text}</Alert>}
      </Stack>
    </DrawerSection>
  );
}
