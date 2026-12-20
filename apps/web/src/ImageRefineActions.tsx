import React, { useEffect, useId, useRef, useState } from "react";
import type { ImageRefineAction, ImageRefineView, ImageRefinement } from "@acp/contract/assets";
import { Inline, DescriptionList, Alert, Button, Dialog, StatusChip, cx } from "./design-system/index.ts";
import { MediaInfoBadge } from "./MediaInfoBadge.tsx";
import {
  REFINEMENT_STATE_LABEL, REFINEMENT_STATE_TONE, REFINE_ACTION_LABEL, REFINE_ACTION_SHORT, imageRefineStore, optionStatus, orderedOptions, refineConfirmCopy, refineHidden, refineStarter,
  sizeText, startNotice, useImageRefine, type ImageRefineStore, type RefineNotice, type RefineStarter,
} from "./image-refine.ts";

/**
 * 精修: the two paid ways to improve a generated image — 超分（VOSR2 · 2 倍） and 生成 2K — for one image material, with the refinements already started from it.
 * The Runtime decides what is possible (an action is enabled only when it says so, otherwise its reason is shown under the button); each start asks
 * for confirmation first (action, output size, model, estimated coins) and carries an idempotency key that stays the same for one attempt.
 * Used in the shared preview (ImagePreview, compact), on the picked asset candidate and on the image workspace's candidate cards.
 * Layout rules: image-refine.css (loaded by main.tsx: ImagePreview is shared and must stay importable without a stylesheet loader).
 */

export interface ImageRefineActionsProps {
  /** The Runtime image material. Nothing is read and nothing is shown without it. */
  materialId: string | null | undefined;
  /** `compact`: a tighter block for the shared preview dialog. */
  variant?: "full" | "compact";
  /** The image's name, for the accessible names of cards that carry several of these. */
  label?: string;
  /** Show a single quiet button first and read the Runtime only when it is pressed (a page with many cards). */
  collapsed?: boolean;
  /** Opens a finished refinement's picture. Without it the result row only shows its size, aspect and model. */
  onOpenResult?: (outputMaterialId: string, caption: string) => void;
  className?: string;
  /** Test seams: the Runtime-backed ones are the defaults. */
  store?: ImageRefineStore;
  starter?: RefineStarter;
}

const when = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};

/** The confirmation of one paid refinement. */
export function RefineConfirmBody({ view, action }: { view: ImageRefineView; action: ImageRefineAction }): JSX.Element | null {
  const option = view.options.find(item => item.action === action);
  if (!option) return null;
  const copy = refineConfirmCopy(view, option);
  return <>
    {copy.blocked && <Alert tone="warn" title="现在不能确认">{copy.blocked}</Alert>}
    <DescriptionList className="ir-facts" rows={copy.facts} />
    {copy.notes.map(note => <p key={note} className="ds-hint ir-confirm-note">{note}</p>)}
  </>;
}

export interface ImageRefinePanelProps {
  view: ImageRefineView;
  /** The last re-read failed; the view is the previous answer. */
  readError?: string | null;
  variant?: "full" | "compact";
  label?: string;
  /** The action whose start request is in flight. */
  starting: ImageRefineAction | null;
  notice: RefineNotice | null;
  onAsk: (action: ImageRefineAction) => void;
  onRefresh: () => void;
  onDismissNotice?: () => void;
  onOpenResult?: (outputMaterialId: string, caption: string) => void;
  className?: string;
}

function RefinementRow({ item, onOpenResult, onRefresh }: { item: ImageRefinement; onOpenResult?: ImageRefinePanelProps["onOpenResult"]; onRefresh: () => void }): JSX.Element {
  const output = item.state === "succeeded" ? item.output_material_id : null;
  const caption = `${REFINE_ACTION_SHORT[item.action]}结果`;
  return <li className="ir-item" data-state={item.state}>
    <div className="ir-item-main">
      <StatusChip tone={REFINEMENT_STATE_TONE[item.state]}>{REFINEMENT_STATE_LABEL[item.state]}</StatusChip>
      <span className="ir-item-text">{REFINE_ACTION_SHORT[item.action]}{sizeText(item.output_size) && <> · <span className="ds-num">{sizeText(item.output_size)}</span></>}</span>
      <time className="ds-hint" dateTime={item.created_at}>{when(item.created_at)}</time>
      {output && onOpenResult && <Button size="sm" aria-label={`查看${caption}`} onClick={() => onOpenResult(output, caption)}>查看结果</Button>}
    </div>
    {output && <MediaInfoBadge className="ir-item-info" materialId={output} kind="image" />}
    {item.state === "failed" && <p className="ds-hint ir-fail">失败原因：{item.error?.trim() || "云端没有给出原因"}</p>}
    {item.state === "unknown" && <p className="ds-hint">结果还没有确认。先刷新核对，不要重复提交。<Button size="sm" variant="quiet" onClick={onRefresh}>刷新核对</Button></p>}
  </li>;
}

