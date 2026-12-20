import { Card, Checkbox, Field, Input, Textarea } from "../../../design-system/index.ts";
import { useEffect, useRef, useState } from "react";
import { MV_PREFLIGHT_CHECKS, type MvPreflightReview } from "@acp/contract/video";


type Row = MvPreflightReview["items"][number];
/** `digest` keys a row's evidence to the content it was written for (the outline's section groups); the other stages leave it out. */
type Item = { id: string; label: string; person?: boolean; start?: string; end?: string; digest?: string };

/** The items as the form keeps them: ids and digests, in order. Equal signatures mean nothing the form remembers is stale. */
export const preflightSignature = (items: readonly Pick<Item, "id" | "digest">[]): string => items.map(item => `${item.id}:${item.digest ?? ""}`).join("|");
const blankRow = (stage: MvPreflightReview["stage"], id: string): Row => ({ id, evidence: "", ...(stage === "frames" ? { start_state: "", end_state: "" } : {}) });

/** The rows of the first render: given evidence by id, empty otherwise. */
export const initialPreflightRows = (stage: MvPreflightReview["stage"], items: readonly Pick<Item, "id">[], initial: readonly Row[] = []): Row[] =>
  items.map(item => initial.find(row => row.id === item.id) ?? blankRow(stage, item.id));

/**
 * The rows for new items: an item with a digest keeps the row of the earlier item that had the same digest (whichever id it had), an item without one keeps the row of its id; everything
 * else starts empty. Items that stay as they were therefore keep their evidence and only the changed ones are cleared.
 */
export function reconcilePreflightRows(stage: MvPreflightReview["stage"], before: readonly { item: Pick<Item, "id" | "digest">; row: Row }[], items: readonly Pick<Item, "id" | "digest">[]): Row[] {
  return items.map(item => {
    const same = before.find(entry => item.digest !== undefined ? entry.item.digest === item.digest : entry.item.digest === undefined && entry.item.id === item.id);
    return same ? { ...same.row, id: item.id } : blankRow(stage, item.id);
  });
}

export function MvPreflightForm({ stage, items, disabled, initialRows, checksKey, onChange }: {
  stage: MvPreflightReview["stage"]; items: Item[];
  disabled?: boolean; onChange: (review: MvPreflightReview | undefined) => void;
  /** Evidence already written (matched by id) when the form first shows. */
  initialRows?: readonly Row[];
  /** Changes with any edit of the reviewed content: the overall checks are asked for again, while the rows keep their evidence group by group. */
  checksKey?: string;
}): JSX.Element {
  const [checked, setChecked] = useState<string[]>([]);
  const [rows, setRows] = useState<MvPreflightReview["items"]>(() => initialPreflightRows(stage, items, initialRows));
  const signature = `${preflightSignature(items)}${checksKey === undefined ? "" : `#${checksKey}`}`, [known, setKnown] = useState(() => ({ signature, items: items.map(({ id, digest }) => ({ id, digest })) }));
  const reported = useRef(signature);
  // Another list of items: a row whose digest is unchanged keeps its evidence, the others are cleared, and the three overall checks are asked for again.
  if (known.signature !== signature) {
    setRows(reconcilePreflightRows(stage, known.items.map((item, index) => ({ item, row: rows[index] ?? blankRow(stage, item.id) })), items));
    setChecked([]); setKnown({ signature, items: items.map(({ id, digest }) => ({ id, digest })) });
  }
  useEffect(() => { if (reported.current !== signature) { reported.current = signature; onChange(undefined); } }, [signature, onChange]);
  const update = (nextRows: typeof rows, nextChecks = checked) => {
    setRows(nextRows); setChecked(nextChecks);
    const complete = items.length > 0 && nextChecks.length === Object.keys(MV_PREFLIGHT_CHECKS[stage]).length && nextRows.every((r, n) => r.evidence.trim().length >= 12 && (!items[n]?.person || r.apparent_age !== undefined && Number.isInteger(r.apparent_age) && r.apparent_age >= 18 && r.apparent_age <= 25) && (stage !== "frames" || (r.start_state?.trim().length ?? 0) >= 4 && (r.end_state?.trim().length ?? 0) >= 4));
    onChange(complete ? { stage, checks: nextChecks.map(key => ({ key, passed: true })), items: nextRows } : undefined);
  };
  const edit = (index: number, patch: Partial<(typeof rows)[number]>) => update(rows.map((r, n) => n === index ? { ...r, ...patch } : r));
  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label={`${stage === "outline" ? "大纲" : stage === "assets" ? "人物与场景" : "首帧"}前置验收`}>
    <h4>前置验收</h4><p>先看实际产物，再逐项记录。无法判断或发现问题时请修改／退回，不要勾选通过；未完成不会进入下一阶段付费。</p>
    {items.map((item, index) => <div key={item.id}>
      <strong>{item.label}</strong>
      {stage === "frames" && <p>分镜设定：{item.start || "缺少动作起点"} → {item.end || "缺少动作终点"}</p>}
      <Field label={`${item.label}验收证据`} hint="至少12字，写看到的事件、画面事实与判断理由，不抄提示词"><Textarea rows={2} maxLength={1200} disabled={disabled} value={rows[index]?.evidence ?? ""} onChange={e => edit(index, { evidence: e.target.value })} /></Field>
      {item.person && <Field label={`${item.label}视觉年龄`} hint="仅限18–25岁成年人；这是实际看图判断，不是声明真实年龄"><Input className="mvw-preflight-age" type="number" min={18} max={25} disabled={disabled} value={rows[index]?.apparent_age ?? ""} onChange={e => edit(index, { apparent_age: e.target.value ? Number(e.target.value) : undefined })} /></Field>}
      {stage === "frames" && <><Field label={`${item.label}实际起点`}><Textarea rows={2} maxLength={300} disabled={disabled} value={rows[index]?.start_state ?? ""} onChange={e => edit(index, { start_state: e.target.value })} /></Field>
        <Field label={`${item.label}预期终点`}><Textarea rows={2} maxLength={300} disabled={disabled} value={rows[index]?.end_state ?? ""} onChange={e => edit(index, { end_state: e.target.value })} /></Field></>}
    </div>)}
    {Object.entries(MV_PREFLIGHT_CHECKS[stage]).map(([key, label]) => <Checkbox key={key} label={label} checked={checked.includes(key)} disabled={disabled} onCheckedChange={on => update(rows, on ? [...checked, key] : checked.filter(k => k !== key))} />)}
  </Card>;
}
