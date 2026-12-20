import "./generation-controls.css";
import { FormPopover } from "../../design-system/index.ts";
import { UiIcon } from "../../UiIcon.tsx";
import React, { useState, useEffect, useRef } from "react";
import { api } from "../../api.ts";
import { ToggleTag, Inline, ActionBar, FormSection, Field, FormGrid, Button, Input, Select, Textarea } from "../../design-system/index.ts";
import { DEFAULT_WORKFLOWS, IMAGE_EDIT_CAPABILITIES, IMAGE_EDIT_DEFAULT_WORKFLOWS, IMAGE_EDIT_LORAS as IMAGE_EDIT_LORA_DEFINITIONS, IMAGE_EDIT_LORA_TRIGGERS, imageEditCapabilityForWorkflow, LOCAL_IMAGE_2K_MEGAPIXELS, mediaMegapixels, type ImageEditCapability } from "@acp/contract";
import { type EditScene } from "@acp/contract/agent";
import { type WorkflowEntry } from "@acp/contract/workflows";
import { sizeForMegapixels, selectedMegapixelLabel } from "./media-settings.ts";
import { CLOUD_WORKFLOW_FIELDS, cloudWorkflowConfigured } from "./cloud-workflow-settings.ts";
import { GENERATION_DURATION_CAPABILITIES, geometryCapabilities, localImageGenerationDefaults, validGenerationDuration, type GeometryCapabilities, type DurationCapabilities } from "./generation-view-model.ts";
export { cloudWorkflowConfigured } from "./cloud-workflow-settings.ts";
const IMAGE_EDIT_LORAS = IMAGE_EDIT_LORA_DEFINITIONS.map(({ id, name }) => [id, name] as const);

