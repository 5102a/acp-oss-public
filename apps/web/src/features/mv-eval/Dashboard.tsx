import React, { useRef, useState } from "react";
import { MV_FAILURES, type MvDashboard, type MvRanked } from "@acp/contract/video";
import { Alert, Button, Card, Dialog, EmptyState, Field, Inline, Section, Select, Stack, StatusChip,
  Table, Tally, TallyRow, Td, Th, useConfirm, VideoPlayer } from "../../design-system/index.ts";
import { MediaInfoBadge } from "../../MediaInfoBadge.tsx";
import { media, type Submit } from "./Blind.tsx";

const fmt = (x: number | null) => x == null ? "—" : x.toFixed(2);
const ci = (x: number[] | null) => x ? "[" + x.join(", ") + "]" : "区间不可估";
const warnings: Record<string, string> = {
  disconnected: "对局未连通，暂不提供全局排名", all_ties: "全部平局，名次和区间不可估",
  few_opponents: "有效对手不足，需补测", missing_cost: "缺价样本不入前沿", missing_time: "缺耗时样本不入前沿",
  degenerate: "模拟分布退化，部分区间不可估", non_convergence: "拟合未收敛，暂不排名",
  below_threshold: "本批本人评分均低于 75 分",
};
const decisions: Record<string, string> = { rework: "返工", reject: "拒绝", approve: "标为可交付" };
type Snapshot = MvDashboard["snapshot"];
type Open = (row: MvRanked, ms?: number) => void;

function Frontier({ snapshot, open }: { snapshot: Snapshot; open: Open }) {
  const rows = snapshot.rows.filter(p => p.frontier);
  const max = Math.max(1, ...rows.map(p => p.cost!)), wall = Math.max(1, ...rows.map(p => p.wall_s!));
  if (!rows.length) return <EmptyState title="暂无可比较的成本与耗时" hint="缺失值不会按零计入前沿。" />;
  return <Card>
    <svg className="mv-chart" viewBox="0 0 600 320" role="group" aria-label="成本与本人评分，数据详见下表">
      {[0,25,50,75,100].map(t => <g key={t}>
        <path d={"M 55 " + (270 - t * 2.2) + " h 505"} stroke="var(--c-line)" />
        <text x="40" y={275 - t * 2.2} textAnchor="end">{t}</text>
        <text x={55 + t * 5.05} y="297" textAnchor="middle">{fmt(max * t / 100)}</text>
      </g>)}
      <text x="16" y="19">本人 H</text><text x="545" y="318" textAnchor="end">成本 / {snapshot.currency}</text>
      {rows.map(p => {
        const r = 16 * Math.sqrt(p.wall_s! / wall), x = 55 + 505 * p.cost! / max, y = 270 - p.H * 2.2;
        const label = p.direction_id + " · H " + fmt(p.H) + " · " + fmt(p.cost) + " " + snapshot.currency + " · " + p.wall_s + " 秒";
        const square = r * Math.sqrt(Math.PI) / 2, triangle = r * Math.sqrt(Math.PI / Math.sqrt(3));
        return <g key={p.sample_id} transform={"translate(" + x + "," + y + ")"} role="button" tabIndex={0}
          aria-label={label} onClick={() => open(p)} onKeyDown={e => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(p); }
          }}><title>{label}</title>
          <circle r={Math.max(12, r + 9)} fill="transparent" />
          <g fill="var(--c-accent)">
            {p.mode === "A" ? <circle r={r} /> : p.mode === "B" ?
              <rect x={-square} y={-square} width={square * 2} height={square * 2} /> :
              <polygon points={[[0, -triangle * 1.155], [-triangle, triangle * .577], [triangle, triangle * .577]].join(" ")} />}
          </g>
          {!p.frontier!.d2.length && <circle r={r * 1.6 + 3} fill="none" stroke="var(--c-text)" strokeDasharray="4 3" />}
          {!p.frontier!.d3.length && <circle r={r * 1.6 + 7} fill="none" stroke="var(--c-run)" strokeWidth={2} />}
          <text x={0} y={-r * 1.6 - 10} textAnchor="middle">{p.direction_id}</text>
        </g>;
      })}
    </svg>
    <p className="ds-hint">圆 A · 方 B · 三角 C · 面积表示墙钟耗时 · 虚圈 2D 前沿 · 实圈 3D 前沿。重叠点可从下表打开。</p>
  </Card>;
}