/** The block itself, for one answer of the Runtime. Pure: no request, no hook besides an id, so every state can be rendered and tested. */
export function ImageRefinePanel({ view, readError, variant = "full", label, starting, notice, onAsk, onRefresh, onDismissNotice, onOpenResult, className }: ImageRefinePanelProps): JSX.Element | null {
  const id = useId();
  if (refineHidden(view)) return null;
  const options = orderedOptions(view);
  return <section className={cx("ir-refine", variant === "compact" && "is-compact", className)} aria-label={label ? `图片精修：${label}` : "图片精修"}>
    <Inline className="ir-head" justify="between"><h4 className="ir-title">精修</h4><span className="ds-hint">付费，每次先确认；结果是新图，原图不变</span></Inline>
    <ul className="ir-options">{options.map(option => {
      const note = `${id}-${option.action}`, busy = starting === option.action, status = optionStatus(view, option);
      return <li key={option.action} className="ir-option" data-action={option.action} data-blocked={status.blockedBy ?? undefined}>
        <Button size="sm" busy={busy} disabled={!status.enabled || starting !== null} aria-describedby={note} title={status.enabled ? undefined : status.note}
          onClick={() => onAsk(option.action)}>{busy ? "正在提交…" : REFINE_ACTION_LABEL[option.action]}</Button>
        <p id={note} className={cx("ds-hint", "ir-note", !status.enabled && "is-blocked")}>{status.note}</p>
        {status.offerCheck && <Button size="sm" variant="quiet" aria-label={`核对${REFINE_ACTION_SHORT[option.action]}的结果（只读）`} onClick={onRefresh}>核对结果</Button>}
      </li>;
    })}</ul>
    {notice && <Alert tone={notice.tone} title={notice.title} onDismiss={onDismissNotice}>{notice.text}</Alert>}
    {readError && <p className="ds-hint ir-fail" role="status">刷新精修记录失败：{readError}<Button size="sm" variant="quiet" onClick={onRefresh}>重试</Button></p>}
    {view.refinements.length > 0 && <ul className="ir-list" aria-label="这张图的精修记录">{view.refinements.map(item => <RefinementRow key={item.refinement_id} item={item} onOpenResult={onOpenResult} onRefresh={onRefresh} />)}</ul>}
  </section>;
}

function ImageRefineBody({ materialId, variant, label, onOpenResult, className, store = imageRefineStore, starter = refineStarter }: ImageRefineActionsProps & { materialId: string }): JSX.Element | null {
  const { state, refresh } = useImageRefine(materialId, store);
  const [asking, setAsking] = useState<ImageRefineAction | null>(null), [starting, setStarting] = useState<ImageRefineAction | null>(null), [notice, setNotice] = useState<RefineNotice | null>(null);
  const current = useRef(materialId);
  useEffect(() => { current.current = materialId; setAsking(null); setStarting(null); setNotice(null); }, [materialId]);
  const view = state.status === "ready" ? state.view : null;
  const begin = async (action: ImageRefineAction) => {
    const target = materialId;
    setAsking(null); setNotice(null); setStarting(action);
    const outcome = await starter.start(target, action);
    if (current.current !== target) return;
    setStarting(null); setNotice(startNotice(action, outcome));
  };
  if (state.status === "idle" || state.status === "hidden") return null;
  if (state.status === "loading") return <p className={cx("ds-hint", "ir-loading", className)} role="status" aria-busy="true">正在读取精修选项…</p>;
  if (state.status === "error") return <p className={cx("ds-hint", "ir-fail", className)} role="status">精修选项暂时读取不到：{state.message}<Button size="sm" variant="quiet" onClick={() => void refresh()}>重试</Button></p>;
  const option = asking && view ? view.options.find(item => item.action === asking) : undefined;
  // The list can change while the dialog is open (a poll or a check brings an unconfirmed result): then the dialog stays, says why, and has no confirm.
  const copy = view && option ? refineConfirmCopy(view, option) : null;
  return <>
    <ImageRefinePanel view={state.view} readError={state.readError} variant={variant} label={label} starting={starting} notice={notice} className={className}
      onAsk={setAsking} onRefresh={() => void refresh()} onDismissNotice={() => setNotice(null)} onOpenResult={onOpenResult} />
    {asking && view && option && copy && <Dialog open role="alertdialog" title={copy.title} onClose={() => setAsking(null)}
      description={`${label ? `${label}：` : ""}${REFINE_ACTION_LABEL[asking]}`}
      footer={<><Button onClick={() => setAsking(null)}>{copy.blocked ? "关闭" : "取消"}</Button>{!copy.blocked && <Button variant="primary" onClick={() => void begin(asking)}>{copy.confirmLabel}</Button>}</>}>
      <RefineConfirmBody view={view} action={asking} />
    </Dialog>}
  </>;
}

/** See the file comment. The block is rendered only for a Runtime material the Runtime answers for; an older Runtime without the routes shows nothing. */
export function ImageRefineActions(props: ImageRefineActionsProps): JSX.Element | null {
  const { materialId, collapsed = false, label, className } = props;
  const [opened, setOpened] = useState(!collapsed), panelId = useId();
  useEffect(() => { setOpened(!collapsed); }, [materialId, collapsed]);
  if (!materialId) return null;
  if (!collapsed) return <ImageRefineBody {...props} materialId={materialId} />;
  // The Runtime is asked only when opened; the card keeps its size while details use a dialog.
  return <div className={cx("ir-fold", className)}>
    <Button size="sm" variant="quiet" aria-haspopup="dialog" aria-expanded={opened} aria-controls={opened ? panelId : undefined} aria-label={label ? `精修（超分 / 2K）：${label}` : undefined} onClick={() => setOpened(true)}>精修（超分 / 2K）</Button>
    {opened && <Dialog open id={panelId} size="wide" title={`图片精修${label ? `：${label}` : ''}`} onClose={()=>setOpened(false)}><ImageRefineBody {...props} className={undefined} materialId={materialId} /></Dialog>}
  </div>;
}
