import { FormPopover } from "../../design-system/index.ts";
import React, { useRef, useState } from "react";
import { ActionBar, Button, Field, FormGrid, FormSection, Inline, Input, Stack } from "../../design-system/index.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { CLOUD_WORKFLOW_FIELDS, cloudWorkflowConfigured } from "../node-ops/cloud-workflow-settings.ts";
import { LocalVideoTier, LOCAL_VIDEO_PRESETS, localVideoDimensions } from "@acp/contract/video";

export function VideoGenerationControl({ values, localH3Enabled, localGpuEnabled = false, onApply }: {
  values: Record<string, unknown>;
  localH3Enabled: boolean;
  /** The Runtime has the local GPU switched on. Off (or unknown): the local choice disappears, except where the node already uses it. */
  localGpuEnabled?: boolean;
  onApply: (values: Record<string, unknown>) => Promise<void>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mappingExpanded, setMappingExpanded] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const close = React.useCallback(() => { if (!busy) setOpen(false); }, [busy]);
  const mode = draft.mode ?? "import";
  const backend = draft.preferred_backend ?? (localGpuEnabled ? "comfyui" : "runninghub");
  const summary = values.mode === "first_frame_to_video"
    ? `首帧生成视频 · ${(values.preferred_backend ?? (localGpuEnabled ? "comfyui" : "runninghub")) === "runninghub" ? "RunningHub" : "本地 H3"}` : "导入视频";
  const cameraFields = [
    { key: "shot_size", label: "景别", choices: [["auto", "由提示词决定"], ["wide", "全景"], ["medium", "中景"], ["closeup", "特写"]] },
    { key: "camera_angle", label: "机位", choices: [["auto", "由提示词决定"], ["eye", "平视"], ["high", "俯拍"], ["low", "仰拍"]] },
    { key: "camera_move", label: "运镜", choices: [["auto", "由提示词决定"], ["static", "固定"], ["push", "推近"], ["orbit", "环绕"], ["pan", "横移"]] },
  ] as const;
  const commit = async () => {
    const next: Record<string, unknown> = { mode };
    if (mode === "first_frame_to_video") {
      next.preferred_backend = backend;
      next.profile_ref = backend === "runninghub" ? "runninghub.h3.workflow" : "video.h3.standard";
      for (const field of cameraFields) next[field.key] = draft[field.key] || "auto";
      if (backend === "runninghub") {
        for (const { key } of CLOUD_WORKFLOW_FIELDS.video) next[key] = String(draft[key] ?? "").trim();
        if (!cloudWorkflowConfigured("video", next)) { setMappingExpanded(true); setError("请填写有效的云端工作流及提示词、首帧和时长节点 ID"); return; }
        if (CLOUD_WORKFLOW_FIELDS.video.some(({ key, required }) => !required && next[key] && !/^\d+$/.test(String(next[key])))) {
          setError("可选节点 ID 只能填写数字"); return;
        }
      } else {
        const tier = LocalVideoTier.parse(values.local_video_tier ?? "production");
        const [width, height] = localVideoDimensions(tier, String(values.aspect_ratio ?? "16:9"));
        Object.assign(next, { local_video_tier: tier, width, height, steps: LOCAL_VIDEO_PRESETS[tier].steps });
      }
    }
    setBusy(true); setError("");
    try { await onApply(next); setOpen(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="nop-combined-control" ref={triggerRef}>
    <Button variant="quiet" size="sm" disabled={busy} type="button" className="nop-combined-trigger nop-generation-trigger" aria-label={`视频生成配置 ${summary}`} aria-expanded={open} aria-haspopup="dialog" onClick={() => {
      if (open) { setOpen(false); return; }
      setDraft(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value ?? "")])));
      setMappingExpanded(!cloudWorkflowConfigured("video", values));
      setError(""); setOpen(true);
    }}><span>{summary}</span><UiIcon name="chevronDown" size={14} /></Button>
    {open && <FormPopover aria-busy={busy} width={520} onClose={close} anchorRef={triggerRef} className="nop-combined-popover nop-generation-popover nop-video-generation-popover" role="dialog" aria-label="视频生成配置">
      <strong>视频配置</strong>
      <FormSection title="处理方式">
      <Inline>{([ ["import", "导入视频"], ["first_frame_to_video", "首帧生成视频"] ] as const).map(([value, label]) => <Button key={value} type="button" className={mode === value ? "is-active" : ""} aria-pressed={mode === value} onClick={() => setDraft((current) => ({ ...current, mode: value }))}>{label}</Button>)}</Inline></FormSection>
      {mode === "first_frame_to_video" && <>
        <FormSection title="执行位置">
        <Inline>{([ ...(localGpuEnabled || backend === "comfyui" ? [["comfyui", localH3Enabled ? "本地 GPU" : "本地 GPU · 运行时启动"] as const] : []), ["runninghub", "RunningHub"] as const ]).map(([value, label]) => <Button key={value} type="button" className={backend === value ? "is-active" : ""} aria-pressed={backend === value} onClick={() => { setDraft((current) => ({ ...current, preferred_backend: value })); if (value === "runninghub" && !cloudWorkflowConfigured("video", draft)) setMappingExpanded(true); }}>{label}</Button>)}</Inline></FormSection>
        <label>工作流</label>
        {backend === "comfyui" ? <div className="nop-generation-workflow-summary"><UiIcon name="workflow" size={16} /><div><strong>MiniMax H3</strong><small>首帧生成视频</small></div></div>
          : <><div className="nop-generation-workflow-summary"><UiIcon name="workflow" size={16} /><div><strong>MiniMax H3 · RunningHub</strong><small>{cloudWorkflowConfigured("video", draft) ? "首帧生成 · 云端工作流已就绪" : "配置云端工作流输入"}</small></div><Button type="button" aria-label={mappingExpanded ? "收起工作流映射" : "编辑工作流映射"} aria-expanded={mappingExpanded} onClick={() => setMappingExpanded((current) => !current)}><UiIcon name="chevronDown" size={15} /></Button></div>
            {mappingExpanded && <FormGrid>{CLOUD_WORKFLOW_FIELDS.video.map(({ key, label, required }) => <Field key={key} label={label} required={required}><Input type="text" inputMode="numeric" value={draft[key] ?? ""} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} aria-label={label} /></Field>)}</FormGrid>}</>}
        <label>镜头配置</label>
        <Stack>{cameraFields.map(({ key, label, choices }) => <FormSection key={key} title={label}><Inline>{choices.map(([value, text]) => <Button key={value} type="button" className={(draft[key] || "auto") === value ? "is-active" : ""} aria-pressed={(draft[key] || "auto") === value} onClick={() => setDraft((current) => ({ ...current, [key]: value }))}>{text}</Button>)}</Inline></FormSection>)}</Stack>
      </>}
      {error && <p className="nop-popover-error" role="alert">{error}</p>}
      <ActionBar status={<span>{mode === "import" ? "导入视频" : `首帧生成视频 · ${backend === "runninghub" ? "RunningHub" : "本地 H3"}`}</span>} leading={<Button size="sm" disabled={busy} onClick={close}>取消</Button>}><Button size="sm" variant="primary" type="button" disabled={busy} onClick={() => void commit()}>{busy ? "保存中…" : "完成"}</Button></ActionBar>
    </FormPopover>}
  </div>;
}
