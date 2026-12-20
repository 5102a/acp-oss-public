import React from "react";
import type { DramaWizardStep } from "@acp/contract/sop";
import { materialDownloadUrl } from "../../api.ts";
import { Alert, Card, EmptyState, Loading, Table, Td, Th } from "../../design-system/index.ts";
import { clockText, dialogueLine, firstOutput, parseBaselineSummary, parseSegmentRows } from "./drama-bodies-model.ts";
import { useMaterialText } from "./use-material-text.ts";

const FileLink = ({ materialId, label }: { materialId: string; label: string }): JSX.Element => <a className="ds-btn is-quiet is-sm" href={materialDownloadUrl(materialId)} target="_blank" rel="noreferrer">{label} ↗</a>;

/** 立项: the locked baseline, read-only. The Agent builds and locks it from the user's words in phase 1; the page only shows what was locked. */
export function DramaBriefBody({ step }: { step: DramaWizardStep }): JSX.Element {
  const output = firstOutput(step, "baseline");
  const doc = useMaterialText(output?.material_id);
  if (!output) return <EmptyState title="基线还没有锁定" hint="先把题材、集数与时长、画幅、画风和预算上限告诉 Agent；它建好并锁定基线后，这里会显示摘要。" />;
  if (doc.status === "loading" || doc.status === "idle") return <Loading label="正在读取基线…" />;
  if (doc.status === "error") return <Alert tone="danger">{doc.message}<FileLink materialId={output.material_id} label="查看基线文件" /></Alert>;
  const summary = parseBaselineSummary(doc.text);
  if (!summary) return <Alert tone="warn">基线文件格式页面读不出来，请直接查看文件。<FileLink materialId={output.material_id} label="查看基线文件" /></Alert>;
  return <Card as="section" variant="block" className="sw-brief" aria-label="立项摘要">
    <dl className="sw-facts-list">
      {summary.title && <div><dt>作品名</dt><dd>{summary.title}</dd></div>}
      {summary.style && <div><dt>风格</dt><dd>{summary.style}</dd></div>}
      {summary.visualStyle.length > 0 && <div><dt>画风</dt><dd>{summary.visualStyle.join(" · ")}</dd></div>}
      {summary.sizePresets.length > 0 && <div><dt>画幅与尺寸</dt><dd>{summary.sizePresets.join("、")}</dd></div>}
      {summary.characters.length > 0 && <div><dt>角色</dt><dd>{summary.characters.map(item => item.detail ? `${item.name}（${item.detail}）` : item.name).join("、")}</dd></div>}
      <div><dt>状态</dt><dd>{summary.locked === false ? "草稿，尚未锁定" : `已锁定${summary.version ? ` · 第 ${summary.version} 版` : ""}`}</dd></div>
    </dl>
    <p className="ds-hint">基线锁定后，后面每一步都按它来做。想改，要在后面的步骤里「退回到这一步修改」，旧版本都留在版本记录里。</p>
    <FileLink materialId={output.material_id} label="查看基线文件" />
  </Card>;
}

/** 剧本: the script Markdown from the T1 output, shown as text. */
export function DramaScriptBody({ step }: { step: DramaWizardStep }): JSX.Element {
  const output = firstOutput(step, "script");
  const doc = useMaterialText(output?.material_id);
  if (!output) return <EmptyState title="剧本还没有写出来" hint="Agent 按基线写大纲和分场剧本；写好并通过检查后会出现在这里。" />;
  if (doc.status === "loading" || doc.status === "idle") return <Loading label="正在读取剧本…" />;
  if (doc.status === "error") return <Alert tone="danger">{doc.message}<FileLink materialId={output.material_id} label="查看剧本文件" /></Alert>;
  return <Card as="section" variant="block" className="sw-script-card" aria-label="剧本">
    <pre className="sw-script" tabIndex={0}>{doc.text}</pre>
    {doc.truncated && <p className="ds-hint">剧本很长，这里只显示开头；完整内容请查看文件。</p>}
    <FileLink materialId={output.material_id} label="查看完整剧本文件" />
  </Card>;
}

/** 分镜: the text storyboard table of the P1 segments (one row per segment), with who speaks what. */
export function DramaBreakdownBody({ step }: { step: DramaWizardStep }): JSX.Element {
  const output = firstOutput(step, "segments");
  const doc = useMaterialText(output?.material_id);
  if (!output) return <EmptyState title="分镜表还没有出来" hint="Agent 把剧本拆成段落和镜头；出齐后这里会列出每一段的场景、角色、对白和时长。" />;
  if (doc.status === "loading" || doc.status === "idle") return <Loading label="正在读取分镜表…" />;
  if (doc.status === "error") return <Alert tone="danger">{doc.message}<FileLink materialId={output.material_id} label="查看分镜文件" /></Alert>;
  const rows = parseSegmentRows(doc.text);
  if (!rows) return <Alert tone="warn">分镜表格式页面读不出来，请直接查看文件。<FileLink materialId={output.material_id} label="查看分镜文件" /></Alert>;
  const total = rows.reduce((sum, row) => sum + (row.durationSec ?? 0), 0);
  return <Card as="section" variant="block" className="sw-breakdown" aria-label="分镜表">
    <p className="sw-table-note">共 {rows.length} 段 · 约 {clockText(total)}（{Math.round(total * 10) / 10} 秒）</p>
    <Table caption="每段的场景、角色、对白和时长">
      <thead><tr><Th>段</Th><Th>时间</Th><Th>场景与动作</Th><Th>角色</Th><Th>对白</Th><Th>镜头</Th></tr></thead>
      <tbody>{rows.map((row, index) => <tr key={row.id}>
        <Td>{index + 1}</Td>
        <Td>{clockText(row.startSec)}{row.durationSec !== null && <span className="ds-hint"> · {row.durationSec} 秒</span>}</Td>
        <Td><strong>{row.scene}</strong>{row.action && <div className="sw-cell-sub">{row.action}</div>}</Td>
        <Td>{row.characters.join("、") || "—"}</Td>
        <Td>{row.dialogue.length ? row.dialogue.map((line, at) => <div key={at}>{dialogueLine(line)}</div>) : <span className="ds-hint">无对白</span>}</Td>
        <Td>{row.camera || "—"}</Td>
      </tr>)}</tbody>
    </Table>
    <FileLink materialId={output.material_id} label="查看分镜文件" />
  </Card>;
}
