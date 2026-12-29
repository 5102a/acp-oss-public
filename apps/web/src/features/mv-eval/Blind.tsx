import React, { useRef, useState } from "react";
import { MV_FAILURES, type MvBlindItem, type MvReview } from "@acp/contract/video";
import { Alert, Button, Card, Checkbox, Field, FormGrid, Inline, Input, Section, Stack,
  Textarea, ToggleTag, VideoPlayer } from "../../design-system/index.ts";
import { MediaInfoBadge } from "../../MediaInfoBadge.tsx";
import { RUNTIME_API_BASE } from "../../runtime-api.ts";

export type Submit = (operation: string, payload: object) => void;
export const media = (handle: string) => RUNTIME_API_BASE + "/mv-eval/preview/" + encodeURIComponent(handle);
const anchors = {
  W: ["整体可看度", "前 10 秒就想关掉", "10 秒后想退出，靠任务要求看完", "自愿看完一次，暂不想重看", "愿主动回看片段，能指出位置", "愿立刻完整二刷，能说出理由"],
  V: ["视觉质感", "主体崩坏，画面难辨", "至少两段明显畸变或糊化", "单段有明显破绽，能看完", "三段干净，至多一处小瑕疵", "无破绽，能指出构图或用光如何强化主题"],
  R: ["节奏与情绪", "高潮落空，情绪持续相反", "至少两段持续抢拍或强弱相反", "跟上脉搏，一次转折未响应", "重音和情绪有响应，至多一次轻微偏差", "能指出有效蓄势和准确释放"],
  L: ["歌词编排", "关键句缺失、读不到或挡表演", "至少两句需回看或追字", "首遍能读懂，孤立一句费力", "首遍读完，不挡主体，至多一处间距问题", "断句、层次或字动强化重音"],
  N: ["连贯与叙事", "无法辨认共同母题", "至少两次无动机跳接或突变", "主题明确，但有一次断裂或停滞", "能复述起点、变化与落点", "能指出铺垫与回收的位置"],
} as const;
type Dimension = keyof typeof anchors;
type Failure = MvReview["failures"][number];
const dimensions = Object.keys(anchors) as Dimension[];
const tags = Object.keys(MV_FAILURES) as Failure["id"][];
type Props = { submit: Submit; busy: boolean };
const elapsed = (start: number) => Math.max(1, Math.round((Date.now() - start) / 1000));

function Film({ handle, label, player, end }: {
  handle: string; label: string; player: React.RefObject<HTMLVideoElement>; end: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number }>();
  return <Stack>
    <VideoPlayer ref={player} src={media(handle)} aria-label={label} preload="metadata"
      onLoadedMetadata={e => setSize({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight })}
      onError={() => setFailed(true)} onEnded={end} />
    {size && <MediaInfoBadge variant="compact" kind="video" staticInfo={{ ...size, kind: "video", measured_by: "browser" }} />}
    {failed && <Alert tone="warn" title="匿名片暂时无法播放">
      这次播放不计分。请核对本地素材与转封装工具，再重试。
      <Button size="sm" onClick={() => { setFailed(false); player.current?.load(); }}>重新加载</Button>
    </Alert>}
  </Stack>;
}

