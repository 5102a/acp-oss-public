import React, { useEffect, useState } from "react";
import type { StylePresetSummary } from "@acp/contract/assets";
import { Checkbox, Field, Input, Radio, RadioGroup, Select, Textarea } from "../../design-system/index.ts";
import { formatApiError, sdk } from "../../api.ts";
import { StylePresetPicker } from "../assets/StylePresetPicker.tsx";
import type { PickerContext } from "../assets/style-picker-model.ts";
import { ASPECT_CHOICES, EPISODE_SECONDS, MV_LENGTH_CHOICES, SITE_CHOICES, type AspectChoice, type MvLengthChoice, type SiteChoice, type StyleChoice } from "./sop-wizard-model.ts";
import { DRAMA_OPEN_SECONDS, NEXT_PERIOD, NOTES_MAX, SINGER_MODES, budgetProblem, readySingers, type SingerMode, type SingerOption } from "./new-production-model.ts";

const STYLE_CONTEXT: PickerContext = { category: "scene", count: 1, reference: false, guidance: "", features: [] };

/** 画风预设: the same stackable picker the image pages use (the library's presets, no artists or brands); choosing needs no network call, only the list is read. */
export function StyleField({ value, onChange }: { value: readonly StyleChoice[]; onChange: (styles: StyleChoice[]) => void }): JSX.Element {
  const [rules, setRules] = useState<StylePresetSummary[] | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void sdk.assets.listStylePresets({ category: "scene", include_disabled: "true" }).then(
      list => { if (live) setRules(list.presets.filter(rule => rule.status === "active" && !rule.disabled && !rule.archived)); },
      cause => { if (live) { setRules([]); setError(`风格预设暂时读取不到：${formatApiError(cause)}`); } });
    return () => { live = false; };
  }, []);
  const choose = (next: string[]) => onChange(next.flatMap(id => { const rule = rules?.find(item => item.preset_id === id); return rule ? [{ id, name: rule.name }] : []; }));
  return <Field label="画风预设" hint="可以叠加几个（最多 4 个），也可以不选；不选时由 Agent 按题材和基线定。">
    <StylePresetPicker category="scene" rules={rules} loadError={error} selected={value.map(item => item.id)} onChange={choose} disabled={false} context={STYLE_CONTEXT} preview={null} carried={false} dropped={[]} />
  </Field>;
}

/** 画幅. The values in `unavailable` are shown greyed with 「下一期支持」. */
export function AspectField({ value, onChange, unavailable = [] }: { value: AspectChoice | null; onChange: (value: AspectChoice) => void; unavailable?: readonly AspectChoice[] }): JSX.Element {
  return <Field label="画幅" required>
    <RadioGroup value={value ?? ""} onValueChange={next => onChange(next as AspectChoice)} className="sw-aspect-group" aria-label="画幅">
      {ASPECT_CHOICES.map(choice => <Radio key={choice.value} value={choice.value} disabled={unavailable.includes(choice.value)}
        label={<span>{choice.label}<span className="ds-hint sw-aspect-hint"> {unavailable.includes(choice.value) ? NEXT_PERIOD : choice.hint}</span></span>} />)}
    </RadioGroup>
  </Field>;
}

/** 执行站点: 云端优先 (国际站, then 国内站) or one site; there is no local choice for a drama (product-spec 3.x: the local GPU is only the last fallback). */
export function SiteField({ value, onChange }: { value: SiteChoice | null; onChange: (value: SiteChoice) => void }): JSX.Element {
  return <Field label="执行站点" required hint="生成以 RunningHub 云端为主；本机只在云端都不可用时由系统兜底，不在这里选。">
    <RadioGroup value={value ?? ""} onValueChange={next => onChange(next as SiteChoice)} className="sw-aspect-group" aria-label="执行站点">
      {SITE_CHOICES.map(choice => <Radio key={choice.value} value={choice.value} label={<span>{choice.label}<span className="ds-hint sw-aspect-hint"> {choice.hint}</span></span>} />)}
    </RadioGroup>
  </Field>;
}

/** 本集预算上限: whole coins, the ceiling the paid gate keeps (a number the user types; never defaulted, because it is the user's spending limit). */
export function BudgetField({ value, onChange }: { value: string; onChange: (value: string) => void }): JSX.Element {
  const problem = value.trim() ? budgetProblem(value) : null;
  return <Field label="本集预算上限（币）" required error={problem ?? undefined} hint="每集最多花多少币；超过上限的步骤不会提交，会停下来等你决定加不加预算。">
    <Input inputMode="numeric" value={value} placeholder="例如 600" onChange={event => onChange(event.target.value)} />
  </Field>;
}

