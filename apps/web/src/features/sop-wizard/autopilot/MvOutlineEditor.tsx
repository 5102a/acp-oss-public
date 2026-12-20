import { Inline, Alert, Checkbox, Field, Input, Select, StatusChip, Table, Td, Textarea, Th } from "../../../design-system/index.ts";
import React from "react";
import { MV_OUTLINE_MUSIC, mvOutlineFrame, mvOutlineSegmentFacts, type MvOutlineContext, type MvOutlineStructure } from "@acp/contract/video";

import {
  HIDDEN_MOUTH_NOTE, MAX_PEOPLE, MUSIC_LABELS, NO_CONTEXT_REASON, PERFORMANCE_LABELS, ROLE_LABELS, TEXT_MAX, boundaryText, changeLabels, outlineQuotaLine, outlineRedoLine, personLabel, pointLabel, sceneLabel, segmentCompanions, segmentLead, segmentTime,
  setBoundary, setCharacterRole, setCharacterText, setLinkChange, setLinkReason, setLogline, setMusic, setPeople, setPerformance, setScene, setSceneText, setSegmentText,
  type OutlineAnalysis, type OutlineEdit, type OutlineFact, type OutlineRedo, type SegmentText,
} from "./mv-outline-editor-model.ts";

/** A text edit passes the structure only; a structural edit also passes what its normalization changed and the boundary it pinned (OutlineEdit). */
type Edit = (next: MvOutlineStructure, change?: OutlineEdit) => void;
const commit = (onChange: Edit, edit: OutlineEdit): void => onChange(edit.structure, edit);
const NONE = "none";

/**
 * The editor of a structured MV outline (mv-outline-v2): the setting of the whole film and a table of segments, one segment per shot. It adds, splits and merges nothing: a wrong number of
 * segments is a reason to regenerate. What is checked here is what the Runtime checks at confirmation (the contract's `checkMvOutline`), so a confirmed outline is never refused for it.
 */
export function MvOutlineEditor({ value, analysis, keyframes, rate = null, notes = [], redo = null, disabled = false, onChange }: {
  value: MvOutlineStructure; analysis: OutlineAnalysis; keyframes: { used: number; cap: number };
  /** RH coins per image of the start estimate (`keyframeRate`): what the images a confirmation makes again are expected to cost. */
  rate?: { low: number; high: number } | null;
  /** What the normalization of the last structural edit changed (OutlineEdit.notes), shown until the next one. */
  notes?: readonly string[];
  /** With a storyboard on the page: the shots a confirmation would redo (`outlineRedo`), shown on top and on each segment it redoes (unless it redoes them all). */
  redo?: OutlineRedo | null;
  disabled?: boolean; onChange: Edit;
}): JSX.Element {
  const ctx = analysis.ctx, shown = analysis.normalized ?? value;
  return <div className="ap-outline" aria-label="结构化大纲">
    <OutlineIssues analysis={analysis} notes={notes} />
    {redo && <p className="ds-hint ap-outline-redo" role="status" aria-label="会重做的镜头">{outlineRedoLine(redo, "editing")}</p>}
    <p className="ds-hint ap-outline-quota">{outlineQuotaLine(shown, keyframes, redo, rate)}</p>
    <Field label="主线（一句话）"><Textarea rows={2} maxLength={TEXT_MAX.logline} disabled={disabled} value={value.logline} onChange={event => onChange(setLogline(value, event.target.value))} /></Field>
    <section className="ap-outline-group" aria-label="人物表"><strong>人物</strong>
      {value.characters.length === 0 && <p className="ds-hint">这份大纲没有人物。</p>}
      {value.characters.map((person, index) => <div className="ds-inline ap-outline-row" key={person.id}>
        <span className="ap-outline-id">{person.id}</span>
        <Select aria-label={`${person.id} 的角色`} value={person.role} disabled={disabled} onValueChange={role => commit(onChange, setCharacterRole(value, ctx, index, role as keyof typeof ROLE_LABELS, analysis.pinned))}>
          {(Object.keys(ROLE_LABELS) as Array<keyof typeof ROLE_LABELS>).map(role => <option key={role} value={role}>{ROLE_LABELS[role]}</option>)}</Select>
        <Field label={`${person.id} 的描述`} hint="年龄 18–25 岁、男性或女性、外貌、发型、服装、随身道具；全片锁定"><Textarea rows={2} maxLength={TEXT_MAX.description} disabled={disabled} value={person.description} onChange={event => onChange(setCharacterText(value, index, event.target.value))} /></Field>
      </div>)}
    </section>
    <section className="ap-outline-group" aria-label="场景表"><strong>场景</strong>
      {value.scenes.map((scene, index) => <div className="ds-inline ap-outline-row" key={scene.id}>
        <span className="ap-outline-id">{scene.id}</span>
        <Field label={`${scene.id} 的名称`}><Input maxLength={TEXT_MAX.name} disabled={disabled} value={scene.name} onChange={event => onChange(setSceneText(value, index, { name: event.target.value }))} /></Field>
        <Field label={`${scene.id} 的外观与光线`}><Textarea rows={2} maxLength={TEXT_MAX.look} disabled={disabled} value={scene.look} onChange={event => onChange(setSceneText(value, index, { look: event.target.value }))} /></Field>
        <Field label={`${scene.id} 的空间布局`}><Textarea rows={2} maxLength={TEXT_MAX.layout} disabled={disabled} value={scene.layout} onChange={event => onChange(setSceneText(value, index, { layout: event.target.value }))} /></Field>
      </div>)}
    </section>
    <SegmentTable value={value} analysis={analysis} redo={redo} disabled={disabled} onChange={onChange} />
  </div>;
}