export function Review({ id, submit, busy }: Props & { id: string }) {
  const player = useRef<HTMLVideoElement>(null), start = useRef(Date.now());
  const [watched, setWatched] = useState(false);
  const [scores, setScores] = useState<Partial<MvReview["scores"]>>({});
  const [hover, setHover] = useState<{ key: Dimension; n: number }>();
  const [novelty, setNovelty] = useState<MvReview["novelty"]>("unsure");
  const [recognized, recognize] = useState(false), [note, setNote] = useState("");
  const [failures, setFailures] = useState<Failure[]>([]);
  const mark = () => Math.min(29999, Math.floor((player.current?.currentTime ?? 0) * 1000));
  const range = () => player.current?.ended ? { start_ms: 0, end_ms: 30000 } :
    { start_ms: mark(), end_ms: Math.min(30000, mark() + 1000) };
  const change = (id: Failure["id"], times: Partial<Failure>) =>
    setFailures(list => list.map(f => f.id === id ? { ...f, ...times } : f));
  const valid = failures.every(f => Number.isInteger(f.start_ms) && Number.isInteger(f.end_ms) &&
    f.start_ms >= 0 && f.start_ms < f.end_ms && f.end_ms <= 30000);
  return <div className="mv-columns">
    <Stack className="mv-film">
      <Film player={player} label="匿名样片" handle={id} end={() => setWatched(true)} />
      <Inline justify="between">
        <span className="ds-hint">先完整看一遍。保持原速、音量和窗口大小。</span>
        <Button size="sm" disabled={busy} onClick={() => {
          player.current?.pause();
          submit("seal_review", { blind_id: id, stop_ms: mark() });
        }}>疑似频闪，停播并隔离</Button>
      </Inline>
      <Section title="观察到什么问题" description="最多两项。播放中标记当前位置，片尾默认整片，可手动调整。" level={3}>
        <Inline>{tags.map(id => {
          const active = failures.some(f => f.id === id);
          return <ToggleTag key={id} pressed={active} disabled={!active && failures.length >= 2}
            onPressedChange={on => setFailures(on ? [...failures, { id, ...range() }]
              : failures.filter(f => f.id !== id))}>{MV_FAILURES[id][0]}</ToggleTag>;
        })}</Inline>
        {failures.map(f => <Card key={f.id}>
          <Inline justify="between"><strong>{MV_FAILURES[f.id][0]}</strong>
            <Button size="sm" onClick={() => change(f.id, { start_ms: mark(), end_ms: Math.min(30000, mark() + 1000) })}>用当前时间</Button>
          </Inline>
          <FormGrid>{(["start_ms", "end_ms"] as const).map(k =>
            <Field key={k} label={k === "start_ms" ? "开始（毫秒）" : "结束（毫秒）"}>
              <Input type="number" min={0} max={30000} value={Number.isFinite(f[k]) ? f[k] : ""}
                onChange={e => change(f.id, { [k]: e.target.valueAsNumber })} />
            </Field>)}</FormGrid>
        </Card>)}
        {!valid && <Alert tone="warn">请在 0 至 30000 毫秒内标记先后有序的区间。</Alert>}
      </Section>
    </Stack>
    <Card><Stack>
      <strong>首看打分 · 约 60–120 秒</strong>
      <p className="ds-hint">看完后先选可看度，选定即锁。每项选满足的最高档，介于两档取低档。</p>
      {dimensions.map(key => {
        const [label, ...levels] = anchors[key];
        const value = hover?.key === key ? hover.n : scores[key];
        return <div key={key} role="group" aria-label={label}>
          <Inline justify="between"><strong>{label}</strong><Inline>
            {levels.map((level, i) => <ToggleTag key={i} pressed={scores[key] === i + 1}
              aria-label={label + (i + 1) + " 分，" + level} title={level}
              disabled={!watched || (key === "W" ? !!scores.W : !scores.W)}
              onMouseEnter={() => setHover({ key, n: i + 1 })} onMouseLeave={() => setHover(undefined)}
              onFocus={() => setHover({ key, n: i + 1 })} onBlur={() => setHover(undefined)}
              onPressedChange={() => { setScores({ ...scores, [key]: i + 1 }); setHover(undefined); }}>{i + 1}</ToggleTag>)}
          </Inline></Inline>
          <div className="ds-hint">{value ? levels[value - 1] : levels[0] + " → " + levels[4]}</div>
        </div>;
      })}
      <Inline><strong>有新意吗</strong>{(["yes", "no", "unsure"] as const).map((v, i) =>
        <ToggleTag key={v} pressed={novelty === v} onPressedChange={() => setNovelty(v)}>{["有", "没有", "不确定"][i]}</ToggleTag>)}</Inline>
      <Checkbox label="我认出了这支片" checked={recognized} onCheckedChange={recognize} />
      <Field label="记忆点或备注（选填）"><Textarea rows={2} value={note} maxLength={1000} onChange={e => setNote(e.target.value)} /></Field>
      <Inline><Button variant="primary" disabled={busy || !valid || !dimensions.every(key => scores[key])}
        onClick={() => submit("seal_review", { blind_id: id, scores, novelty, recognized, note, failures, elapsed_s: elapsed(start.current) })}>
        封存本片评分</Button></Inline>
    </Stack></Card>
  </div>;
}

export function Pair({ item, busy, submit }: Props & { item: Extract<MvBlindItem, { stage: "pair" }> }) {
  const player = useRef<HTMLVideoElement>(null), start = useRef(Date.now());
  const [phase, setPhase] = useState<"first" | "pause" | "second" | "vote">("first");
  const [recognized, recognize] = useState(false);
  const first = item.first_side === "left" ? "左" : "右", second = first === "左" ? "右" : "左";
  const which = phase === "first" ? first : second;
  return <Section title={"第 " + item.number + " / " + item.total + " 对"} description={"先看" + first + "片，再看" + second + "片。每 5 对建议休息。"}>
    {phase === "vote" ? <Card><Stack>
      <strong>哪一支更值得再看？</strong>
      <Checkbox label="我认出了其中的片子" checked={recognized} onCheckedChange={recognize} />
      <Inline>{["left", "right", "tie", "both_bad", "skip"].map((choice, i) =>
        <Button key={choice} disabled={busy} onClick={() => submit("seal_pair", { pair_id: item.pair_id, choice,
          elapsed_s: elapsed(start.current), recognized })}>{["左胜", "右胜", "难分", "两者都差", "跳过"][i]}</Button>)}</Inline>
      <p className="ds-hint">投票即封存。跳过不计入胜负，将尽可能另配对手。</p>
    </Stack></Card> : phase === "pause" ? <div className="mv-break">
      <Button onClick={() => setPhase("second")}>准备看{second}片</Button></div> :
      <Stack><strong>{which}片 · {phase === "first" ? "先播" : "后播"}</strong>
        <Film key={phase} player={player} label={which + "片"} handle={phase === "first" ? item.first : item.second}
          end={() => setPhase(phase === "first" ? "pause" : "vote")} /></Stack>}
  </Section>;
}