function Timecodes({ row, open }: { row: MvRanked; open: Open }) {
  return <Inline>{row.failures.map((f, i) => <Button key={i} size="sm" onClick={() => open(row, f.start_ms)}>
    {MV_FAILURES[f.id][0]} · {f.start_ms / 1000}–{f.end_ms / 1000} 秒</Button>)}</Inline>;
}

export function Dashboard({ data, submit, busy, choose }: { data: MvDashboard; submit: Submit; busy: boolean; choose: (id: string) => void }) {
  const { snapshot: snap, history } = data, { counts, rows, exceptions } = snap;
  const [focus, setFocus] = useState<{ row: MvRanked; ms: number }>();
  const player = useRef<HTMLVideoElement>(null);
  const open: Open = (row, ms = 0) => {
    if (focus?.row === row && player.current) player.current.currentTime = ms / 1000;
    setFocus({ row, ms });
  };
  const confirm = useConfirm();
  function sign(row: Snapshot["exceptions"][number] | MvRanked) {
    const state = data.decisions.find(d => d.sample_id === row.sample_id);
    if (!state?.current) return <StatusChip>历史修订</StatusChip>;
    if (state.decision) return <StatusChip>已签署 · {decisions[state.decision]}</StatusChip>;
    const blocked = !("blocked" in row) || row.blocked || snap.synthetic;
    return <Inline>{Object.entries(decisions).map(([decision, name]) =>
      <Button key={decision} size="sm" disabled={busy || (decision === "approve" && blocked)} onClick={async () => {
        const ok = await confirm({ title: name + " · " + row.direction_id,
          message: <Stack><span>{row.direction} · {row.sample_id}</span><code className="mv-digest">{row.artifact_sha256}</code>
            <span>只签署这个修订，签署后不可修改。不会触发发布或付费。</span></Stack>, confirmLabel: "本人签署" });
        if (ok) submit("record_owner_decision", { snapshot_id: snap.snapshot_id, sample_id: row.sample_id,
          artifact_sha256: row.artifact_sha256, decision });
      }}>{name}</Button>)}{blocked && <span className="ds-hint">{snap.synthetic ? "合成样例" : "存在阻断项"}</span>}</Inline>;
  }
  const active = focus?.row;
  return <Stack>
    <Inline justify="between">
      <TallyRow><Tally label="待补证" count={counts.pending} /><Tally label="整片退回" count={counts.returned} />
        <Tally label="局部返工" count={counts.rework} /><Tally label="进入正式榜" count={rows.length} /></TallyRow>
      {history.length > 1 && <Field label="历史快照"><Select value={snap.snapshot_id} onValueChange={choose} disabled={busy}>
        {history.map(id => <option key={id} value={id}>{id}</option>)}</Select></Field>}
    </Inline>
    <p className="ds-hint">{snap.synthetic ? "合成演示 · " : ""}{snap.segment_id} · {snap.protocol_version} · {snap.calibration_version} · {snap.snapshot_id}</p>
    {exceptions.map(row => <Card key={row.sample_id}><Inline justify="between"><strong>{row.direction_id} {row.direction}</strong>
      <StatusChip tone="stall">{row.action === "hold" ? "待补证" : ["whole_mv_fail", "whole_fail"].includes(row.action) ? "整片退回" : "局部返工"}</StatusChip></Inline>
      {row.events.map(e => <p key={e.id}>{e.check_id} · {e.code} · {e.start_ms}–{e.end_ms} 毫秒 · {e.asset_id}</p>)}
      {row.failures.map(f => <p key={f.id}>{MV_FAILURES[f.id][0]} · {f.start_ms}–{f.end_ms} 毫秒</p>)}
      {row.attribution.map((a, i) => <p key={i}>{a.ref} · {a.action}</p>)}{sign(row)}</Card>)}
    {snap.warnings.length > 0 && <Alert tone="warn">{snap.warnings.map(w => warnings[w] ?? w).join("。")}</Alert>}
    <div className="mv-columns">
      <Section title="成本与本人评分"><Frontier snapshot={snap} open={open} /></Section>
      <Section title="分歧最大的 3 支" description="按本人 H 与预测 Qcal 的绝对差排序">
        <Stack>{snap.disagreements.slice(0, 3).map(d => {
          const row = rows.find(r => r.sample_id === d.sample_id)!;
          return <Card key={row.sample_id}><Inline justify="between">
            <Button onClick={() => open(row)}>{row.direction_id} · 查看</Button><strong>H − Qcal　{fmt(d.delta)}</strong></Inline>
            <p>{row.direction} · 本人 {fmt(row.H)} / 预测 {fmt(row.Qcal)}</p>
            <Timecodes row={row} open={open} /></Card>;
        })}{!snap.disagreements.length && <EmptyState title="尚无可比较的评分" />}</Stack>
      </Section>
    </div>
    <Section title="十方向汇总" description="给定赛程与模型的近似 95% 区间 · 2,000 次模拟。相差 5 分以内或区间重叠，近似并列，待复做。">
      <Table aria-label="已封卷正式榜"><thead><tr>{["方向", "模式 / 模型", "L0", "本人 H", "离线 Q", "预测 Qcal", "BT · 区间", "秩 · 区间",
        "成本 " + snap.currency, "耗时 s", "前沿", "本片标签", "首通 / 尝试", "下一步"].map(h => <Th key={h}>{h}</Th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.sample_id}>
          <Td><Button size="sm" onClick={() => open(row)}>{row.direction_id}</Button> {row.direction}</Td>
          <Td>{row.mode} / {row.models.map(m => m.id + " " + m.version).join(" · ")}</Td>
          <Td>通过</Td><Td numeric>{fmt(row.H)}</Td><Td numeric>{fmt(row.Q)}</Td><Td numeric>{fmt(row.Qcal)}</Td>
          <Td>{fmt(row.bt.score)} {ci(row.bt.ci95)}</Td><Td>{row.bt.rank ?? "—"} {ci(row.bt.rank_ci95)}</Td>
          <Td numeric>{fmt(row.cost)}</Td><Td numeric>{fmt(row.wall_s)}</Td>
          <Td>{!row.frontier ? "—" : [!row.frontier.d2.length && "2D", !row.frontier.d3.length && "3D"].filter(Boolean).join(" / ") || "被支配"}</Td>
          <Td>{row.failures.map(f => MV_FAILURES[f.id][0]).join("、") || "无"}</Td>
          <Td>{row.first_pass ? "是" : "否"} / {row.attempts.length}</Td>
          <Td>{row.blocked ? "处理阻断项" : row.H >= 75 && row.W >= 4 ? "保留复做" : "复核短板"}</Td>
        </tr>)}
        {exceptions.map(row => <tr key={row.sample_id}>
          <Td>{row.direction_id} {row.direction}</Td>
          <Td>{row.mode} / {row.models.map(m => m.id + " " + m.version).join(" · ")}</Td>
          <Td>{row.action === "hold" ? "待补证" : "未通过"}</Td>
          <Td colSpan={10}>—</Td><Td>{row.action === "hold" ? "补证" : "修复后重验"}</Td>
        </tr>)}</tbody></Table>
    </Section>
    <Dialog open={!!active} title={active?.direction ?? "复核"} onClose={() => setFocus(undefined)} size="large">
      {active && <Stack>
        <VideoPlayer ref={player} src={media(active.preview_id)} preload="metadata" aria-label={active.direction}
          onLoadedMetadata={e => { e.currentTarget.currentTime = (focus?.ms ?? 0) / 1000; }} />
        <MediaInfoBadge kind="video" staticInfo={{ kind: "video", width: 1920, height: 1080, aspect: "16:9",
          model: { label: active.models.map(m => m.id + " " + m.version).join(" / ") } }} />
        <Timecodes row={active} open={open} />
        <p>修订 {active.attempt} · 上一版 {active.prior_sample_id ?? "无"} · 有效对手 {active.opponents} {active.overtime && "· 首评超过 120 秒"}</p>
        {active.attribution.map((a, i) => <p key={i}>{a.ref} · {a.action}</p>)}
        <details><summary>原子分与历次投入</summary>
          <p>{active.atoms.map(a => a.id + " " + fmt(a.normalized_0_100)).join(" · ")}</p>
          {active.attempts.map(a => <p key={a.id}>{a.id} · {a.l0} · 生成 {fmt(a.generation)} / 渲染 {fmt(a.render)} / 交付 {fmt(a.delivery)} / 其他 {fmt(a.other)}</p>)}
        </details>
        {sign(active)}
      </Stack>}
    </Dialog>
  </Stack>;
}
