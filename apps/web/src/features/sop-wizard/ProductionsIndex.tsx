import React, { useMemo, useState } from "react";
import type { SopWizardIndex } from "@acp/contract/sop";
import { formatApiError } from "../../api.ts";
import { Alert, Button, Card, EmptyState, Loading, Pagination, PageHeader, StatusChip, Tabs, usePagedItems } from "../../design-system/index.ts";
import { INDEX_FILTERS, indexRows, matchesIndexFilter, type IndexFilter, type IndexRowView } from "./sop-wizard-model.ts";
import { usePolledRead } from "./use-polled-read.ts";
import { defaultSopWizardClient, type SopWizardClient } from "./sop-wizard-client.ts";
import { NewProductionDialog } from "./NewProductionDialog.tsx";
import { AUTOPILOT_STATE_LABELS, apHref, runHrefOf } from "./autopilot/autopilot-model.ts";

const timeText = (iso: string | null): string => {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};

function ProductionRow({ row, onOpen }: { row: IndexRowView; onOpen: (href: string) => void }): JSX.Element {
  return <Card as="li" variant="row" tone={row.waitsForUser ? "decide" : undefined} className="sw-index-row" data-kind={row.kind} data-state={row.state}>
    <div className="sw-index-main">
      <div className="sw-index-title-row">
        <strong className="sw-index-title">{row.title}</strong>
        <span className="sw-kind-tag">{row.kindLabel}</span>
      </div>
      {row.subtitle && <p className="sw-index-sub">{row.subtitle}</p>}
    </div>
    <div className="sw-index-step">
      <StatusChip tone={row.tone}>{row.stateLabel}</StatusChip>
      <span className="sw-index-step-text">{row.stepText}</span>
      {row.autopilot && <span className="ds-hint ap-index-state" data-autopilot={row.autopilot.state}>自动制作：{AUTOPILOT_STATE_LABELS[row.autopilot.state]}{row.autopilot.waiting_label ? ` · ${row.autopilot.waiting_label}` : ""}</span>}
    </div>
    <div className="sw-index-meta"><span>负责人：{row.ownerLabel}</span><span className="ds-hint">更新于 {timeText(row.updatedAt)}</span></div>
    <Button variant={row.waitsForUser ? "primary" : "default"} icon="chevronRight" onClick={() => onOpen(row.href)} aria-label={`${row.waitsForUser ? "继续" : "打开"}${row.title}`}>{row.waitsForUser ? "继续" : "打开"}</Button>
  </Card>;
}

export interface ProductionsIndexProps {
  /** Open one production (a path with the link query). */
  onOpen: (href: string) => void;
  client?: SopWizardClient;
}

/** The 漫剧与 MV page's list: every drama run, every started MV aspect and every autopilot production (a draft waits for 「确认费用并开工」) with the step it is on, who acts and when it last moved. */
export function ProductionsIndex({ onOpen, client = defaultSopWizardClient }: ProductionsIndexProps): JSX.Element {
  const read = usePolledRead<SopWizardIndex>("index", signal => client.index(signal), 15_000);
  const [filter, setFilter] = useState<IndexFilter>("all"), [creating, setCreating] = useState(false);
  const rows = useMemo(() => indexRows(read.data?.items ?? []), [read.data]);
  const shown = rows.filter(row => matchesIndexFilter(row, filter));
  const page = usePagedItems(shown, `productions:${filter}`);
  return <>
    <PageHeader title="漫剧与 MV" subtitle="同一套 SOP：一步一步生成，可前进、可退回"
      actions={<><Button size="sm" icon="rotateCw" busy={read.loading} onClick={() => void read.reload()}>刷新</Button><Button variant="primary" icon="plus" onClick={() => setCreating(true)}>新建制作</Button></>}>
      <p className="ds-hint">新 MV 分 9 步，漫剧与历史 MV 分 8 步；每一步做完才能前进，需要你的决定时会停下来。已完成的步骤可以只读查看。</p>
    </PageHeader>
    {read.error !== null && <Alert tone="danger">{read.data ? "刷新没有成功，下面是上一次读到的列表：" : ""}{formatApiError(read.error)}</Alert>}
    {read.loading && !read.data && <Loading block label="正在读取制作列表…" />}
    {read.data && <>
      <Tabs aria-label="制作筛选" value={filter} onChange={value => setFilter(value as IndexFilter)}
        items={INDEX_FILTERS.map(item => ({ value: item.id, label: item.label, count: rows.filter(row => matchesIndexFilter(row, item.id)).length }))} />
      {shown.length === 0
        ? <EmptyState title={rows.length === 0 ? "还没有制作" : "这一类里没有制作"} hint={rows.length === 0 ? "点「新建制作」，填好后确认费用，系统就会自动开始做，并出现在这里。" : undefined}
            action={rows.length === 0 ? <Button variant="primary" onClick={() => setCreating(true)}>新建制作</Button> : undefined} />
        : <ul className="sw-index-list" aria-label="制作列表">{page.items.map(row => <ProductionRow key={row.key} row={row} onOpen={onOpen} />)}</ul>}
      <Pagination {...page} label="制作列表分页" />
    </>}
    {creating && <NewProductionDialog onClose={() => setCreating(false)} onStarted={view => { setCreating(false); void read.reload(); onOpen(runHrefOf(view) ?? apHref(view.production_id)); }} />}
  </>;
}