export function MediaGeometryControl({ ratio, width, height, count, countUnit = "张", capabilities = geometryCapabilities("image"), onApply }: {
  ratio: string;
  width: number;
  height: number;
  count: number;
  countUnit?: "张" | "段";
  capabilities?: GeometryCapabilities;
  onApply: (values: { ratio: string; width: number; height: number; count: number }) => Promise<void>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draftRatio, setDraftRatio] = useState(ratio);
  const [draftMegapixels, setDraftMegapixels] = useState<number | null>(null);
  const [draftCount, setDraftCount] = useState(count);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const triggerRef = useRef<HTMLDivElement>(null);
  const close = React.useCallback(() => { if (!busy) setOpen(false); }, [busy]);
  const preview = draftMegapixels === null ? [width, height] as [number, number] : sizeForMegapixels(draftRatio, draftMegapixels);
  const openMenu = () => {
    if (open) { setOpen(false); return; }
    setDraftRatio(ratio);
    setDraftMegapixels(null);
    setDraftCount(count);
    setError("");
    setOpen(true);
  };
  const commit = async () => {
    setBusy(true);
    setError("");
    try {
      await onApply({ ratio: draftRatio, width: preview[0], height: preview[1], count: draftCount });
      setOpen(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="nop-combined-control" ref={triggerRef}>
    <Button variant="quiet" size="sm" disabled={busy} type="button" className="nop-combined-trigger" aria-label={`画面设置 ${ratio} · ${selectedMegapixelLabel(ratio, width, height)} · ${width}×${height} · ${count} ${countUnit}`} aria-expanded={open} aria-haspopup="dialog" onClick={openMenu}>
      <span>{ratio}</span><span className="ds-hint">·</span><span>{selectedMegapixelLabel(ratio, width, height)}</span><span className="ds-hint">·</span><span>{width}×{height}</span><span className="ds-hint">·</span><span>{count} {countUnit}</span><UiIcon name="chevronDown" size={14} />
    </Button>
    {open && <FormPopover aria-busy={busy} width={432} onClose={close} anchorRef={triggerRef} className="nop-combined-popover" role="dialog" aria-label="画面设置">
      <FormSection title="选择比例">
      <div className="nop-ratio-grid">{capabilities.ratios.map(([value, text, rw, rh]) => <Button type="button" key={value} variant={draftRatio === value ? "ivory" : "default"} aria-pressed={draftRatio === value} onClick={() => { setDraftMegapixels(draftMegapixels ?? (selectedMegapixelLabel(ratio, width, height) === "2K" ? LOCAL_IMAGE_2K_MEGAPIXELS : mediaMegapixels(width, height))); setDraftRatio(value); }}><span className="nop-ratio-shape" style={{ width: Math.round(Math.min(26, 18 * rw / rh)), height: Math.round(Math.min(18, 26 * rh / rw)) }} /><span>{text}</span></Button>)}</div></FormSection>
      <FormSection title="选择像素量与分辨率">
      <div className="nop-tier-grid">{capabilities.megapixels.map((targetMp) => { const [w, h] = sizeForMegapixels(draftRatio, targetMp); const active = preview[0] === w && preview[1] === h; return <Button type="button" key={targetMp} variant={active ? "ivory" : "default"} aria-pressed={active} onClick={() => setDraftMegapixels(targetMp)}><strong>{targetMp === LOCAL_IMAGE_2K_MEGAPIXELS ? "2K" : `${targetMp} MP`}</strong><small>{w}×{h}</small></Button>; })}</div></FormSection>
      <FormSection title="生成数量">
      <div className="nop-count-grid">{capabilities.counts.map((value) => <Button type="button" key={value} variant={draftCount === value ? "ivory" : "default"} aria-pressed={draftCount === value} onClick={() => setDraftCount(value)}>{value}</Button>)}</div></FormSection>
      {error && <p className="nop-popover-error" role="alert">{error}</p>}
      <ActionBar className="nop-composed-footer" status={<span>{draftRatio} · {selectedMegapixelLabel(draftRatio, preview[0], preview[1])} · {preview[0]}×{preview[1]} · {draftCount} {countUnit}</span>} leading={<Button size="sm" disabled={busy} onClick={close}>取消</Button>}><Button variant="primary" size="sm" busy={busy} onClick={() => void commit()}>{busy ? "保存中…" : "完成"}</Button></ActionBar>
    </FormPopover>}
  </div>;
}

export function DurationControl({ kind, seconds, capabilities = GENERATION_DURATION_CAPABILITIES[kind], onApply }: { kind: "video" | "music"; seconds: number; capabilities?: DurationCapabilities; onApply: (seconds: number) => Promise<void> }): JSX.Element {
  const { minimum, maximum } = capabilities;
  const label = kind === "video" ? "视频" : "音乐";
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(seconds.toFixed(2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const triggerRef = useRef<HTMLDivElement>(null);
  const close = React.useCallback(() => { if (!busy) setOpen(false); }, [busy]);
  const value = Number(draft);
  const valid = validGenerationDuration(draft, capabilities);
  const commit = async () => {
    if (!valid) { setError(`时长请输入 ${minimum.toFixed(2)}–${maximum.toFixed(2)} 秒，最多两位小数`); return; }
    setBusy(true);
    setError("");
    try { await onApply(Number(value.toFixed(2))); setOpen(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="nop-combined-control" ref={triggerRef}>
    <Button variant="quiet" size="sm" disabled={busy} type="button" className="nop-combined-trigger" aria-label={`${label}时长 ${seconds.toFixed(2)} 秒`} aria-expanded={open} aria-haspopup="dialog" onClick={() => { if (open) setOpen(false); else { setDraft(seconds.toFixed(2)); setError(""); setOpen(true); } }}>{seconds.toFixed(2)} 秒<UiIcon name="chevronDown" size={14} /></Button>
    {open && <FormPopover aria-busy={busy} width={340} onClose={close} anchorRef={triggerRef} className="nop-combined-popover nop-duration-popover" role="dialog" aria-label={`${label}时长设置`}>
      <label htmlFor={`nop-${kind}-duration-range`}>选择{label}生成时长</label>
      <div className="nop-duration-row"><input id={`nop-${kind}-duration-range`} type="range" min={minimum} max={maximum} step={0.01} value={valid ? value : minimum} onChange={(event) => setDraft(Number(event.target.value).toFixed(2))} aria-label={`拖动设置${label}时长`} /><div className="nop-duration-number"><Input type="number" min={minimum} max={maximum} step={0.01} value={draft} onChange={(event) => setDraft(event.target.value)} aria-label={`手动输入${label}时长`} /><span>秒</span></div></div>
      <div className="nop-duration-ticks"><span>{minimum}</span><span>{(minimum + maximum) / 2}</span><span>{maximum}</span></div>
      {error && <p className="nop-popover-error" role="alert">{error}</p>}
      <ActionBar className="nop-composed-footer" status={<span>当前设置 {valid ? `${value.toFixed(2)} 秒` : "待填写"}</span>} leading={<Button size="sm" disabled={busy} onClick={close}>取消</Button>}><Button variant="primary" size="sm" busy={busy} onClick={() => void commit()}>{busy ? "保存中…" : "完成"}</Button></ActionBar>
    </FormPopover>}
  </div>;
}

export function ImageGenerationControl({ values, workflows, localGpuEnabled = false, onApply }: {
  values: Record<string, unknown>;
  workflows: WorkflowEntry[];
  /** The Runtime has the local GPU switched on. Off (or unknown): the local choices disappear, except where the node already uses them. */
  localGpuEnabled?: boolean;
  onApply: (values: Record<string, unknown>) => Promise<void>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [options, setOptions] = useState<WorkflowEntry[]>([]);
  const [mappingExpanded, setMappingExpanded] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const close = React.useCallback(() => { if (!busy) setOpen(false); }, [busy]);
  const mode = draft.mode ?? "import";
  const backend = draft.preferred_backend ?? (localGpuEnabled ? "comfyui" : "runninghub");
  const capability = (draft.image_edit_capability ?? "regular_edit") as ImageEditCapability;
  const selectedWorkflow = [...options, ...workflows, ...DEFAULT_WORKFLOWS].find((item) => item.workflow_id === (draft.workflow_id ?? ""));
  // Text-to-image is Krea 2 only; Qwen Image 2.1 only edits (user 2026-11-07).
  const model = "krea2";
  const allModeLabels: Record<string, string> = { import: "导入图片", text_to_image: "文生图", image_to_image: "图生图", image_edit: "图像编辑" };
  // Image-to-image and editing have no cloud route on the canvas: they are offered only with the local GPU, or where the node already uses them.
  const modeLabels: Record<string, string> = Object.fromEntries(Object.entries(allModeLabels).filter(([value]) => localGpuEnabled || value === "import" || value === "text_to_image" || value === String(values.mode ?? "import") || value === mode));
  const summaryMode = String(values.mode ?? "import");
  const summaryBackend = String(values.preferred_backend ?? (localGpuEnabled ? "comfyui" : "runninghub"));
  const summaryWorkflow = [...workflows, ...DEFAULT_WORKFLOWS].find((item) => item.workflow_id === values.workflow_id);
  const summaryModel = summaryMode === "text_to_image" ? "Krea 2" : "Qwen 2.1";
  const summaryCapability = values.image_edit_capability ?? (summaryWorkflow ? imageEditCapabilityForWorkflow(summaryWorkflow) : undefined) ?? "regular_edit";
  const summaryLabel = summaryMode === "image_edit" ? IMAGE_EDIT_CAPABILITIES.find((item) => item.id === summaryCapability)?.name ?? "图像编辑" : allModeLabels[summaryMode] ?? summaryMode;
  const summary = summaryMode === "import" ? "导入图片" : `${summaryLabel} · ${summaryBackend === "runninghub" ? "RunningHub" : `${summaryModel} · 本地 GPU`}`;
  useEffect(() => {
    if (!open || mode === "import" || backend === "runninghub") return;
    let active = true;
    void api.getWorkflows({ task_type: mode, capability_id: mode === "image_edit" ? capability : undefined, edit_scene: mode === "image_edit" && capability === "regular_edit" ? draft.edit_scene as EditScene : undefined })
      .then((result) => { if (active) setOptions(result.workflows); })
      .catch(() => { if (active) setOptions([]); });
    return () => { active = false; };
  }, [open, mode, backend, draft.edit_scene, capability]);
  const available = [...options, ...workflows, ...DEFAULT_WORKFLOWS]
    .filter((item, index, all) => all.findIndex((candidate) => candidate.workflow_id === item.workflow_id) === index)
    .filter((item) => item.enabled && item.task_types.includes(mode as WorkflowEntry["task_types"][number])
      && (mode !== "image_edit" || imageEditCapabilityForWorkflow(item) === capability)
      && (mode !== "image_edit" || capability !== "regular_edit" || item.edit_scenes.length === 0 || item.edit_scenes.includes((draft.edit_scene ?? "instruct") as EditScene))
      && (mode !== "text_to_image" || item.model === model));
  const pickMode = (nextMode: string) => {
    const nextBackend = nextMode === "text_to_image" ? backend : "comfyui";
    const nextWorkflow = nextMode === "text_to_image" ? "krea2_turbo_t2i_i2i"
      : nextMode === "image_edit" ? IMAGE_EDIT_DEFAULT_WORKFLOWS[capability] : "qwen_edit_basic";
    setDraft((current) => ({ ...current, mode: nextMode, preferred_backend: nextBackend,
      workflow_id: nextWorkflow, profile_ref: nextBackend === "runninghub" ? "runninghub.workflow"
        : nextMode === "image_to_image" ? "qwen.i2i" : nextMode === "image_edit" ? "image-edit.qwen.standard"
          : "krea.turbo" }));
  };
  const workflowChoices = <><FormSection title="工作流实现"><div className="nop-generation-workflows">{available.map((item) => <Button key={item.workflow_id} type="button" className={draft.workflow_id === item.workflow_id ? "is-active" : ""} aria-pressed={draft.workflow_id === item.workflow_id} onClick={() => setDraft((current) => ({ ...current, workflow_id: item.workflow_id, profile_ref: item.model === "qwen-2.1" && mode !== "text_to_image" ? mode === "image_to_image" ? "qwen.i2i" : "image-edit.qwen.standard" : "krea.turbo" }))}><span>{item.name}</span>{draft.workflow_id === item.workflow_id && <UiIcon name="check" size={14} />}</Button>)}</div></FormSection></>;
  const commit = async () => {
    const next: Record<string, unknown> = { mode };
    if (mode !== "import") {
      next.preferred_backend = backend;
      next.profile_ref = backend === "runninghub" ? "runninghub.workflow" : draft.profile_ref;
      if (backend !== "runninghub") next.workflow_id = draft.workflow_id;
      if (mode === "image_edit") {
        next.edit_scene = draft.edit_scene ?? "instruct";
        next.image_edit_capability = capability;
        if (capability === "high_res_local_edit") {
          const crop = Number(draft.crop_size ?? 768);
          if (!Number.isInteger(crop) || crop < 64 || crop > 8192 || crop % 32 !== 0) { setError("局部处理边长请输入64–8192之间的32倍数"); return; }
          next.crop_size = crop;
          for (const [key, fallback] of [["mask_expand_pixels", 50], ["mask_blend_pixels", 32]] as const) {
            const pixels = Number(draft[key] ?? fallback);
            if (!Number.isInteger(pixels) || pixels < 0 || pixels > 256) { setError("遮罩扩展和边缘柔化请输入0–256的整数"); return; }
            next[key] = pixels;
          }
          const context = Number(draft.context_expand_factor ?? 1.2);
          if (!Number.isFinite(context) || context < 1 || context > 8) { setError("参考范围请输入1–8之间的倍数"); return; }
          next.context_expand_factor = context;
          if (draft.mask_material_id?.trim()) next.mask_material_id = draft.mask_material_id.trim();
        }
        if (capability === "outpaint") {
          const extent = Object.fromEntries(["left", "top", "right", "bottom", "feathering"].map((key) => [key, Number(draft[`outpaint_${key}`] ?? (key === "left" || key === "right" ? 304 : key === "bottom" ? 104 : 0))]));
          if (Object.values(extent).some((value) => !Number.isInteger(value) || value < 0 || value > 8192) || !["left", "top", "right", "bottom"].some((key) => extent[key]! > 0)) { setError("扩展像素须为0–8192的整数，至少一个方向大于0"); return; }
          next.outpaint = extent;
        }
        const stack = IMAGE_EDIT_LORAS.filter(([id]) => draft[`lora_${id}`] === "true").map(([asset_id]) => ({ asset_id, strength: Number(draft[`strength_${asset_id}`] ?? 1),
          ...(draft[`trigger_${asset_id}`] !== undefined && draft[`trigger_${asset_id}`] !== IMAGE_EDIT_LORA_TRIGGERS[asset_id]?.text ? { trigger_text: draft[`trigger_${asset_id}`] } : {}),
          ...(draft[`subject_${asset_id}`]?.trim() ? { trigger_subject: draft[`subject_${asset_id}`]!.trim() } : {}),
        }));
        if (stack.some(({ strength }) => !Number.isFinite(strength) || strength < 0 || strength > 2)) { setError("LoRA强度请输入0–2之间的数值"); return; }
        if (stack.some((item) => item.strength !== 0 && item.trigger_text?.trim() === "" && IMAGE_EDIT_LORA_TRIGGERS[item.asset_id]?.mode === "required")) { setError("已确认需要触发词的 LoRA 不能清空提示模板"); return; }
        next.lora_stack = stack;
      }
      if (backend === "runninghub") {
        for (const { key } of CLOUD_WORKFLOW_FIELDS.image) next[key] = String(draft[key] ?? "").trim();
        if (!cloudWorkflowConfigured("image", next)) { setMappingExpanded(true); setError("请填写有效的 RunningHub 工作流 ID 和提示词节点 ID"); return; }
      }
      if (backend === "comfyui" && !available.some((item) => item.workflow_id === next.workflow_id)) { setError("请选择当前模式可用的工作流"); return; }
    }
    setBusy(true); setError("");
    try { await onApply({ ...next, ...localImageGenerationDefaults(values, next) }); setOpen(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="nop-combined-control" ref={triggerRef}>
    <Button variant="quiet" size="sm" disabled={busy} type="button" className="nop-combined-trigger nop-generation-trigger" aria-label={`图片生成配置 ${summary}`} aria-expanded={open} aria-haspopup="dialog" onClick={() => {
      if (open) { setOpen(false); return; }
      const savedLoras = Array.isArray(values.lora_stack) ? values.lora_stack as { asset_id: string; strength: number; trigger_text?: string; trigger_subject?: string }[] : [];
      const extent = values.outpaint && typeof values.outpaint === "object" ? values.outpaint as Record<string, unknown> : {};
      setDraft({ ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value ?? "")])),
        image_edit_capability: String(summaryCapability),
        ...Object.fromEntries(IMAGE_EDIT_LORAS.map(([id]) => [`lora_${id}`, String(savedLoras.some((entry) => entry.asset_id === id))])),
        ...Object.fromEntries(savedLoras.map(({ asset_id, strength }) => [`strength_${asset_id}`, String(strength)])),
        ...Object.fromEntries(savedLoras.filter((item) => item.trigger_text !== undefined).map(({ asset_id, trigger_text }) => [`trigger_${asset_id}`, trigger_text!])),
        ...Object.fromEntries(savedLoras.filter((item) => item.trigger_subject !== undefined).map(({ asset_id, trigger_subject }) => [`subject_${asset_id}`, trigger_subject!])),
        ...Object.fromEntries(Object.entries(extent).map(([key, value]) => [`outpaint_${key}`, String(value)])),
      });
      setOptions(workflows);
      setMappingExpanded(!cloudWorkflowConfigured("image", values));
      setError(""); setOpen(true);
    }}><span>{summary}</span><UiIcon name="chevronDown" size={14} /></Button>
    {open && <FormPopover aria-busy={busy} width={420} onClose={close} anchorRef={triggerRef} className="nop-combined-popover nop-generation-popover nop-image-generation-popover" role="dialog" aria-label="图片生成配置">
      <strong>图片配置</strong>
      <FormSection title="处理方式">
      <Inline >{Object.entries(modeLabels).map(([value, label]) => <ToggleTag key={value} type="button"  pressed={mode === value} onClick={() => pickMode(value)}>{label}</ToggleTag>)}</Inline></FormSection>
      {mode !== "import" && <>
        <FormSection title="执行位置">
        <Inline >{([ ...(localGpuEnabled || backend === "comfyui" ? [["comfyui", "本地 GPU"]] : []), ...(mode === "text_to_image" ? [["runninghub", "RunningHub"]] : []) ] as string[][]).map(([value, label]) => <ToggleTag key={value} type="button"  pressed={backend === value} onClick={() => { setDraft((current) => ({ ...current, preferred_backend: value!, profile_ref: value === "runninghub" ? "runninghub.workflow" : mode === "text_to_image" ? "krea.turbo" : mode === "image_to_image" ? "qwen.i2i" : "image-edit.qwen.standard" })); if (value === "runninghub" && !cloudWorkflowConfigured("image", draft)) setMappingExpanded(true); }}>{label}</ToggleTag>)}</Inline></FormSection>
        {mode === "image_edit" && <>
          <FormSection title="图像编辑功能"><Inline >{IMAGE_EDIT_CAPABILITIES.map(({ id, name }) => <ToggleTag key={id} type="button"  pressed={capability === id} onClick={() => setDraft((current) => ({ ...current, image_edit_capability: id, workflow_id: IMAGE_EDIT_DEFAULT_WORKFLOWS[id] }))}>{name}</ToggleTag>)}</Inline></FormSection>
          {workflowChoices}
          {capability === "regular_edit" && <><FormSection title="编辑意图"><Inline >{([ ["instruct", "指令改图"], ["head_swap", "换头"], ["outfit_swap", "换身"], ["multi_ref", "多参考合成"], ["background", "换背景"] ] as const).map(([value, label]) => <ToggleTag key={value} type="button"  pressed={(draft.edit_scene ?? "instruct") === value} onClick={() => setDraft((current) => ({ ...current, edit_scene: value, workflow_id: IMAGE_EDIT_DEFAULT_WORKFLOWS.regular_edit }))}>{label}</ToggleTag>)}</Inline></FormSection></>}
          {capability === "high_res_local_edit" && <FormGrid className="nop-local-edit-fields"><Field label="局部处理边长（像素）"><Input type="number" min={64} max={8192} step={32} value={draft.crop_size ?? "768"} onChange={(event) => setDraft((current) => ({ ...current, crop_size: event.target.value }))} /></Field>{([ ["mask_expand_pixels", "遮罩扩展（像素）", "50"], ["mask_blend_pixels", "边缘柔化（像素）", "32"] ] as const).map(([key, label, fallback]) => <Field key={key} label={label}><Input type="number" min={0} max={256} step={1} value={draft[key] ?? fallback} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} /></Field>)}<Field label="参考范围（倍数）"><Input type="number" min={1} max={8} step={0.1} value={draft.context_expand_factor ?? "1.2"} onChange={(event) => setDraft((current) => ({ ...current, context_expand_factor: event.target.value }))} /></Field><small>白色遮罩区域会被编辑后拼回原图。严格限制范围时，遮罩扩展设为0；换身时调大参考范围，让模型看到完整人物。</small></FormGrid>}
          {capability === "outpaint" && <FormGrid className="nop-outpaint-fields">{([ ["left", "向左"], ["top", "向上"], ["right", "向右"], ["bottom", "向下"], ["feathering", "边缘羽化"] ] as const).map(([key, label]) => <Field key={key} label={<> {label}（像素） </>}><Input type="number" min={0} max={8192} step={1} value={draft[`outpaint_${key}`] ?? (key === "left" || key === "right" ? "304" : key === "bottom" ? "104" : "0")} onChange={(event) => setDraft((current) => ({ ...current, [`outpaint_${key}`]: event.target.value }))} /></Field>)}</FormGrid>}
          <details className="nop-image-edit-loras"><summary>可选 LoRA · {IMAGE_EDIT_LORAS.filter(([id]) => draft[`lora_${id}`] === "true").length} 项<UiIcon name="chevronDown" size={14} /></summary><Inline >{IMAGE_EDIT_LORAS.map(([id, name]) => <ToggleTag type="button" key={id} pressed={draft[`lora_${id}`] === "true"}  onClick={() => setDraft((current) => ({ ...current, [`lora_${id}`]: current[`lora_${id}`] === "true" ? "false" : "true" }))}>{name}</ToggleTag>)}</Inline><FormGrid >{IMAGE_EDIT_LORAS.filter(([id]) => draft[`lora_${id}`] === "true").map(([id, name]) => <Field key={id} label={<> {name}强度 </>}><Input type="number" min={0} max={2} step={0.05} value={draft[`strength_${id}`] ?? "1"} onChange={(event) => setDraft((current) => ({ ...current, [`strength_${id}`]: event.target.value }))} /></Field>)}</FormGrid></details>
          {capability === "regular_edit" && (draft["lora_qwen21.head_swap"] === "true" || draft["lora_qwen21.body_swap"] === "true") && <small className="nop-edit-guidance">需要只换头或只换身时，选择高分局部编辑并用遮罩限定范围，避免改变其他区域。</small>}
          {IMAGE_EDIT_LORAS.filter(([id]) => draft[`lora_${id}`] === "true").map(([id, name]) => {
            const trigger = IMAGE_EDIT_LORA_TRIGGERS[id];
            return <div className="nop-lora-trigger" key={id}>{trigger?.mode === "not_required" ? <small>{name}：作者已确认无需专用触发词。</small> : <Field label={<> {name} · 触发词／提示模板 </>}><Textarea rows={3} aria-label={`${name}触发词`} value={draft[`trigger_${id}`] ?? trigger?.text ?? ""} onChange={(event) => setDraft((current) => ({ ...current, [`trigger_${id}`]: event.target.value }))} /><small>执行时自动加入，已有相同内容不会重复添加。</small></Field>}{id === "qwen21.fusion" && <Field label="融合对象"><Input aria-label="融合对象" value={draft[`subject_${id}`] ?? ""} placeholder="默认使用参考图中的主体" onChange={(event) => setDraft((current) => ({ ...current, [`subject_${id}`]: event.target.value }))} /></Field>}</div>;
          })}
        </>}
        {backend === "comfyui" && <>
          {mode === "text_to_image" && <><FormSection title="模型"><Inline ><ToggleTag type="button"  pressed>Krea 2</ToggleTag></Inline></FormSection></>}
          {mode !== "image_edit" && workflowChoices}
        </>}
        {backend === "runninghub" && <><FormSection title="工作流"><div className="nop-generation-workflow-summary"><UiIcon name="workflow" size={16} /><div><strong>RunningHub 文生图</strong><small>{cloudWorkflowConfigured("image", draft) ? "云端工作流已就绪" : "配置工作流和提示词输入"}</small></div><Button type="button" aria-label={mappingExpanded ? "收起工作流映射" : "编辑工作流映射"} aria-expanded={mappingExpanded} onClick={() => setMappingExpanded((current) => !current)}><UiIcon name="chevronDown" size={15} /></Button></div></FormSection>{mappingExpanded && <FormGrid >{CLOUD_WORKFLOW_FIELDS.image.map(({ key, label }) => <Field key={key} label={label}><Input type="text" inputMode="numeric" value={draft[key] ?? ""} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} aria-label={label} /></Field>)}</FormGrid>}</>}
      </>}
      {error && <p className="nop-popover-error" role="alert">{error}</p>}
      <ActionBar className="nop-composed-footer" status={<span>{mode === "import" ? "导入图片" : `${allModeLabels[mode]} · ${backend === "runninghub" ? "RunningHub" : selectedWorkflow?.name ?? "请选择工作流"}`}</span>} leading={<Button size="sm" disabled={busy} onClick={close}>取消</Button>}><Button variant="primary" size="sm" busy={busy} onClick={() => void commit()}>{busy ? "保存中…" : "完成"}</Button></ActionBar>
    </FormPopover>}
  </div>;
}

