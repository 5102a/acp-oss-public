import "../node-ops/generation-controls.css";
import { FormPopover, ToggleTag } from "../../design-system/index.ts";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { portsForNodeConfig } from "@acp/contract";
import { MusicJobInputReferences } from "@acp/contract/music";
import { api, registerLocalMaterialFile, materialDownloadUrl, type MaterialV2View, type WorkflowDetail, type WorkflowSummary } from "../../api.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { Inline, ActionBar, FormSection, Textarea, Field, Input, Select, FormGrid, Button } from "../../design-system/index.ts";
import { isAsrIOSchema, validateAsrInputOverrides } from "../node-ops/asr-inputs.ts";
import { AsrParameterInput } from "../node-ops/AsrParameterInput.tsx";
import { isMusicJobIOSchema, MUSIC_ARTIFACT_LABELS } from "../music/music-artifacts.ts";
import { DEPTH_CLOUD_BINDINGS, depthBuiltinId } from './depth-bindings.ts';

type Draft = { workflowId: string; revision: string; backend: "comfyui" | "runninghub"; cloudId: string; region?: 'cn' | 'international'; inputs: Record<string, string>; musicInputs?: { plan_bundle?: { material_id: string; sha256: string }; edited_abc?: { material_id: string; sha256: string } } };

export function workflowGenerationSettings(detail: Pick<WorkflowDetail, "workflow_id" | "revision" | "io_schema">, draft: Draft, connected: ReadonlySet<string>): Record<string, unknown> {
  if (!Number.isInteger(Number(draft.revision)) || Number(draft.revision) < 1 || detail.revision !== Number(draft.revision) || detail.workflow_id !== draft.workflowId) throw new Error("请选择一个已加载的固定工作流版本");
  const overrides: Record<string, unknown> = {};
  if (isMusicJobIOSchema(detail.io_schema)) throw new Error("旧YuE2工作流只读；新歌曲请使用音乐工作区");
  for (const port of detail.io_schema.inputs) {
    if (connected.has(port.port)) continue;
    const raw = draft.inputs[port.port];
    if (raw !== undefined && raw !== "" && ["scalar.text", "scalar.number"].includes(port.type)) {
      if (port.type === "scalar.number") {
        const number = Number(raw);
        if (!Number.isFinite(number)) throw new Error(`${port.label || port.port} 请输入有效数字`);
        overrides[port.port] = number;
      } else overrides[port.port] = raw;
    }
    // Saving establishes named handles first. Requiring an upstream edge here
    // would prevent a new workflow's required media inputs from ever connecting.
    // Execution validates missing required values against this fixed IO schema.
  }
  if (isAsrIOSchema(detail.io_schema)) {
    if (draft.backend !== "comfyui") throw new Error("R2T2 语音识别当前使用本地 ComfyUI；RunningHub 执行映射尚未接入");
    validateAsrInputOverrides(detail.io_schema, overrides);
  }
  const config = { workflow_id: detail.workflow_id, workflow_revision: detail.revision, backend_id: draft.backend,
    ...(draft.region ? { runninghub_region: draft.region } : {}),
    ...(draft.cloudId.trim() ? { runninghub_workflow_id: draft.cloudId.trim() } : {}), io_schema: detail.io_schema, instance_overrides: overrides };
  portsForNodeConfig("workflow.new", config);
  return { workflow_id: detail.workflow_id, workflow_revision: detail.revision, backend: draft.backend === "runninghub" ? "cloud" : "local",
    ...(draft.region ? { runninghub_region: draft.region } : {}),
    runninghub_workflow_id: draft.cloudId.trim() || undefined, io_schema: detail.io_schema, instance_overrides: overrides };
}

