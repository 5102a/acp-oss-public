import { UiIcon, UI_ICON_NAMES } from "../../UiIcon.tsx";
import React, { useEffect, useRef, useState } from "react";
import {
  StateGlyph, InfoGlyph, WarnGlyph, LockGlyph, StatusIllustration, DetailDisclosure, Pagination, ListDisplayMenu, SkinMenu, useSkin,
  FormPopover, QuickSelect, Stack, Inline, Toolbar, FormGrid, CardGrid, CardFooter, FormSection, ContentCard, ActionBar, DescriptionList, Timeline, TimelineTrack, TimelineRange, TimelineRuler,
  Alert, AudioPlayer, Button, Card, Checkbox, CopyText, Dialog, Disc, Drawer, DrawerSection, EmptyState, Field, Groove, HumanOnly, IconButton, Input,
  Loading, MediaFrame, MediaInfoLine, Menu, Page, PageHeader, Paper, PaperRows, Radio, RadioGroup, Rail, RailGroup, RailItem, Section, Select, Skeleton,
  ScoreMeter, StatusChip, Steps, Switch, Table, Tabs, Tally, TallyRow, Td, Textarea, Th, ToggleTag, Tooltip, Turntable, VideoPlayer,
  useConfirm, useToast, STATE_LABELS, PipelineView, PipelineJobs,
  type PipelineViewStage,
  type ButtonVariant, type ChipTone, type GrooveStage, type StateTone,
} from "../../design-system/index.ts";

export const GALLERY_GROUPS = [
  { id: "composition", title: "信息列表、操作栏与时间轴", components: "QuickSelect FormPopover Stack Inline Toolbar FormGrid CardGrid CardFooter FormSection ContentCard DescriptionList ActionBar Timeline TimelineTrack TimelineRange TimelineRuler 原子布局 通用组合 筛选 表单 刻度 轨道" },
  { id: "icons", title: "图标库", components: "UiIcon Lucide 原子图标 文字图标 彩色状态图标 " + UI_ICON_NAMES.join(" ") },
  { id: "illustrations", title: "插图库", components: "StatusIllustration EmptyState Loading 空态 错误 加载 插图" },
  {
    "id": "tokens",
    "title": "颜色",
    "components": "语义令牌 Surface Text Border Accent SkinMenu 皮肤 深色 浅色 跟随系统 外观"
  },
  {
    "id": "type",
    "title": "字体与形态",
    "components": "Typography 字号 字体 阴影 圆角"
  },
  { id: "spacing", title: "边距与留白", components: "Spacing Margin Padding Gap 内边距 外边距 间隔 盒模型" },
  { id: "containers", title: "容器与分区", components: "Page PageHeader Section Container 边界 全宽 表面 层级" },
  { id: "layout", title: "布局与卡片网格", components: "Layout Grid Flex 自适应 密度 同排等高 16:9 对齐 换行 滚动" },
  { id: "interaction", title: "交互规则", components: "Interaction Hover Active Focus Disabled Busy Selected 频率 更多 遮罩 键盘 动效" },
  {
    "id": "buttons",
    "title": "按钮",
    "components": "Button IconButton HumanOnly"
  },
  {
    "id": "navigation",
    "title": "状态标签、标签与页签",
    "components": "StatusChip ToggleTag Tabs Steps ScoreMeter"
  },
  {
    "id": "cards",
    "title": "卡片",
    "components": "Card sleeve row block selected"
  },
  {
    "id": "forms",
    "title": "表单",
    "components": "Field Input Textarea Select Checkbox Radio RadioGroup Switch"
  },
  {
    "id": "overlays",
    "title": "抽屉、对话框、提示",
    "components": "Drawer DrawerSection Dialog DetailDisclosure Confirm Toast Alert 弹窗 遮罩"
  },
  {
    "id": "feedback",
    "title": "空状态、加载与唱片",
    "components": "EmptyState Loading Skeleton Disc ToneGlyph StateGlyph InfoGlyph WarnGlyph LockGlyph 状态图标"
  },
  {
    "id": "players",
    "title": "媒体播放",
    "components": "AudioPlayer VideoPlayer 播放器"
  },
  {
    "id": "data",
    "title": "表格、菜单、提示条、沟槽",
    "components": "Table Th Td Menu Tooltip Groove Pagination ListDisplayMenu"
  },
  {
    "id": "pipeline",
    "title": "流水线（CI 式）",
    "components": "PipelineView PipelineJobs JobGlyph"
  },
  {
    "id": "media",
    "title": "作品框、唱机、导航轨、复制与发行单",
    "components": "MediaFrame Turntable Rail RailGroup RailItem MediaInfoLine CopyText Paper PaperRows Page PageHeader Section Tally TallyRow"
  }
] as const;