/** 集数: one episode in the first release; more are shown greyed. */
export function EpisodesField(): JSX.Element {
  return <Field label="集数" required hint={`第一期一次做 1 集；多集${NEXT_PERIOD}。`}>
    <Select value="1" onValueChange={() => undefined}>
      <option value="1">1 集</option>
      <option value="2" disabled>2 集及以上（{NEXT_PERIOD}）</option>
    </Select>
  </Field>;
}

/** 每集时长: every grid the contract solves (60, 90, 120 and 180 seconds) is open; any other length is shown greyed. */
export function SecondsField({ value, onChange }: { value: number | null; onChange: (value: number) => void }): JSX.Element {
  return <Field label="每集时长" required hint="短剧的段落格已按 60、90、120、180 秒备好；选哪个就按整秒生成，时间不够时先停在这一步等你决定。">
    <Select value={String(value ?? "")} onValueChange={next => onChange(Number(next))}>
      {EPISODE_SECONDS.map(seconds => <option key={seconds} value={seconds} disabled={!DRAMA_OPEN_SECONDS.includes(seconds)}>{seconds} 秒{DRAMA_OPEN_SECONDS.includes(seconds) ? "" : `（${NEXT_PERIOD}）`}</option>)}
    </Select>
  </Field>;
}

/** MV length is chosen before the start estimate is confirmed. */
export function LengthField({ value, onChange }: { value: MvLengthChoice; onChange: (value: MvLengthChoice) => void }): JSX.Element {
  return <Field label="MV 长度" required>
    <RadioGroup value={value} onValueChange={next => onChange(next as MvLengthChoice)} className="sw-aspect-group" aria-label="MV 长度">
      {MV_LENGTH_CHOICES.map(choice => <Radio key={choice.value} value={choice.value} label={<span>{choice.label}<span className="ds-hint sw-aspect-hint"> {choice.hint}</span></span>} />)}
    </RadioGroup>
  </Field>;
}

/** The confirmed singers of the library (read once; a failed read leaves only 自动匹配 and 纯场景). */
export function useReadySingers(): { singers: SingerOption[] | null; error: string | null } {
  const [state, setState] = useState<{ singers: SingerOption[] | null; error: string | null }>({ singers: null, error: null });
  useEffect(() => {
    let live = true;
    void sdk.assets.listSingers().then(list => { if (live) setState({ singers: readySingers(list.singers), error: null }); }, cause => { if (live) setState({ singers: [], error: `歌手库暂时读取不到：${formatApiError(cause)}` }); });
    return () => { live = false; };
  }, []);
  return state;
}

/** 歌手: auto-match by voice, one confirmed singer of the library, or none (a scene-only story MV). */
export function SingerField({ mode, onMode, singerId, onSinger, singers, error }: {
  mode: SingerMode; onMode: (mode: SingerMode) => void; singerId: string | null; onSinger: (id: string) => void; singers: SingerOption[] | null; error: string | null;
}): JSX.Element {
  return <Field label="歌手" required error={error ?? undefined} hint="歌手形象要先在「歌手库」确认；没有确认形象的歌手不能用。自动匹配时，没有合适的歌手会停下来等你确认形象。">
    <RadioGroup value={mode} onValueChange={next => onMode(next as SingerMode)} className="sw-aspect-group" aria-label="歌手">
      {SINGER_MODES.map(choice => <Radio key={choice.value} value={choice.value} disabled={choice.value === "fixed" && singers !== null && singers.length === 0}
        label={<span>{choice.label}<span className="ds-hint sw-aspect-hint"> {choice.value === "fixed" && singers !== null && singers.length === 0 ? "歌手库里还没有确认过形象的歌手" : choice.hint}</span></span>} />)}
    </RadioGroup>
    {mode === "fixed" && <Select value={singerId ?? ""} onValueChange={onSinger} aria-label="选一位歌手">
      <option value="">请选择</option>
      {singers?.map(singer => <option key={singer.subjectId} value={singer.subjectId}>{singer.name}</option>)}
    </Select>}
  </Field>;
}

/** 给导演的话: free words that go to the director as they are (optional). */
export function NotesField({ value, onChange }: { value: string; onChange: (value: string) => void }): JSX.Element {
  return <Field label="想对导演说的话" hint={`可不填，例如想要的氛围、不想出现的东西（${value.length} / ${NOTES_MAX} 字）`}>
    <Textarea value={value} rows={2} maxLength={NOTES_MAX + 50} onChange={event => onChange(event.target.value)} />
  </Field>;
}

/** 到分镜先停一下: an optional stop to look at the storyboard before the most expensive step (off by default). */
export function StoryboardStopField({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }): JSX.Element {
  return <Field label="分镜先让我看">
    <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} label="出完分镜先停下来等我确认，再做最花钱的那一步（不勾则自动往下做）" />
  </Field>;
}