/** Blocking problems in red, one line per rule; what the last edit moved on its own; advice folded away. */
function OutlineIssues({ analysis, notes }: { analysis: OutlineAnalysis; notes: readonly string[] }): JSX.Element {
  const hard = [...analysis.blanks, ...analysis.blocking];
  return <div className="ap-outline-issues" aria-label="大纲检查">
    {!analysis.ctx && <Alert tone="warn">{NO_CONTEXT_REASON}。</Alert>}
    {hard.length > 0 ? <ul className="ap-outline-blocking" aria-label="必须先改的问题">{hard.map((line, index) => <li key={index}>{line}</li>)}</ul>
      : analysis.ctx && <p className="ds-hint ap-outline-ok">检查通过，没有必须先改的问题。</p>}
    {notes.length > 0 && <div className="ap-outline-notes" role="status" aria-label="刚才的修改"><strong>刚才的修改还自动调整了：</strong><ul>{notes.map((line, index) => <li key={index}>{line}</li>)}</ul></div>}
    {analysis.advice.length > 0 && <details className="ap-outline-advice"><summary>建议（{analysis.advice.length} 条，不拦确认）</summary><ul>{analysis.advice.map((line, index) => <li key={index}>{line}</li>)}</ul></details>}
  </div>;
}

interface RowProps { value: MvOutlineStructure; analysis: OutlineAnalysis; disabled: boolean; onChange: Edit }
const segmentId = (index: number): string => `G${String(index + 1).padStart(2, "0")}`;

function SegmentTable({ value, analysis, redo, disabled, onChange }: RowProps & { redo: OutlineRedo | null }): JSX.Element {
  return <section className="ap-outline-group" aria-label="段落表"><strong>段落（一段就是一个镜头）</strong>
    <p className="ds-hint">只在段与段的分界处切换。这里不能增删、拆分或合并段落、人物和场景；段数不对时请重新生成大纲。</p>
    <ol className="ap-outline-segments">
      {value.segments.map((segment, index) => <SegmentCard key={segment.id ?? index} index={index} value={value} analysis={analysis} disabled={disabled} onChange={onChange}
        redo={redo && !redo.afresh ? redo.changed.find(item => item.index === index)?.labels ?? (redo.frames.some(item => item.index === index) ? ["首帧"] : null) : null} />)}
    </ol>
  </section>;
}