export function WorkflowGenerationControl({ projectId, nodeId, values, localGpuEnabled = false, onApply }: {
  projectId: string; nodeId: string; values: Record<string, unknown>;
  /** The Runtime has the local GPU switched on. Off (or unknown): the local choice disappears, except where the node already uses it. */
  localGpuEnabled?: boolean;
  onApply: (settings: Record<string, unknown>) => Promise<void>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ workflowId: "", revision: "", backend: localGpuEnabled ? "comfyui" : "runninghub", cloudId: "", inputs: {} });
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [detail, setDetail] = useState<WorkflowDetail | null>(null);
  const [connected, setConnected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [musicMaterials, setMusicMaterials] = useState<MaterialV2View[]>([]);
  const [abcBaseline, setAbcBaseline] = useState("");
  const triggerRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { if (!busy) setOpen(false); }, [busy]);
  const name = workflows.find((entry) => entry.workflow_id === String(values.workflow_id))?.name ?? "工作流配置";
  const isAsr = isAsrIOSchema(detail?.io_schema ?? values.io_schema as WorkflowDetail["io_schema"] | undefined);
  const isMusic = isMusicJobIOSchema(detail?.io_schema ?? values.io_schema as WorkflowDetail["io_schema"] | undefined);
  const savedLocal = values.backend === "comfyui" || values.backend === "local" || (values.backend === undefined && localGpuEnabled);
  const savedBackend = savedLocal ? "本地 GPU" : "RunningHub";

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.all([api.listWorkflows(projectId), api.getGraph(projectId)]).then(([library, graph]) => {
      if (!active) return;
      setWorkflows(library.workflows);
      setConnected(new Set(graph.edges.filter((edge) => edge.to_node === nodeId).map((edge) => edge.to_port)));
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    void api.listMaterialsV2(projectId).then((items) => { if (active) setMusicMaterials(items); }).catch(() => {});
    return () => { active = false; };
  }, [open, projectId, nodeId]);

  useEffect(() => {
    if (!open || !draft.workflowId) { setDetail(null); return; }
    const revision = Number(draft.revision);
    if (draft.revision && (!Number.isInteger(revision) || revision < 1)) { setDetail(null); return; }
    let active = true;
    setLoading(true);
    setDetail(null);
    void api.getWorkflow(projectId, draft.workflowId, draft.revision ? revision : undefined).then((loaded) => {
      if (!active) return;
      setDetail(loaded);
      if (!draft.revision) setDraft((current) => ({ ...current, revision: String(loaded.revision) }));
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, projectId, draft.workflowId, draft.revision]);

  const openMenu = () => {
    if (open) { close(); return; }
    setDraft({ workflowId: String(values.workflow_id ?? ""), revision: Number(values.workflow_revision) > 0 ? String(values.workflow_revision) : "",
      backend: savedLocal ? "comfyui" : "runninghub", cloudId: String(values.runninghub_workflow_id ?? ""),
      region: values.runninghub_region === 'cn' || values.runninghub_region === 'international' ? values.runninghub_region : undefined,
      inputs: Object.fromEntries(Object.entries((values.instance_overrides as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => [key, String(value)])) });
    setDraft((current) => ({ ...current, musicInputs: MusicJobInputReferences.parse(values.music_inputs ?? {}) }));
    setAbcBaseline("");
    setError(""); setOpen(true);
  };
  const commit = async () => {
    setError("");
    if (!detail) { setError("请选择有效的工作流及固定版本"); return; }
    setBusy(true);
    try {
      let updated = draft;
      if (isMusic && detail.io_schema.inputs.some((port) => port.port === "edited_abc") && !connected.has("edited_abc") && draft.inputs.edited_abc?.trim() && draft.inputs.edited_abc !== abcBaseline) {
        const abc = await registerLocalMaterialFile(new File([draft.inputs.edited_abc], "edited-score.abc", { type: "text/vnd.abc" }), projectId);
        updated = { ...draft, musicInputs: { ...draft.musicInputs, edited_abc: { material_id: abc.material_id, sha256: abc.sha256 } } };
        setDraft(updated); setAbcBaseline(draft.inputs.edited_abc);
      }
      await onApply(workflowGenerationSettings(detail, updated, connected)); setOpen(false);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const loadPlanABC = async () => {
    const bundle = musicMaterials.find((item) => item.material_id === draft.musicInputs?.plan_bundle?.material_id);
    const runId = bundle?.metadata_json.node_run_id;
    const abc = runId ? musicMaterials.find((item) => item.metadata_json.node_run_id === runId && item.metadata_json.output_port === "abc") : undefined;
    if (!abc) { setError("请先选择含真实ABC工件的原生计划包，或连接新ABC文本素材"); return; }
    try {
      const response = await fetch(materialDownloadUrl(abc.material_id));
      if (!response.ok) throw new Error(`ABC读取失败：HTTP ${response.status}`);
      const content = await response.text();
      if (content.length > 30000) throw new Error("ABC超过编辑预览上限，请通过文本素材连接输入");
      setDraft((current) => ({ ...current, inputs: { ...current.inputs, edited_abc: content }, musicInputs: { ...current.musicInputs, edited_abc: { material_id: abc.material_id, sha256: abc.sha256 } } }));
      setAbcBaseline(content); setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const mediaLabel = (type: string) => ({ "material.image": "图片", "material.mask": "遮罩", "material.video": "视频", "material.audio": "音频", "material.subtitle": "SRT 字幕", "scalar.text": "文本", "scalar.number": "数字" }[type] ?? "素材");
  const musicInput = (port: WorkflowDetail["io_schema"]["inputs"][number]) => {
    if (port.port === "plan_bundle") return <><Select aria-label="选择原生计划包" disabled={connected.has(port.port)} value={draft.musicInputs?.plan_bundle?.material_id ?? ""} onValueChange={(selectedValue) => {
      const material = musicMaterials.find((item) => item.material_id === selectedValue);
      setDraft((current) => ({ ...current, musicInputs: { ...current.musicInputs, plan_bundle: material ? { material_id: material.material_id, sha256: material.sha256 } : undefined, edited_abc: undefined }, inputs: { ...current.inputs, edited_abc: "" } })); setAbcBaseline("");
    }}><option value="">{connected.has(port.port) ? "使用已连接的计划包" : "选择已入库的计划包或连接计划输出"}</option>{musicMaterials.filter((item) => item.metadata_json.output_port === "plan_bundle").map((item) => <option key={item.material_id} value={item.material_id}>{String(item.metadata_json.label ?? "原生计划包")} · {item.sha256.slice(0, 10)}</option>)}</Select><small>引用同一成功任务的固定计划包；不填写内部路径。</small></>;
    if (port.type === "scalar.text") return <><Textarea rows={port.port === "edited_abc" ? 8 : 4} aria-label={`工作流输入 ${port.label || port.port}`} disabled={connected.has(port.port)} value={draft.inputs[port.port] ?? ""} onChange={(event) => { const text = event.target.value; setDraft((current) => ({ ...current, inputs: { ...current.inputs, [port.port]: text }, ...(port.port === "edited_abc" && !text.trim() ? { musicInputs: { ...current.musicInputs, edited_abc: undefined } } : {}) })); }} placeholder={connected.has(port.port) ? "使用已连接的文本素材" : port.port === "edited_abc" ? "载入原计划ABC后修改；保存时另存为新ABC素材" : "填写完整文本或连接文本输入"} />{port.port === "edited_abc" && !connected.has(port.port) && <><Button size="sm" disabled={!draft.musicInputs?.plan_bundle || busy} onClick={() => void loadPlanABC()}>载入本计划ABC</Button><small>保留原谱面，修改后创建新的素材与渲染版本。</small></>}</>;
    return null;
  };
  if (isMusic) return <p className="nop-music-notice">历史 YuE2 工作流只读保留参数与结果；新歌曲请前往<a href="/music">音乐工作区</a>。</p>;
  return <div className="nop-combined-control" ref={triggerRef}>
    <Button variant="quiet" size="sm" disabled={busy} type="button" className="nop-combined-trigger nop-generation-trigger" aria-label={`工作流配置 ${savedBackend}`} aria-expanded={open} aria-haspopup="dialog" onClick={openMenu}>
      <span>{name}</span><span className="ds-hint">·</span><span>{Number(values.workflow_revision) > 0 ? `v${values.workflow_revision}` : "选择版本"}</span><span className="ds-hint">·</span><span>{savedBackend}</span><UiIcon name="chevronDown" size={14} />
    </Button>
    {open && <FormPopover aria-busy={busy} width={480} onClose={close} anchorRef={triggerRef} className="nop-combined-popover nop-generation-popover nop-workflow-popover" role="dialog" aria-label="工作流配置">
      <strong>{isMusic ? "原创歌曲工作流" : isAsr ? "R2T2 语音转写与字幕设置" : "工作流配置"}</strong>
      <Field label="工作流">
      <Select aria-label="选择工作流" value={draft.workflowId} onValueChange={(selectedValue) => { const workflowId = selectedValue; setError(""); setAbcBaseline(""); setDraft((current) => ({ ...current, workflowId, revision: "", inputs: {}, musicInputs: {} })); }}>
        <option value="">选择工作流</option>{workflows.map((entry) => <option key={entry.workflow_id} value={entry.workflow_id}>{entry.name}</option>)}
      </Select></Field>
      <FormGrid >
        <Field label="固定版本"><Input type="number" min="1" step="1" aria-label="工作流固定版本" value={draft.revision} onChange={(event) => { setError(""); setDraft((current) => ({ ...current, revision: event.target.value })); }} /></Field>
      </FormGrid>
      {loading ? <p className="nop-fallback-text">加载固定版本…</p> : detail && <>
        <FormSection title="输入参数">
        <FormGrid >{detail.io_schema.inputs.map((port) => <label key={port.port}><span>{port.label || port.port} · {mediaLabel(port.type)}{port.required ? " · 必填" : ""}</span>
          {isMusic && (port.port === "plan_bundle" || port.type === "scalar.text") ? musicInput(port) : ["scalar.text", "scalar.number"].includes(port.type) ? isAsr ? <AsrParameterInput port={port} value={draft.inputs[port.port]} connected={connected.has(port.port)} onChange={(value) => setDraft((current) => ({ ...current, inputs: { ...current.inputs, [port.port]: value } }))} /> : <><Input type={port.type === "scalar.number" ? "number" : "text"} step={port.type === "scalar.number" ? "any" : undefined} disabled={connected.has(port.port)} aria-label={`工作流输入 ${port.label || port.port}`} value={draft.inputs[port.port] ?? ""} placeholder={connected.has(port.port) ? "已连接，使用上游内容" : port.default !== undefined ? `默认：${String(port.default)}` : "填写参数或连接输入端口"} onChange={(event) => setDraft((current) => ({ ...current, inputs: { ...current.inputs, [port.port]: event.target.value } }))} />{!connected.has(port.port) && port.default !== undefined && <small>未填写时使用默认值：{String(port.default)}</small>}</> : <small>{connected.has(port.port) ? "已连接素材" : port.default !== undefined ? "使用工作流默认素材，也可连接替换" : "请连接节点上的对应输入端口"}</small>}
        </label>)}</FormGrid></FormSection>
        <FormSection title="输出素材"><Inline >{detail.io_schema.outputs.filter((port) => !port.advanced).map((port) => <span key={port.port}>{isMusic ? MUSIC_ARTIFACT_LABELS[port.port] ?? port.label ?? port.port : port.label || port.port} · {mediaLabel(port.type)}</span>)}</Inline></FormSection>
      </>}
      <FormSection title="执行后端">
      <Inline >{([ ...(localGpuEnabled || draft.backend === "comfyui" ? [["comfyui", "本地 ComfyUI"] as const] : []), ["runninghub", "RunningHub"] as const ]).map(([backend, label]) => <ToggleTag type="button" key={backend} disabled={(isAsr || isMusic) && backend === "runninghub"} title={(isAsr || isMusic) && backend === "runninghub" ? "当前功能的RunningHub执行绑定尚未接入" : undefined}  pressed={draft.backend === backend} onClick={() => setDraft((current) => {
        const builtin = depthBuiltinId(detail?.doc), region = current.region ?? 'cn';
        return { ...current, backend, ...(backend === 'runninghub' && builtin && !current.cloudId ? { region, cloudId: DEPTH_CLOUD_BINDINGS[builtin]![region] } : {}) };
      })}>{label}</ToggleTag>)}</Inline></FormSection>
      {isMusic && <small>先选择音乐功能与固定版本，再选择执行后端。当前原创任务使用本地YuE2；计划完成不代表已有音频或试听结论。</small>}
      {isAsr && <small>识别模型：R2T2（默认）· T8 封装。本地执行；RunningHub 尚未接入。</small>}
      {!isAsr && !isMusic && draft.backend === "runninghub" && <FormGrid >
        {depthBuiltinId(detail?.doc) && <Field label="远端站点"><Select aria-label="深度工作流远端站点" value={draft.region ?? 'cn'} onValueChange={(selectedValue) => {
          const region = selectedValue as 'cn' | 'international'; const builtin = depthBuiltinId(detail?.doc)!;
          setDraft(current => ({ ...current, region, cloudId: DEPTH_CLOUD_BINDINGS[builtin]![region] }));
        }}><option value="cn">RunningHub 国内站</option><option value="international">RunningHub 国际站</option></Select></Field>}
        <Field label="RunningHub 工作流 ID"><Input inputMode="numeric" aria-label="RunningHub 工作流 ID" placeholder="云端工作流链接末尾的 ID" value={draft.cloudId} onChange={(event) => setDraft((current) => ({ ...current, cloudId: event.target.value }))} /></Field></FormGrid>}
      {error && <p className="nop-popover-error" role="alert">{error}</p>}
      <ActionBar className="nop-composed-footer" status={<span>{draft.backend === "runninghub" ? "RunningHub" : "本地 GPU"} · {draft.revision ? `v${draft.revision}` : "选择固定版本"}</span>} leading={<Button size="sm" disabled={busy} onClick={close}>取消</Button>}><Button variant="primary" size="sm" busy={busy} disabled={loading} onClick={() => void commit()}>{busy ? "保存中…" : "完成"}</Button></ActionBar>
    </FormPopover>}
  </div>;
}