export function galleryGroupMatches(group: { id: string; title: string; components: string }, query: string, category = "all"): boolean {
  return (category === "all" || group.id === category) && `${group.title} ${group.components}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

const job = (id: string, label: string, state: PipelineViewStage["jobs"][number]["state"], detail: string, extra: Partial<PipelineViewStage["jobs"][number]> = {}): PipelineViewStage["jobs"][number] => ({
  id, label, state, detail, owner: state === "waiting_user" ? "user" : "agent", started_at: null, finished_at: null, attempt: null,
  retryable: false, recoverable: false, action: null, evidence: [], ...extra,
});
const counts = (jobs: PipelineViewStage["jobs"]) => ({
  passed: jobs.filter(j => j.state === "passed").length, failed: jobs.filter(j => j.state === "failed" || j.state === "blocked").length,
  running: jobs.filter(j => j.state === "running" || j.state === "queued").length, waiting_user: jobs.filter(j => j.state === "waiting_user").length,
  skipped: jobs.filter(j => j.state === "skipped").length, total: jobs.length,
});
const stage = (id: string, label: string, state: PipelineViewStage["state"], jobs: PipelineViewStage["jobs"]): PipelineViewStage => ({ id, label, state, jobs, counts: counts(jobs) });
/** A sample song pipeline: mastering passed, the release precheck failed on two checks, the user's button waiting. */
const PIPELINE_SAMPLE: PipelineViewStage[] = [
  stage("mastering", "母带合成", "done", [
    job("mix", "混音与母带", "passed", "立体声 44.1 kHz", { started_at: "2026-10-27T10:00:00Z", finished_at: "2026-10-27T10:01:12Z" }),
    job("loudness", "响度 −16 LUFS", "passed", "测得 −16.2 LUFS"), job("true_peak", "真峰 ≤ −1 dBTP", "passed", "测得 −1.3 dBTP"),
  ]),
  stage("model_listening", "听审", "done", [
    job("asr", "本机发音识别", "passed", "读音匹配 94%", { attempt: { n: 1, max: 3 } }),
    job("gemini", "Gemini 听审", "skipped", "模型听审默认关闭"), job("qwen", "Qwen 听审", "skipped", "模型听审默认关闭"),
  ]),
  stage("release_package", "发行打包", "blocked", [
    job("cover", "封面 3000px", "passed", "3000×3000 JPEG"),
    job("preflight.yue2_license", "YuE2 许可", "failed", "许可已提交，等你在页面确认", { retryable: true, recoverable: true,
      action: { kind: "agent_command", label: "确认后重新预检", command: "acp music-release prepare --song song_x" } }),
  ]),
  stage("release_authorized", "授权发行", "waiting_user", [
    job("authorize", "你授权发行", "waiting_user", "发行包预检通过后由你点", { owner: "user", action: { kind: "user_button", label: "授权发行" } }),
  ]),
];

/** The surface tokens, text tokens and states shown as swatches. */
const SWATCHES: ReadonlyArray<readonly [string, string]> = [
  ["--c-surface-0", "页面底"], ["--c-surface-1", "外壳、抽屉底"], ["--c-surface-2", "卡片、行、块"], ["--c-surface-3", "悬停、浮层、选中"], ["--c-surface-sunk", "输入框、计数井"],
  ["--c-text", "正文"], ["--c-text-2", "次要"], ["--c-text-3", "说明"], ["--c-border", "边框"], ["--c-border-soft", "软边框"],
  ["--c-accent", "主操作、焦点环"], ["--c-state-decide", "等你"], ["--c-state-run", "进行中"], ["--c-state-stall", "可能停滞"], ["--c-state-done", "已完成"], ["--c-state-fail", "失败"],
];

const TYPE_SCALE: ReadonlyArray<readonly [string, string, string]> = [
  ["--c-fs-display 44", "var(--c-fs-display)", "kai"], ["--c-fs-h1 34", "var(--c-fs-h1)", "kai"], ["--c-fs-h2 25", "var(--c-fs-h2)", "kai"],
  ["--c-fs-h3 21", "var(--c-fs-h3)", "kai"], ["--c-fs-h4 17", "var(--c-fs-h4)", "kai"], ["--c-fs-body 14", "var(--c-fs-body)", "sans"],
  ["--c-fs-small 12.5", "var(--c-fs-small)", "sans"], ["--c-fs-micro 11", "var(--c-fs-micro)", "sans"], ["--c-fs-num-lg 25", "var(--c-fs-num-lg)", "num"],
];

const SPACING = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 20, 24, 28] as const;
const STATES: readonly StateTone[] = ["decide", "run", "stall", "done", "fail"];
const BUTTON_VARIANTS: readonly ButtonVariant[] = ["default", "primary", "ivory", "quiet", "danger"];
const GROOVES: ReadonlyArray<readonly [string, GrooveStage[]]> = [
  ["进行中", [{ label: "创作预检", state: "done" }, { label: "渲染", state: "done" }, { label: "后期", state: "run" }, { label: "模型听审", state: "pending" }, { label: "你来听", state: "pending" }]],
  ["可能停滞", [{ label: "创作预检", state: "done" }, { label: "渲染", state: "stall" }, { label: "后期", state: "pending" }, { label: "模型听审", state: "pending" }]],
  ["全部完成", [{ label: "创作预检", state: "done" }, { label: "渲染", state: "done" }, { label: "后期", state: "done" }, { label: "你来听", state: "done" }]],
];

function Demo({ title, note, children, className }: { title: string; note?: string; children: React.ReactNode; className?: string }): JSX.Element {
  return (
    <div className="ds-gal-cell">
      <p className="ds-gal-label">{title}</p>
      {note && <p className="ds-gal-note">{note}</p>}
      <div className={className ?? "ds-gal-row"}>{children}</div>
    </div>
  );
}

function SpacingDemos(): JSX.Element {
  const [margin, setMargin] = useState("--c-s-8");
  const [padding, setPadding] = useState("--c-pad-page");
  const [gap, setGap] = useState("--c-action-gap");
  const options = ["--c-s-0", "--c-s-4", "--c-s-8", "--c-s-12"];
  return <div className="ds-gal-grid is-wide">
    <Demo title="盒模型 · 可调整" className="ds-gal-col" note="外圈表示 margin，边界内表示 padding；四边使用同一个值。">
      <div className="ds-gal-row">
        <Field label="外边距 margin"><Select value={margin} onValueChange={setMargin}>{options.map(token => <option key={token}>{token}</option>)}</Select></Field>
        <Field label="内边距 padding"><Select value={padding} onValueChange={setPadding}>{["--c-pad-page", "--c-pad-card", ...options].map(token => <option key={token}>{token}</option>)}</Select></Field>
      </div>
      <div className="ds-gal-box-margin" data-testid="box-model-demo"><div className="ds-gal-box-border" style={{ margin: 'var(' + margin + ')', padding: 'var(' + padding + ')' }}><div className="ds-gal-box-content">内容区域<p className="ds-gal-note">margin: {margin} · padding: {padding}</p></div></div></div>
    </Demo>
    <Demo title="组内间隔 gap" className="ds-gal-col" note="不额外增加首尾边距，操作区内容过长时换行。">
      <Field label="元素间隔 gap"><Select value={gap} onValueChange={setGap}>{["--c-action-gap", "--c-heading-gap", "--c-gap-card", ...options].map(token => <option key={token}>{token}</option>)}</Select></Field>
      <div className="ds-gal-row ds-gal-gap-demo" style={{ gap: 'var(' + gap + ')' }}><Button>预览</Button><Button>筛选</Button><Button>导出当前列表</Button></div>
      <p className="ds-gal-note">页面 --c-pad-page · 容器 --c-pad-card · 字段 --c-field-gap · 卡片 --c-list-gap · 分区 --c-gap-group</p>
    </Demo>
    <Demo title="间距刻度" className="ds-gal-col"><div className="ds-gal-scale">{SPACING.map(step => <div key={step}><span className="ds-gal-label">--c-s-{step}</span><span className="ds-gal-bar" style={{ width: 'var(--c-s-' + step + ')' }} /></div>)}</div></Demo>
  </div>;
}

function LayoutDemos(): JSX.Element {
  const [mode, setMode] = useState("grid");
  const [long, setLong] = useState(true);
  return <div className="ds-gal-col">
    <div className="ds-gal-row"><Tabs aria-label="布局示例" value={mode} onChange={setMode} items={[{ value: "grid", label: "卡片网格" }, { value: "rows", label: "列表行" }]} /><Switch label="显示长内容" checked={long} onCheckedChange={setLong} /><ListDisplayMenu /></div>
    <div data-testid="layout-demo" className={'ds-gal-layout-grid' + (mode === 'rows' ? ' is-rows' : '')}>
      {Array.from({ length: 6 }, (_, index) => <Card key={index} variant={mode === 'rows' ? 'row' : 'sleeve'}>
        <h3>作品 {index + 1}{index === 1 && long ? ' · 带有更长标题的现场版本与制作记录' : ''}</h3>
        <p>{index === 1 && long ? '这是一段较长说明，用来观察内容换行后同排卡片如何保持等高。容器高度由真实内容决定，不截断主要信息，不以固定高度撑出空白。' : '主要信息直接展示，内容保持顶对齐。'}</p>
        <div className="ds-gal-row ds-gal-card-actions"><DetailDisclosure label="查看"><p>作品 {index + 1} 的只读详情。关闭后返回当前列表。</p></DetailDisclosure><Menu label="更多" items={[{ key: 'compact', label: '收起长内容', onSelect: () => setLong(false) }]} /></div>
      </Card>)}
    </div>
    <p className="ds-hint">网格按 --c-list-card-min 自动分列，gap 使用 --c-list-gap；三档密度全站同步。16:9 是卡片组织参考，内容随需增高，媒体保持原比例；少量卡片保留空轨道。</p>
  </div>;
}

function InteractionDemos(): JSX.Element {
  const [selected, setSelected] = useState(false);
  const [count, setCount] = useState(0);
  const [state, setState] = useState("默认");
  return <Demo title="状态与操作层级" className="ds-gal-col" note="移动鼠标、按住按钮或用 Tab 聚焦，观察当前皮肤的真实反馈。">
    <div className="ds-gal-row"><Button variant="primary" onMouseEnter={() => setState('悬停')} onMouseLeave={() => setState('默认')} onFocus={() => setState('焦点')} onBlur={() => setState('默认')} onPointerDown={() => setState('按下')} onPointerUp={() => setState('悬停')} onClick={() => setCount(value => value + 1)}>高频操作演示</Button><ToggleTag pressed={selected} onPressedChange={setSelected}>选中状态</ToggleTag><Button disabled title="示例：没有可用内容">禁用</Button><BusyDemo /></div>
    <p role="status">当前反馈：{state} · 已操作 {count} 次 · {selected ? '已选中' : '未选中'}</p>
    <Menu label="低频操作" items={[{ key: 'reset', label: '重置本地演示', onSelect: () => { setCount(0); setSelected(false); } }]} />
    <p className="ds-gal-note">焦点 --c-focus-ring；悬停 --c-hover-veil；按下 --c-press-veil；禁用 --c-op-disabled；过渡 --c-dur-fast / --c-ease。</p>
  </Demo>;
}

function BusyDemo(): JSX.Element {
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return <Button variant="primary" busy={busy} icon="send" onClick={() => { setBusy(true); timer.current = setTimeout(() => setBusy(false), 2500); }}>{busy ? "正在提交…" : "点我进入忙碌态"}</Button>;
}

function MediaDemo({ kind }: { kind: "audio" | "video" }): JSX.Element {
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!file) { setUrl(""); return; }
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return <Demo title={kind === "audio" ? "AudioPlayer" : "VideoPlayer"} className="ds-gal-col">
    <label>选择本地{kind === "audio" ? "音频" : "视频"}<input type="file" accept={`${kind}/*`} onChange={event => setFile(event.target.files?.[0] ?? null)} /></label>
    {url && (kind === "audio" ? <AudioPlayer src={url} aria-label="音频示例" /> : <VideoPlayer src={url} aria-label="视频示例" />)}
  </Demo>;
}

function InteractiveDemos(): JSX.Element {
  const toast = useToast();
  const confirm = useConfirm();
  const [drawer, setDrawer] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [answer, setAnswer] = useState("尚未确认");
  return (
    <Demo title="真实交互（点开看）" note="查看抽屉可点Mask关闭；表单弹窗禁止Mask关闭。确认仅演示本地返回值。">
      <Button onClick={() => setDrawer(true)}>打开抽屉</Button>
      <Button onClick={() => setDialog(true)}>打开对话框</Button>
      <DetailDisclosure label="打开只读详情"><p>这是只读详情，点击Mask可以关闭。</p></DetailDisclosure>
      <Button variant="danger" onClick={() => { void confirm({ title: "确定删除这首歌吗？", message: "删除后可在回收站找回 30 天。", confirmLabel: "删除", tone: "danger" }).then((ok) => setAnswer(ok ? "你点了删除" : "你取消了")); }}>确认（danger）</Button>
      <Button onClick={() => { void confirm({ title: "仍要定稿吗？", message: "还有 2 段没有听过，定稿后会进入发行准备。", confirmLabel: "确认定稿" }).then((ok) => setAnswer(ok ? "你确认了定稿" : "你取消了")); }}>确认（软确认）</Button>
      <span className="ds-gal-note">{answer}</span>
      <Button size="sm" onClick={() => toast.info("已记下这件事")}>Toast 信息</Button>
      <Button size="sm" onClick={() => toast.ok("已保存")}>Toast 成功</Button>
      <Button size="sm" onClick={() => toast.warn("余额偏低，下一轮渲染可能放不下")}>Toast 警告</Button>
      <Button size="sm" variant="danger" onClick={() => toast.error("渲染没有提交成功：网络中断")}>Toast 错误（不自动消失）</Button>
      <Drawer open={drawer} onClose={() => setDrawer(false)} title="歌曲详情" footer={<DrawerFoot onClose={() => setDrawer(false)} />}>
        <DrawerSection title="基本信息" aside="第 2 版"><p>抽屉里各节用虚线分隔，焦点在打开时落在第一个可交互元素上。</p></DrawerSection>
        <DrawerSection title="歌词"><Textarea aria-label="歌词" readOnly defaultValue={"晚风吹过旧站台\n灯一盏一盏亮起来"} /></DrawerSection>
      </Drawer>
      <Dialog open={dialog} closeOnOverlay={false} closeOnEscape={false} onClose={() => setDialog(false)} title="新建项目" description="给这个项目取个名字，之后可以改。" footer={<><Button onClick={() => setDialog(false)}>取消</Button><Button variant="primary" onClick={() => { setDialog(false); toast.ok("项目已创建"); }}>创建</Button></>}>
        <Field label="项目名称" hint="最多 40 个字"><Input placeholder="例如：夏夜单曲" /></Field>
      </Dialog>
    </Demo>
  );
}

function DrawerFoot({ onClose }: { onClose: () => void }): JSX.Element {
  return (
    <div className="ds-gal-row">
      <HumanOnly />
      <Button className="ds-gal-spacer" variant="quiet" onClick={onClose}>稍后再说</Button>
      <Button variant="primary">确认定稿</Button>
    </div>
  );
}

function PaginationDemo(): JSX.Element {
  const [page, setPage] = useState(1);
  return <><p className="ds-gal-note">本地示例，第 {page} 组；切换仅改变示例页码。</p><Pagination page={page} pages={4} setPage={setPage} label="组件库分页示例" /></>;
}

function FoundationGallery(): JSX.Element {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [iconQuery, setIconQuery] = useState("");
  const visible = (id: string) => GALLERY_GROUPS.some(group => group.id === id && galleryGroupMatches(group, query, category));
  const matchCount = GALLERY_GROUPS.filter(group => galleryGroupMatches(group, query, category)).length;
  const [view, setView] = useState("pipeline");
  const [step, setStep] = useState("brief");
  const [reasons, setReasons] = useState<Record<string, boolean>>({ 节奏: true, 旋律: false, 咬字: false });
  const [playing, setPlaying] = useState(true);
  return (
    <div className="ds-gal" data-testid="design-gallery">
      <div className="ds-gal-controls">
        <Field label="搜索组件" hint="支持规范、布局、交互和中英文组件名"><Input placeholder="例如：边距、布局、Button、交互" value={query} onChange={event => setQuery(event.target.value)} /></Field>
        <Tabs aria-label="组件分类" value={category} onChange={setCategory} items={[{ value: 'all', label: '全部组件' }, ...GALLERY_GROUPS.map(group => ({ value: group.id, label: group.title }))]} />
        <p className="ds-hint" role="status">显示 {matchCount} / {GALLERY_GROUPS.length} 个分类。面板覆盖视觉规范、间距、容器、布局、交互和ACP真实共享组件，皮肤和列表显示调整全站浏览偏好，其余操作仅影响本地示例；悬停、点击和键盘聚焦可查看交互状态。</p>
        <details><summary>组件索引与迁移说明</summary><div className="ds-gal-index">{GALLERY_GROUPS.map(group => <Button key={group.id} size="sm" variant="quiet" onClick={() => { setCategory(group.id); setQuery(''); }} title={group.components}>{group.title}<span className="ds-gal-note">{group.components}</span></Button>)}</div><p className="ds-hint">页面复用组件的variant、size和tone；皮肤统一管理外观，业务数据与事件保持在原模块。纯逻辑hook与工具不另造视觉示例。</p></details>
      </div>
      {matchCount === 0 && <EmptyState title="没有匹配的组件" hint="试试中文分类或英文组件名。" action={<Button onClick={() => { setQuery(''); setCategory('all'); }}>显示全部组件</Button>} />}

      <Section data-gallery-group="composition" hidden={!visible("composition")} title="信息列表、操作栏与时间轴" description="通用组件只处理排列和交互；阶段、费用、帧率与提交规则由业务模块提供">
        <div className="ds-gal-grid is-wide">
          <Demo title="键值信息对齐" className="ds-gal-col"><DescriptionList rows={[["版本", "第 3 版"], ["说明", "长说明在数值列内换行，标签与内容保持顶对齐，不挤压相邻信息。"], ["费用", "暂无估算，以实际回执为准"]]} /></Demo>
          <Demo title="底部操作排列" className="ds-gal-col"><ActionBar leading={<Button>返回上一步</Button>} status="草稿已保留"><Button>稍后再说</Button><Button variant="primary">继续编辑</Button></ActionBar></Demo>
        </div>
        <LayoutCompositionPreview />
        <Timeline label="通用时间轴示例" minUnits={48}>
          <TimelineTrack className="ds-gal-time-track" aria-label="画面轨道"><TimelineRange left={0} width={30} className="ds-gal-time-item">片段一 · 开场</TimelineRange><TimelineRange left={32} width={34} className="ds-gal-time-item">片段二 · 主要内容</TimelineRange><TimelineRange left={68} width={32} className="ds-gal-time-item">片段三 · 结束</TimelineRange></TimelineTrack>
          <TimelineTrack className="ds-gal-time-track" aria-label="声音轨道"><TimelineRange left={0} width={100} className="ds-gal-time-item">完整音轨 · 业务模块决定时间单位和范围</TimelineRange></TimelineTrack>
          <TimelineRuler ticks={[{id:0,left:0,label:"0:00"},{id:1,left:25,label:"0:15"},{id:2,left:50,label:"0:30"},{id:3,left:75,label:"0:45"},{id:4,left:100,label:"1:00"}]} />
        </Timeline>
      </Section>

      <Section data-gallery-group="icons" hidden={!visible("icons")} title="图标库" description="项目全部可用的 Lucide 原子图标；复制组件写法即可复用，颜色继承当前皮肤">
        <Field label="搜索图标" hint={UI_ICON_NAMES.length + ' 个项目图标；支持英文名称'}><Input value={iconQuery} onChange={event => setIconQuery(event.target.value)} placeholder="例如：image、arrow、copy" /></Field>
        <div className="ds-gal-icon-grid" style={{ "--ds-icon-name-ch": Math.max(...UI_ICON_NAMES.map(name => name.length)) } as React.CSSProperties}>{UI_ICON_NAMES.filter(name => name.toLowerCase().includes(iconQuery.trim().toLowerCase())).map(name => <div className="ds-gal-icon-cell" key={name}><UiIcon name={name} size={24} /><CopyText text={'<UiIcon name="' + name + '" />'}>{name}</CopyText></div>)}</div>
        <Demo title="状态与彩色语义" note="颜色配合文字与形状；加粗、斜体、文字等同样使用上述原子图标。">{STATES.map(tone => <StatusChip key={tone} tone={tone} />)}<InfoGlyph /><WarnGlyph /><LockGlyph /></Demo>
      </Section>
      <Section data-gallery-group="illustrations" hidden={!visible("illustrations")} title="插图库" description="内联中性 SVG 随皮肤换色，插图只辅助表达，不代替状态文字">
        <div className="ds-gal-grid"><Demo title="空态" className="ds-gal-col"><EmptyState title="还没有作品" hint="完成的内容会出现在这里。" /></Demo><Demo title="错误" className="ds-gal-col"><StatusIllustration kind="error" /><Alert tone="danger" title="读取失败">请稍后重试，已有内容保留。</Alert></Demo><Demo title="加载" className="ds-gal-col"><Loading block label="正在读取内容…" /><Skeleton lines={3} /></Demo></div>
        <p className="ds-hint">大块空白区域使用插图；字段错误、提示条等小空间使用紧凑状态图标。</p>
      </Section>

      <Section data-gallery-group="tokens" hidden={!visible("tokens")} title="颜色" description="组件只用语义别名，不写字面颜色">
        <div className="ds-gal-swatches">
          {SWATCHES.map(([name, use]) => (
            <div key={name} className="ds-gal-swatch">
              <div className="ds-gal-chip" style={{ background: `var(${name})` }} />
              <span className="ds-gal-label">{name}</span>
              <span className="ds-gal-note">{use}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section data-gallery-group="type" hidden={!visible("type")} title="字体与形态" description="随当前皮肤统一变化的字体、轮廓和材质">
        <div className="ds-gal-grid is-wide">
          <div className="ds-gal-cell">
            <p className="ds-gal-label">字号刻度</p>
            <div className="ds-gal-scale">
              {TYPE_SCALE.map(([label, size, face]) => (
                <div key={label}>
                  <span className="ds-gal-label">{label}</span>
                  <span className={face === "kai" ? "ds-kai" : face === "num" ? "ds-num" : undefined} style={{ fontSize: size, lineHeight: "var(--c-lh-tight)" }}>{face === "num" ? "0123456789" : "创意平台 Aa"}</span>
                </div>
              ))}
              <div><span className="ds-gal-label">--c-font-mono</span><span className="ds-mono">acp music-workspace auto 7f3a9c</span></div>
            </div>
          </div>
          <Demo title="轮廓与材质" className="ds-gal-col"><Card variant="sleeve">大卡 · sleeve</Card><Card variant="block">小块 · block</Card><Button>控件圆角与表面</Button><p className="ds-gal-note">圆角、边框、阴影与高亮跟随皮肤，使用真实共享组件。</p></Demo>
        </div>
      </Section>

      <Section data-gallery-group="spacing" hidden={!visible("spacing")} title="边距与留白" description="外边距分隔容器，内边距保护内容，gap 组织同组元素">
        <SpacingDemos />
      </Section>
      <Section data-gallery-group="containers" hidden={!visible("containers")} title="容器与分区" description="页面铺满父容器，四边等距；分区和内容共享左右边界">
        <Page className="ds-gal-page-demo" data-testid="container-demo">
          <Section level={3} title="已有作品" description="页面级入口与列表分区" actions={<Button size="sm">新建作品</Button>}>
            <Card variant="block"><p>页面 → 分区 → 内容。容器随文字增长，不预留空详情栏。</p><p className="ds-gal-note">页面内边距 --c-pad-page；卡片内边距 --c-list-padding；分区间距 --c-gap-group。</p></Card>
          </Section>
          <Section level={3} title="容器表面" description="层级通过表面、边界和材质表达" divided>
            <div className="ds-gal-grid">{[0, 1, 2, 3].map(level => <div key={level} className="ds-gal-surface" style={{ background: 'var(--c-surface-' + level + ')' }}>surface-{level}<p className="ds-gal-note">相同留白，表面随皮肤变化</p></div>)}</div>
          </Section>
        </Page>
        <Section level={3} title="独立组件间隔" description="独立边框不能贴合，同组操作使用 gap，纵向内容块保留明确间隔">
          <Page className="ds-gal-page-demo" data-testid="component-gap-demo"><Card>独立内容容器</Card><Card>下一块内容容器</Card><Alert tone="warn">提示组件与内容容器之间同样留白。</Alert></Page>
        </Section>
      </Section>
      <Section data-gallery-group="layout" hidden={!visible("layout")} title="布局与卡片网格" description="按容器自动分列；同排拉伸到最高卡片，不同行自然定高">
        <LayoutDemos />
      </Section>
      <Section data-gallery-group="interaction" hidden={!visible("interaction")} title="交互规则" description="高频操作直接呈现，低频操作收进更多；保持键盘焦点和输入">
        <div className="ds-gal-grid is-wide"><InteractionDemos /><InteractiveDemos /></div>
        <p className="ds-hint">Tab 聚焦，Enter / Space 激活；菜单方向键选择，Esc 关闭最上层。悬停和按下使用共享状态；减少动态效果跟随系统设置。表单错误就地反馈，操作结果用 Alert / Toast。</p>
      </Section>

      <Section data-gallery-group="buttons" hidden={!visible("buttons")} title="按钮" description="形态跟随皮肤；覆盖变体、尺寸、禁用、忙碌与真实按压">
        <div className="ds-gal-grid is-wide">
          <Demo title="变体：常规 / 禁用 / 忙碌" className="ds-gal-col">
            {BUTTON_VARIANTS.map((variant) => (
              <div className="ds-gal-row" key={variant}>
                <Button variant={variant}>{variant}</Button>
                <Button variant={variant} icon="send">带图标</Button>
                <Button variant={variant} disabled title="需要先选一个版本">禁用</Button>
                <Button variant={variant} busy>正在处理…</Button>
              </div>
            ))}
          </Demo>
          <Demo title="尺寸 sm 30 / md 38 / lg 44">
            <Button size="sm" variant="primary">小号</Button><Button variant="primary">常规</Button><Button size="lg" variant="primary">大号</Button>
          </Demo>
          <Demo title="图标按钮 34 / 小号 28" >
            <IconButton aria-label="播放" icon="play" variant="primary" />
            <IconButton aria-label="复制" icon="copy" />
            <IconButton aria-label="更多" icon="more" variant="quiet" />
            <IconButton aria-label="删除" icon="trash" variant="danger" />
            <IconButton aria-label="关闭" icon="x" size="sm" />
            <IconButton aria-label="不可用" icon="download" disabled />
            <IconButton aria-label="处理中" icon="send" busy />
          </Demo>
          <Demo title="忙碌态保持宽度"><BusyDemo /></Demo>
          <Demo title="只供你本人" note="定稿、授权发行、确认 MV 这类按钮旁边标注"><Button variant="ivory">确认定稿</Button><HumanOnly /></Demo>
        </div>
      </Section>

      <Section data-gallery-group="navigation" hidden={!visible("navigation")} title="状态标签、标签与页签" description="状态用形状、颜色、边框三重编码">
        <div className="ds-gal-grid is-wide">
          <Demo title="计数与状态（演示数据）" className="ds-gal-col">        <TallyRow aria-label="五种状态">
          {STATES.map((state, index) => <Tally key={state} tone={state} count={[5, 4, 1, 3, 2][index]!} label={STATE_LABELS[state]} />)}
          <Tally count={GALLERY_GROUPS.length} label="分类" />
        </TallyRow></Demo>
          <Demo title="StatusChip（五种状态 + neutral）">
            {STATES.map((state) => <StatusChip key={state} tone={state as ChipTone} />)}
            <StatusChip>普通标签</StatusChip>
            <StatusChip tone="decide">等你定稿</StatusChip>
          </Demo>
          <Demo title="ScoreMeter（四档评测，保留半分与未达标标记）">
            <ScoreMeter value={3} label="点击动机" /><ScoreMeter value={2.5} label="受众契合" warning />
          </Demo>
          <Demo title="ToggleTag（选中显示对勾）">
            {Object.entries(reasons).map(([name, pressed]) => <ToggleTag key={name} pressed={pressed} onPressedChange={(next) => setReasons({ ...reasons, [name]: next })}>{name}</ToggleTag>)}
            <ToggleTag pressed={false} disabled>禁用</ToggleTag>
          </Demo>
          <Demo title="Steps（分步向导的步骤条：已完成显示对勾，可点回去）">
            <Steps aria-label="生成步骤" current={step} done={["spec", "style"].filter(item => item !== step)} onSelect={setStep}
              items={[{ value: "spec", label: "规格", summary: "9:16 · 4 张 · 1080P" }, { value: "style", label: "风格", summary: "新中式、烛光" }, { value: "brief", label: "描述" }, { value: "confirm", label: "确认生成", disabled: true, title: "先写好描述" }]} />
          </Demo>
          <Demo title="Steps（逐步页面：需重做虚线、硬卡点带锁、只读查看另一步）">
            <Steps aria-label="制作步骤" current="b" live="d" done={["a", "b", "c"]} onSelect={() => undefined}
              items={[{ value: "a", label: "立项", summary: "90 秒" }, { value: "b", label: "剧本", summary: "6 场" }, { value: "c", label: "分镜", summary: "14 镜头" }, { value: "d", label: "角色与场景", lock: true, summary: "挑角色场景" }, { value: "e", label: "故事板", redo: true, summary: "重做段 4" }, { value: "f", label: "成片审片", lock: true, redo: true, summary: "需重做" }, { value: "g", label: "交付", disabled: true, title: "先完成「成片审片」" }]} />
          </Demo>
          <Demo title="Tabs（筛选按钮组）">
            <Tabs aria-label="音乐视图" value={view} onChange={setView} items={[{ value: "pipeline", label: "流水线", count: 6 }, { value: "create", label: "创作" }, { value: "library", label: "曲库", count: 28 }, { value: "artist", label: "歌手", disabled: true }]} />
          </Demo>
        </div>
      </Section>

      <Section data-gallery-group="cards" hidden={!visible("cards")} title="卡片" description="sleeve 大卡、row 行、block 小块；可点击的用 button 或 a">
        <div className="ds-gal-grid">
          <Card variant="sleeve" tone="decide"><StatusChip tone="decide" /><p className="ds-kai">sleeve · decide</p><p className="ds-gal-note">大卡，当前皮肤的材质、边界和决策态。</p></Card>
          <Card variant="sleeve"><p className="ds-kai">sleeve</p><p className="ds-gal-note">大卡，无状态。</p></Card>
          <Card variant="row"><p>row 列表行</p><p className="ds-gal-note">列表行，形态和内边距使用共享语义令牌。</p></Card>
          <Card variant="row" tone="stall"><StatusChip tone="stall" /><p className="ds-gal-note">可能停滞：保留形状、文字与边框区分。</p></Card>
          <Card variant="block"><p>block 小块</p></Card>
          <Card variant="block" as="button" onClick={() => undefined}><p>可点击的 button 卡片</p><p className="ds-gal-note">悬停边框变亮。</p></Card>
          <Card variant="block" as="a" href="#design"><p>可点击的链接卡片</p></Card>
          <Card variant="block" as="button" selected onClick={() => undefined}><p>已选中</p></Card>
        </div>
      </Section>

      <Section data-gallery-group="forms" hidden={!visible("forms")} title="表单" description="标签在上，提示在下；错误用 aria-describedby 关联">
        <div className="ds-gal-grid is-wide">
          <div className="ds-gal-cell">
            <p className="ds-gal-label">Field + Input / Textarea / Select</p>
            <div className="ds-gal-form">
            <Field label="歌名" hint="两到四个字更好听" required><Input placeholder="例如：倒带" /></Field>
            <Field label="歌名（出错）" error="歌名不能和已有的重复"><Input defaultValue="青花瓷" /></Field>
            <Field label="歌名（只读）"><Input defaultValue="只读示例" readOnly /></Field>
            <Field label="歌名（禁用）"><Input defaultValue="海屿你" disabled /></Field>
            <Field label="风格"><Select defaultValue="pop"><option value="pop">流行</option><option value="folk">民谣</option><option value="rock">摇滚</option></Select></Field>
            <Field label="备注" hint="可以写给 Agent 的话"><Textarea placeholder="想要的感觉…" /></Field>
            </div>
          </div>
          <div className="ds-gal-cell">
            <p className="ds-gal-label">Checkbox / Radio / Switch</p>
            <div className="ds-gal-col">
              <Checkbox label="部分选中" indeterminate /><Checkbox label="选中且禁用" defaultChecked disabled /><Checkbox label="未选中" /><Checkbox label="选中" defaultChecked /><Checkbox label="禁用" disabled />
              <RadioGroup defaultValue="a" aria-label="单选示例"><Radio value="a" label="选项 A" /><Radio value="b" label="选项 B" /><Radio value="c" label="禁用" disabled /></RadioGroup>
              <Switch label="关" /><Switch label="开" defaultChecked /><Switch label="禁用" disabled />
            </div>
          </div>
        </div>
      </Section>

      <Section data-gallery-group="overlays" hidden={!visible("overlays")} title="抽屉、对话框、提示" description="静态结构预览；真实开关与关闭规则见「交互规则」">
        <div className="ds-gal-col">
          <div className="ds-gal-stage">
            <Drawer static open onClose={() => undefined} title="歌曲详情" footer={<DrawerFoot onClose={() => undefined} />}>
              <DrawerSection title="版本" aside="共 2 版"><p>抽屉最多 620 宽，等边距，随内容收拢。</p></DrawerSection>
              <DrawerSection title="歌词匹配"><p className="ds-gal-note">各节之间用虚线分隔。</p></DrawerSection>
            </Drawer>
            <Drawer static open onClose={() => undefined} aria-label="试听抽屉" head={<><Turntable playing={playing}><div className="ds-gal-art" /></Turntable><div className="ds-gal-deck-text"><h3>晚风里的灯</h3><p>第 2 版 · 3:24</p><div className="ds-gal-row"><StatusChip tone="decide">等你听</StatusChip></div></div></>}>
              <DrawerSection title="试听">
                <div className="ds-gal-row"><Button size="sm" icon={playing ? "minimize" : "play"} onClick={() => setPlaying(!playing)}>{playing ? "暂停" : "播放"}</Button><span className="ds-gal-note">唱机只在试听抽屉里用</span></div>
              </DrawerSection>
            </Drawer>
            <Dialog static open onClose={() => undefined} title="仍要定稿吗？" description="还有 2 段没有听过。" footer={<><HumanOnly /><Button>再听一听</Button><Button variant="primary">确认定稿</Button></>}>确认后进入发行准备，这一步只能由你来做。</Dialog>
            <Dialog static open onClose={() => undefined} title="删除作品？" footer={<><Button>取消</Button><Button variant="danger">删除</Button></>}>删除后可在回收站找回。</Dialog>
          </div>
          <div className="ds-gal-grid is-wide">
            <Demo title="Alert × 4" className="ds-gal-col">
              <Alert tone="info" title="信息">歌曲正在后期处理，大约 3 分钟。</Alert>
              <Alert tone="ok" title="已保存">这一版已经保存。</Alert>
              <Alert tone="warn" title="余额偏低">下一轮渲染可能放不下。</Alert>
              <Alert tone="danger" title="提交失败" onDismiss={() => undefined}>网络中断，请重试。</Alert>
            </Demo>
            <Demo title="Toast（底部居中，真实样式预览）" className="ds-gal-col">
              <div className="ds-toast is-ok"><span className="ds-toast-text">已保存（ok）</span></div>
              <div className="ds-toast is-warn"><span className="ds-toast-text">余额偏低（warn）</span></div>
              <div className="ds-toast is-danger"><span className="ds-toast-text">提交失败（danger，不自动消失）</span></div>
            </Demo>
          </div>
        </div>
      </Section>

      <Section data-gallery-group="feedback" hidden={!visible("feedback")} title="空状态、加载与唱片" description="全站统一一种空状态">
        <div className="ds-gal-grid">
          <Demo title="EmptyState" className="ds-gal-col"><EmptyState title="这里还没有歌曲" hint="对 Agent 说「做歌」，做好的歌会出现在这里。" action={<Button variant="primary">去做一首</Button>} /></Demo>
          <Demo title="Loading" className="ds-gal-col"><Loading /><Loading label="正在读取任务…" /><Loading block label="正在读取歌曲…" /></Demo>
          <Demo title="Skeleton" className="ds-gal-col"><Skeleton lines={3} /><Skeleton variant="block" /><Skeleton variant="disc" /></Demo>
          <Demo title="StateGlyph / InfoGlyph / WarnGlyph / LockGlyph"><span><InfoGlyph />信息</span><span><WarnGlyph />警告</span><span><LockGlyph />锁定</span>{STATES.map(tone => <span key={tone}><StateGlyph tone={tone} />{STATE_LABELS[tone]}</span>)}</Demo>
          <Demo title="Disc：idle / run / stall"><Disc /><Disc state="run" /><Disc state="stall" /><Disc size="sm" /><Disc size="lg" state="run" /></Demo>
        </div>
      </Section>

      <Section data-gallery-group="players" hidden={!visible("players")} title="媒体播放" description="选择本地文件试听或预览">
        <div className="ds-gal-grid"><MediaDemo kind="audio" /><MediaDemo kind="video" /></div>
      </Section>

      <Section data-gallery-group="data" hidden={!visible("data")} title="表格、菜单、提示条、沟槽" description="行高 1.4，数字列右对齐用数字字体">
        <div className="ds-gal-grid is-wide">
          <Demo title="Table" className="ds-gal-col">
            <Table caption="本周消耗">
              <thead><tr><Th>歌曲</Th><Th>状态</Th><Th numeric>币</Th><Th numeric>用时</Th></tr></thead>
              <tbody>
                <tr><Td>晚风里的灯</Td><Td><StatusChip tone="done" /></Td><Td numeric>120</Td><Td numeric>1:42:08</Td></tr>
                <tr><Td>倒带</Td><Td><StatusChip tone="run" /></Td><Td numeric>64</Td><Td numeric>0:36:51</Td></tr>
                <tr><Td>海屿你</Td><Td><StatusChip tone="stall" /></Td><Td numeric>88</Td><Td numeric>2:05:00</Td></tr>
              </tbody>
            </Table>
          </Demo>
          <Demo title="Menu（关闭 / 展开）" className="ds-gal-row ds-gal-menu-room">
            <Menu label="更多操作" icon="chevronDown" items={[{ key: "a", label: "复制口令", icon: "copy", onSelect: () => undefined }, { key: "b", label: "下载", icon: "download", onSelect: () => undefined }, { key: "c", label: "不可用", disabled: true, onSelect: () => undefined }, { key: "d", label: "删除", icon: "trash", tone: "danger", onSelect: () => undefined }]} />
            <Menu label="打开菜单示例" align="start" items={[{ key: "a", label: "复制口令", icon: "copy", onSelect: () => undefined }, { key: "d", label: "删除", icon: "trash", tone: "danger", onSelect: () => undefined }]} />
            <Menu icon="more" aria-label="更多" variant="quiet" align="end" items={[{ key: "a", label: "重命名", onSelect: () => undefined }]} />
          </Demo>
          <Demo title="Tooltip（悬停或聚焦）" className="ds-gal-row ds-gal-tip-room">
            <Tooltip text="复制整条口令发给 Agent"><Button size="sm">悬停我</Button></Tooltip>
            <Tooltip text="只供你本人"><IconButton aria-label="锁" icon="eyeOff" /></Tooltip>
          </Demo>
          <Demo title="Pagination / ListDisplayMenu" className="ds-gal-col"><ListDisplayMenu /><PaginationDemo /></Demo>
          <Demo title="Groove" className="ds-gal-col">
            {GROOVES.map(([name, stages]) => <div key={name}><p className="ds-gal-note">{name}</p><Groove stages={stages} /></div>)}
          </Demo>
        </div>
      </Section>

      <Section data-gallery-group="pipeline" hidden={!visible("pipeline")} title="流水线（CI 式）" description="状态与下一步优先；失败原因、日志和证据按需查看">
        <PipelineJobs aria-label="本步任务" jobs={PIPELINE_SAMPLE.flatMap(item => item.jobs).slice(0, 4)} renderMeta={item => <span className="ds-pipe-badge">{item.owner === "system" ? "本机" : "国际站"}</span>} />
        <PipelineView stages={PIPELINE_SAMPLE} nextStep="下一步：你确认歌曲后授权发行"
          renderAction={(item) => item.action?.kind === "user_button" ? <Button size="sm" variant="primary" disabled>{item.action.label}</Button> : null} />
      </Section>

      <Section data-gallery-group="media" hidden={!visible("media")} title="作品框、唱机、导航轨、复制与发行单" description="唱片、胶片、相纸只用在规定的位置">
        <div className="ds-gal-frames">
          <div className="ds-gal-col"><MediaFrame variant="record"><div className="ds-gal-art" /></MediaFrame><span className="ds-gal-label">record（歌曲，唱片探出）</span></div>
          <div className="ds-gal-col"><MediaFrame variant="record" peek="side"><div className="ds-gal-art is-b" /></MediaFrame><span className="ds-gal-label">record · peek side</span></div>
          <div className="ds-gal-col"><MediaFrame variant="film"><div className="ds-gal-art is-c" /></MediaFrame><span className="ds-gal-label">film（视频、MV）</span></div>
          <div className="ds-gal-col"><MediaFrame variant="print" caption="海边的夏夜"><div className="ds-gal-art" /></MediaFrame><span className="ds-gal-label">print（图片）</span></div>
        </div>
        <div className="ds-gal-grid is-wide ds-gal-after-frames">
          <Demo title="Turntable：停 / 转"><Turntable><div className="ds-gal-art" /></Turntable><Turntable playing><div className="ds-gal-art is-b" /></Turntable></Demo>
          <div className="ds-gal-cell">
            <p className="ds-gal-label">Rail 导航轨</p>
            <div className="ds-gal-rail">
              <Rail aria-label="示例导航">
                <RailGroup title="创作"><RailItem href="#design" current>音乐创作</RailItem><RailItem href="#design">图片创作</RailItem></RailGroup>
                <RailGroup title="作品"><RailItem href="#design">工作看板</RailItem></RailGroup>
              </Rail>
            </div>
          </div>
          <Demo title="MediaInfoLine（尺寸·比例·模型）" className="ds-gal-col">
            <MediaInfoLine info={{ kind: "image", width: 1080, height: 1920, probe: "ready", model: { label: "Krea 2", detail: "Krea 2 Turbo 文生图", site: "international" } }} />
            <MediaInfoLine info={{ kind: "video", width: 768, height: 1344, duration_seconds: 10.125, fps: 24, probe: "ready", model: { label: "H3", site: "cn" } }} />
            <MediaInfoLine info={{ kind: "image", width: 1080, height: 1920, probe: "ready", model: { label: "千问编辑", based_on: "Krea 2", site: "international" } }} />
            <MediaInfoLine info={{ kind: "image", width: 1024, height: 1024, probe: "ready", model: null }} />
            <MediaInfoLine info={{ kind: "image", width: 1024, height: 1792, probe: "ready" }} variant="compact" />
            <MediaInfoLine info={{ kind: "image", width: null, height: null, probe: "failed" }} />
            <MediaInfoLine loading />
          </Demo>
          <Demo title="CopyText" className="ds-gal-col"><CopyText text="acp music-workspace auto --song 7f3a9c" /><CopyText text="/做歌">/做歌</CopyText></Demo>
          <Demo title="Paper 发行单" className="ds-gal-col">
            <Paper title="授权发行" stamp="已认可">
              <PaperRows rows={[["歌名", "晚风里的灯"], ["版本", "第 2 版"], ["平台", "汽水音乐"]]} />
              <p className="ds-paper-note">授权后由 Agent 把发行包交给平台，最后一步的提交只能由你来点。</p>
              <div className="ds-gal-row"><Button variant="ivory">授权发行</Button><Button>再想想</Button><HumanOnly /></div>
            </Paper>
          </Demo>
        </div>
      </Section>
    </div>
  );
}


const ComponentCatalog = React.lazy(() => import("./ComponentCatalog.tsx").then(module => ({ default: module.ComponentCatalog })));


function AnchoredFormPreview(): JSX.Element {
  const [open,setOpen] = useState(false), [draft,setDraft] = useState("未提交草稿");
  const anchorRef = useRef<HTMLDivElement>(null);
  const close = React.useCallback(()=>setOpen(false), []);
  return <>
    <div ref={anchorRef}><Button onClick={()=>setOpen(value=>!value)}>打开参数表单</Button></div>
    {open && <FormPopover anchorRef={anchorRef} width={420} onClose={close} role="dialog" aria-label="通用参数表单">
      <strong>参数表单</strong><Field label="示例参数"><Input value={draft} onChange={event=>setDraft(event.target.value)} /></Field>
      <ActionBar leading={<Button onClick={close}>取消</Button>} status="本地示例"><Button variant="primary" onClick={close}>完成</Button></ActionBar>
    </FormPopover>}
  </>;
}

function LayoutCompositionPreview(): JSX.Element {
  const [kind,setKind] = useState("all"), [retention,setRetention] = useState("all"), [view,setView] = useState("cards");
  return <Stack data-testid="layout-composition-preview">
    <Inline justify="between"><strong>筛选、表单和卡片组合</strong><StatusChip>仅本地展示</StatusChip><AnchoredFormPreview /></Inline>
    <Stack aria-label="多组筛选布局">
      <Tabs aria-label="组合示例类型" value={kind} onChange={setKind} items={[{value:"all",label:"全部类型"},{value:"image",label:"图片"},{value:"video",label:"视频"}]} />
      <Tabs aria-label="组合示例期限" value={retention} onChange={setRetention} items={[{value:"all",label:"全部期限"},{value:"temporary",label:"临时素材（7天）"},{value:"saved",label:"长期素材"}]} />
      <Tabs aria-label="组合示例浏览方式" value={view} onChange={setView} items={[{value:"cards",label:"卡片"},{value:"items",label:"全部素材"}]} />
    </Stack>
    <Toolbar><Field label="查找内容"><Input placeholder="长标题也可完整输入" /></Field><Field label="内容类型"><QuickSelect label="内容类型" value={kind} choices={[["all","全部类型"],["image","图片"],["video","视频"]]} onChange={setKind} /></Field><Button>刷新</Button></Toolbar>
    <FormSection title="相关表单字段" description="字段按当前容器自适应，组合不处理业务规则。"><FormGrid><Field label="名称"><Input defaultValue="长内容示例" /></Field><Field label="用途"><Input defaultValue="跨模块复用" /></Field></FormGrid></FormSection>
    <CardGrid>
      <ContentCard title="短内容卡片" summary={<p>主体内容简洁。</p>} actions={<><Button>查看</Button><Button variant="quiet">复制</Button></>} />
      <Card className="ds-stack"><Inline justify="between"><strong>自定义业务组装</strong><StatusChip>只读</StatusChip></Inline><p>业务模块可以保留自己的正文结构，复用相同的卡片容器和底部操作，长文案自然撑高主体。</p><CardFooter><Button>查看</Button><Button variant="quiet">复制</Button></CardFooter></Card>
    </CardGrid>
  </Stack>;
}

const BusinessGallery = React.lazy(() => import("./BusinessGallery.tsx").then(module => ({ default: module.BusinessGallery })));
export function DesignGallery(): JSX.Element {
  const { skin, scheme } = useSkin();
  const [scope, setScope] = useState("foundation");
  return <div className="ds-gal">
    <PageHeader title="组件库" subtitle={"当前皮肤：" + skin.label + " · " + (scheme === "dark" ? "深色" : "浅色")} actions={<SkinMenu />} />
    <Tabs aria-label="组件库范围" value={scope} onChange={setScope} items={[{value:"foundation",label:"基础规范与通用组件"},{value:"business",label:"业务组件 · 按模块"},{value:"layers",label:"全站组件分层"}]} />
    {scope === "foundation" ? <FoundationGallery /> : <React.Suspense fallback={<Loading block label="正在读取业务组件…" />}>{scope === "layers" ? <ComponentCatalog /> : <BusinessGallery />}</React.Suspense>}
  </div>;
}