function SegmentCard({ index, value, analysis, disabled, onChange, redo }: RowProps & { index: number; redo: readonly string[] | null }): JSX.Element {
  const ctx = analysis.ctx, segment = value.segments[index]!, shown = (analysis.normalized ?? value).segments[index] ?? segment, id = shown.id ?? segmentId(index);
  const scenes = value.scenes.some(item => item.id === segment.scene) ? value.scenes.map(item => ({ value: item.id, label: sceneLabel(item) })) : [...value.scenes.map(item => ({ value: item.id, label: sceneLabel(item) })), { value: segment.scene, label: `${segment.scene.replace(/^\?/u, "")}（不在场景表里）` }];
  const text = (key: SegmentText, label: string, max: number, area: boolean) => <Field label={label}>{area
    ? <Textarea rows={2} maxLength={max} disabled={disabled} value={segment[key]} onChange={event => onChange(setSegmentText(value, index, key, event.target.value))} />
    : <Input maxLength={max} disabled={disabled} value={segment[key]} onChange={event => onChange(setSegmentText(value, index, key, event.target.value))} />}</Field>;
  return <li className="ap-outline-seg" aria-label={`${id} ${segmentTime(shown)}`} data-performance={shown.performance}>
    <Inline className="ap-outline-seg-head"><strong>{id}</strong><span className="ap-outline-time">{segmentTime(shown)}</span><StatusChip tone="neutral">{PERFORMANCE_LABELS[shown.performance]}段</StatusChip>
      {redo && <StatusChip tone="neutral" className="ap-outline-redo-chip">会重做：{redo.join("、")}</StatusChip>}</Inline>
    <div className="ap-outline-selects">
      <Field label="音乐段"><Select value={segment.music} disabled={disabled} onValueChange={music => commit(onChange, setMusic(value, ctx, index, music as typeof segment.music, analysis.pinned))}>{MV_OUTLINE_MUSIC.map(item => <option key={item} value={item}>{MUSIC_LABELS[item]}</option>)}</Select></Field>
      <Field label="唱／演"><Select value={segment.performance} disabled={disabled} onValueChange={performance => commit(onChange, setPerformance(value, ctx, index, performance as typeof segment.performance, analysis.pinned))}><option value="sing">唱（主唱对口型）</option><option value="act">演（画面表演）</option></Select></Field>
      <Field label="场景"><Select value={segment.scene} disabled={disabled} onValueChange={scene => commit(onChange, setScene(value, ctx, index, scene, analysis.pinned))}>{scenes.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</Select></Field>
    </div>
    <SegmentPeople index={index} value={value} analysis={analysis} disabled={disabled} onChange={onChange} />
    <SegmentLink index={index} value={value} analysis={analysis} disabled={disabled} onChange={onChange} />
    <div className="ap-outline-texts">{text("beat", "节拍", TEXT_MAX.beat, false)}{text("action", "动作", TEXT_MAX.action, true)}{text("start_state", "起始状态", TEXT_MAX.start_state, true)}{text("end_state", "结束状态", TEXT_MAX.end_state, true)}{text("camera", "机位", TEXT_MAX.camera, false)}</div>
    <SegmentLyrics id={id} performance={shown.performance} fact={analysis.facts[index]} />
    {index + 1 < value.segments.length && <BoundaryField index={index} value={value} analysis={analysis} disabled={disabled} onChange={onChange} />}
  </li>;
}

/** One main person and up to two others; a segment has at most three people. */
function SegmentPeople({ index, value, analysis, disabled, onChange }: RowProps & { index: number }): JSX.Element {
  const ctx = analysis.ctx, segment = value.segments[index]!, lead = segmentLead(segment, value.characters), companions = segmentCompanions(segment, value.characters);
  const full = companions.length >= MAX_PEOPLE - 1;
  return <div className="ap-outline-people">
    <Field label="主角" hint={segment.performance === "sing" ? "唱段的主角是主唱，主唱会排在第一位" : undefined}>
      <Select value={lead || NONE} disabled={disabled} onValueChange={next => commit(onChange, setPeople(value, ctx, index, next === NONE ? "" : next, companions, analysis.pinned))}>
        <option value={NONE}>无人物（空镜）</option>{value.characters.map(item => <option key={item.id} value={item.id}>{personLabel(item)}</option>)}</Select>
    </Field>
    <fieldset className="ap-outline-companions"><legend>配角（最多 {MAX_PEOPLE - 1} 位，先选主角）</legend>
      {value.characters.filter(item => item.id !== lead).map(item => <Checkbox key={item.id} label={personLabel(item)} checked={companions.includes(item.id)} disabled={disabled || !lead || (full && !companions.includes(item.id))}
        onCheckedChange={on => commit(onChange, setPeople(value, ctx, index, lead, on ? [...companions, item.id] : companions.filter(other => other !== item.id), analysis.pinned))} />)}
    </fieldset>
  </div>;
}

/** What this segment changes from the previous one: time and angle are declared (with a reason), scene and subject are worked out. */
function SegmentLink({ index, value, analysis, disabled, onChange }: RowProps & { index: number }): JSX.Element {
  const ctx = analysis.ctx, segment = value.segments[index]!, declared = segment.link.change ?? [], shown = (analysis.normalized ?? value).segments[index] ?? segment;
  const derived = changeLabels(shown, ["scene", "subject"]);
  return <div className="ap-outline-link">
    {index > 0 ? <div className="ap-outline-checks">
      <Checkbox label="时间跳跃（time）" checked={declared.includes("time")} disabled={disabled} onCheckedChange={on => commit(onChange, setLinkChange(value, ctx, index, "time", on, analysis.pinned))} />
      <Checkbox label="大幅换位并换轴或景别（angle）" checked={declared.includes("angle")} disabled={disabled} onCheckedChange={on => commit(onChange, setLinkChange(value, ctx, index, "angle", on, analysis.pinned))} />
    </div> : null}
    <Field label={index > 0 ? "与上一段的关系理由" : "开场理由"}><Input maxLength={TEXT_MAX.reason} disabled={disabled} value={segment.link.reason ?? ""} onChange={event => onChange(setLinkReason(value, index, event.target.value))} /></Field>
    {index > 0 && <p className="ds-hint ap-outline-derived">自动判断：{derived.length ? derived.join("、") : "没有换场景，也没有换主角"}</p>}
  </div>;
}

/** The lyric lines the segment owns (sung on camera in a sing segment, off screen in an act one) and the hidden-mouth reminder. */
function SegmentLyrics({ id, performance, fact }: { id: string; performance: "sing" | "act"; fact: OutlineFact | undefined }): JSX.Element {
  return <div className="ap-outline-lyrics" aria-label={`${id} 的歌词`}>
    {!fact ? <p className="ds-hint">暂时看不到这一段的歌词。</p> : fact.lines.length === 0 ? <p className="ds-hint">没有歌词从这一段开始。</p>
      : <ul>{fact.lines.map(line => <li key={line.srt_index}><span className="ap-outline-tag" data-kind={performance}>{performance === "sing" ? "唱" : "画外"}</span>{line.text}</li>)}</ul>}
    {fact?.hidden_mouth && <p className="ap-outline-warn" role="note">{HIDDEN_MOUTH_NOTE}</p>}
  </div>;
}

/** The cut after this segment: both segments' times change together; points that break a rule are listed greyed out with the reason. */
function BoundaryField({ index, value, analysis, disabled, onChange }: RowProps & { index: number }): JSX.Element {
  const shownAll = analysis.normalized ?? value, shown = shownAll.segments[index] ?? value.segments[index]!, next = shownAll.segments[index + 1]?.id ?? segmentId(index + 1);
  const options = analysis.boundaries[index] ?? [], current = mvOutlineFrame(shown.end_sec), label = `${shown.id ?? segmentId(index)} 与 ${next} 的分界`;
  if (!options.length) return <p className="ds-hint ap-outline-boundary">{label}：{pointLabel(shown.end_sec)}（拿不到音乐窗口，不能改）</p>;
  const list = options.some(item => item.frame === current) ? options : [...options, { frame: current, seconds: shown.end_sec, label: "", disabled: true, reason: "当前位置不在可选范围内", current: true }];
  return <Field className="ap-outline-boundary" label={label} hint="选新的分界时间，前后两段的时间一起改">
    <Select value={String(current)} disabled={disabled} onValueChange={frame => commit(onChange, setBoundary(value, analysis.ctx, index, Number(frame), analysis.pinned))}>
      {list.map(item => <option key={item.frame} value={String(item.frame)} disabled={item.disabled}>{boundaryText(item)}</option>)}</Select>
  </Field>;
}

/** A confirmed outline, read only: the setting, the people and scenes, and the segment table with the lyrics each segment owns. */
export function MvOutlineReadOnly({ structure, ctx }: { structure: MvOutlineStructure; ctx: MvOutlineContext | null }): JSX.Element {
  const facts = ctx ? mvOutlineSegmentFacts(structure, ctx) : [];
  return <div className="ap-outline-readonly" aria-label="已确认的大纲剧本">
    <p>主线：{structure.logline}</p>
    <Table caption="人物" aria-label="人物表"><thead><tr><Th>编号</Th><Th>角色</Th><Th>描述</Th></tr></thead>
      <tbody>{structure.characters.length ? structure.characters.map(item => <tr key={item.id}><Td>{item.id}</Td><Td>{ROLE_LABELS[item.role]}</Td><Td>{item.description}</Td></tr>) : <tr><Td colSpan={3}>无人物</Td></tr>}</tbody></Table>
    <Table caption="场景" aria-label="场景表"><thead><tr><Th>编号</Th><Th>名称</Th><Th>外观与光线</Th><Th>空间布局</Th></tr></thead>
      <tbody>{structure.scenes.map(item => <tr key={item.id}><Td>{item.id}</Td><Td>{item.name}</Td><Td>{item.look}</Td><Td>{item.layout}</Td></tr>)}</tbody></Table>
    <Table caption="段落（一段就是一个镜头）" aria-label="段落表"><thead><tr><Th>编号</Th><Th>时间</Th><Th>音乐段</Th><Th>唱／演</Th><Th>场景</Th><Th>人物</Th><Th>节拍</Th><Th>归属歌词</Th></tr></thead>
      <tbody>{structure.segments.map((segment, index) => <tr key={segment.id ?? index}>
        <Td>{segment.id ?? segmentId(index)}</Td><Td>{segmentTime(segment)}</Td><Td>{MUSIC_LABELS[segment.music]}</Td><Td>{PERFORMANCE_LABELS[segment.performance]}</Td>
        <Td>{structure.scenes.find(item => item.id === segment.scene)?.name ?? segment.scene}</Td><Td>{segment.people.join("、") || "无"}</Td><Td>{segment.beat}</Td>
        <Td>{facts[index]?.lines.length ? facts[index]!.lines.map(line => <span key={line.srt_index} className="ap-outline-line"><span className="ap-outline-tag" data-kind={segment.performance}>{segment.performance === "sing" ? "唱" : "画外"}</span>{line.text}</span>) : "—"}</Td>
      </tr>)}</tbody></Table>
  </div>;
}
