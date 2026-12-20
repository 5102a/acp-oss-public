import { QuickSelect } from "./design-system/index.ts";
import { MediaInfoBadge } from "./MediaInfoBadge.tsx";
import { VideoEditAction } from "./features/timeline/VideoEditAction.tsx";
import { VideoPlayer, AudioPlayer } from "./design-system/MediaPlayer.tsx";
import { UiIcon } from "./UiIcon.tsx";
import { PortraitReviewDetails, type PortraitReviewDetailsData } from "./features/node-ops/PortraitReviewDetails.tsx";
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import { FormGrid, Field, Textarea, Select, Inline, Button, Card, Checkbox, Dialog, IconButton, StatusChip, Input } from "./design-system/index.ts";
import { TEXT_BACKGROUND_COLORS } from "./features/canvas/node-colors.ts";
import "./node-ops.css";
import type { WorkflowEntry } from "@acp/contract";
import { DEFAULT_WORKFLOWS, ImageEditCapability, MUSIC_POSTPRODUCTION_MASTER_DEFAULTS, MUSIC_POSTPRODUCTION_MIX_DEFAULTS, imageEditCapabilityForWorkflow } from "@acp/contract";
import { aspectLabel } from "./features/node-ops/media-settings.ts";
import { mediaGenerationViewModel, type GeometryViewModel } from "./features/node-ops/generation-view-model.ts";
import { LocalVideoTier, LOCAL_VIDEO_PRESETS, localVideoDimensions } from "@acp/contract/video";
import { MediaGeometryControl, DurationControl, ImageGenerationControl, cloudWorkflowConfigured } from "./features/node-ops/GenerationControls.tsx";
import { VideoGenerationControl } from "./features/video/VideoGenerationControl.tsx";
import { WorkflowGenerationControl } from "./features/workflows/WorkflowGenerationControl.tsx";
import { MusicGenerationControl } from "./features/music/MusicGenerationControl.tsx";
import { MusicWorkflowResults } from "./features/music/MusicWorkflowResults.tsx";
import { SongVersionPicker } from "./features/music/SongVersionPicker.tsx";
import { isMusicJobIOSchema } from "./features/music/music-artifacts.ts";
import { AsrWorkflowResults } from "./features/node-ops/AsrWorkflowResults.tsx";
import { isAsrIOSchema } from "./features/node-ops/asr-inputs.ts";
import { isLocalForegroundNode, NodeRunGuard } from "./features/node-ops/run-policy.ts";
import { distributionRunIdFromError } from "./features/distribution/distribution-view.ts";
import { ReferenceThumb } from "./features/node-ops/reference-thumb.tsx";
import { useWorkbenchCapabilities } from "./features/workbench/useWorkbenchCapabilities.ts";
import { api, formatApiError, materialDownloadUrl, registerLocalMaterialFile, type SubjectView, type UnifiedMaterialItem } from "./api.ts";
import { ImagePreview, materialImagePreviews, type PreviewItem } from "./ImagePreview.tsx";
import {
  isImageMaterial,
  getMaterialThumbUrl,
  fetchSubjectsCached,
  isRunnableNodeKind,
} from "./ComfyNode.tsx";
import {
  resolveMedia,
  resolveMaterialThumb,
  formatDuration,
  DEFAULT_AUDIO_PEAKS,
  type ResolvedMedia,
} from "./materialThumb.ts";
import { resolveSubjectPreviewItems } from "./features/assets/subjectThumb.ts";
import { TimelineEditor } from "./TimelineEditor.tsx";
import { SubjectEditor } from "./features/assets/SubjectEditor.tsx";

export type NodeOpsPanelProps = {
  projectId: string;
  node: {
    id: string;
    kind: string;
    title: string;
    material_id?: string;
    params: Record<string, unknown>;
    config?: Record<string, unknown>;
    surface: "graph" | "workflow";
  } | null;
  onRename: (id: string, title: string) => void;
  onEditParam: (id: string, param: string, value: unknown) => void | Promise<void>;
  onEditParams?: (id: string, values: Record<string, unknown>) => Promise<void>;
  /** Writes the user's prompt into the node and runs it. There is no chat session behind it. */
  onRunWithPrompt?: (nodeId: string, prompt: string) => Promise<void>;
  onOpenInterior: (id: string) => void;
  onClose: () => void;
  onRunNode?: (node: NodeOpsPanelProps["node"], options?: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean }) => void | Promise<void>;
  onToast?: (msg: string) => void;
  onGraphUpdated?: () => void;
  onEnsureVisible?: (nodeId: string, panelWidth: number, panelHeight: number) => void;
};

/* ==========================================================================
   SVG Icons (Explicit 14-16px, stroke-based, zero emoji)
   ========================================================================== */

function IconEdit(): JSX.Element {
  return (
    <UiIcon name="pencil" size={14} />
  );
}

function IconPlay(): JSX.Element {
  return (
    <UiIcon name="play" size={14} />
  );
}

function IconClose(): JSX.Element {
  return (
    <UiIcon name="x" size={14} />
  );
}

function IconInterior(): JSX.Element {
  return (
    <UiIcon name="maximize" size={14} />
  );
}

function IconSend(): JSX.Element {
  return (
    <UiIcon name="send" size={16} />
  );
}

function IconMention(): JSX.Element {
  return (
    <UiIcon name="atSign" size={14} />
  );
}

function IconSparkles(): JSX.Element {
  return (
    <UiIcon name="sparkles" size={14} />
  );
}

function IconPlus(): JSX.Element {
  return (
    <UiIcon name="plus" size={14} />
  );
}

function getKindIcon(kind: string): JSX.Element {
  switch (kind?.toLowerCase()) {
    case "material":
      return (
        <UiIcon name="image" size={14} />
      );
    case "pipeline":
      return (
        <UiIcon name="workflow" size={14} />
      );
    case "stage_gate":
      return (
        <UiIcon name="scan" size={14} />
      );
    case "assembly":
      return (
        <UiIcon name="layers" size={14} />
      );
    case "delivery":
      return (
        <UiIcon name="check" size={14} />
      );
    case "workflow":
      return (
        <UiIcon name="workflow" size={14} />
      );
    case "agent":
      return (
        <UiIcon name="user" size={14} />
      );
    case "tool":
      return <UiIcon name="wrench" size={14} />;
    case "subject":
      return <UiIcon name="user" size={14} />;
    case "comfy":
    default:
      return (
        <UiIcon name="box" size={14} />
      );
  }
}

/* ==========================================================================
   Kind Metadata Mapping
   ========================================================================== */

/** The word in the kind badge of the panel header. */
const KIND_LABELS: Record<string, string> = {
  material: "物料素材",
  pipeline: "生成管线",
  stage_gate: "质检门禁",
  assembly: "后期装配",
  delivery: "发布交付",
  workflow: "工作流封装",
  agent: "Agent 智能体",
  subject: "主体",
  tool: "工具",
  comfy: "ComfyUI 原生",
};

const AGENT_ROLE_MAP: Record<string, { label: string; desc: string }> = {
  director: { label: "总控导演 Agent", desc: "总控制作全流水线多智能体协同，调度任务并组装成片" },
  writer: { label: "编剧 Agent", desc: "多智能体编剧：根据故事主题规划故事大纲、分镜与台词" },
  stylist: { label: "造型总监 Agent", desc: "角色造型工坊：生成服装穿搭与发型资产，商业棚拍打样" },
  judge: { label: "Judge 评测 Agent", desc: "质量门禁与准入准出评测，把控画质与角色一致性" },
  browser: { label: "Browser 采集 Agent", desc: "搜索公共媒体、核对来源并导入真实图片或视频" },
};

const EXECUTABLE_TOOL_TYPES = new Set([
  "tool.image.grid", "tool.image.collage", "tool.image.crop_resize",
  "tool.image.upscale", "tool.image.remove_bg", "tool.image.erase",
  "tool.image.inpaint", "tool.image.outpaint", "tool.video.frames",
  "tool.video.trim", "tool.video.extract_audio", "tool.audio.trim", "tool.audio.master",
  "tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy", "tool.music.instrumental_score"
]);


/* ==========================================================================
   NodeOpsPanel Component
   ========================================================================== */

export function NodeOpsPanel(props: NodeOpsPanelProps): JSX.Element | null {
  const {
    projectId,
    node,
    onRename,
    onEditParam,
    onEditParams,
    onRunWithPrompt,
    onOpenInterior,
    onClose,
    onRunNode,
    onToast,
    onGraphUpdated,
    onEnsureVisible,
  } = props;

  // 1. node=null → 不渲染面板本体（Slice3 管提示）
  if (!node) {
    return null;
  }
  const materialType = String(node.params.type_id ?? "");
  const isVisualMaterial = node.kind === "material" && ["material.image", "material.video", "material.audio"].includes(materialType);
  const isTextNode = node.kind === "material" && (materialType === "material.text" || String(node.params.mime ?? node.params.mime_type ?? "").startsWith("text/"));
  const isMediaNode = isVisualMaterial || isTextNode;

  // Title inline editing state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const titleInputRef = useRef<HTMLInputElement | null>(null);


  const panelScope = `${projectId}/${node.id}`;
  const panelScopeRef = useRef(panelScope);
  panelScopeRef.current = panelScope;
  const runGuardRef = useRef(new NodeRunGuard());
  runGuardRef.current.select(panelScope);
  useEffect(() => () => runGuardRef.current.invalidate(), []);
  const [localH3Enabled, setLocalH3Enabled] = useState(false);
  const capabilities = useWorkbenchCapabilities();
  const localGpuEnabled = capabilities.localGpuEnabled;
  // Cloud is the default; the local choice is shown only when the Runtime has the local GPU on, or when the node already uses it.
  const defaultBackend = localGpuEnabled ? "comfyui" : "runninghub";
  const showLocalOption = (current: unknown) => localGpuEnabled || current === "comfyui" || current === "local";
  const [distributionHealth, setDistributionHealth] = useState<Record<string, { ok: boolean; accountName?: string; error?: string }>>({});
  const [distributionPreflight, setDistributionPreflight] = useState<Awaited<ReturnType<typeof api.preflightDistributionNode>> | null>(null);
  const [distributionPreflightBusy, setDistributionPreflightBusy] = useState(false);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [publishReviewBusy, setPublishReviewBusy] = useState(false);
  const [publishReview, setPublishReview] = useState<{
    preflight: Awaited<ReturnType<typeof api.preflightDistributionNode>>;
    platforms: string[];
    specs: Record<string, Record<string, unknown>>;
  } | null>(null);
  const [pendingDistributionRetry, setPendingDistributionRetry] = useState<{ runId: string; platform: string } | null>(null);
  const publicationConfigKey = JSON.stringify([node.id, node.params.mode, node.params.publish_transport, node.params.platforms,
    node.params.platform_specs, node.params.title, node.params.description, node.params.tags, node.params.cover_image_id]);
  const publicationConfigRef = useRef(publicationConfigKey);
  publicationConfigRef.current = publicationConfigKey;
  const [distributionRun, setDistributionRun] = useState<Awaited<ReturnType<typeof api.getDistributionRun>> | null>(null);
  const [coverPickerPlatform, setCoverPickerPlatform] = useState<string | null>(null);
  const [coverPickerSearch, setCoverPickerSearch] = useState("");
  const [coverPickerMaterials, setCoverPickerMaterials] = useState<UnifiedMaterialItem[]>([]);
  const [coverPickerLoading, setCoverPickerLoading] = useState(false);
  const refreshDistributionRun = async (stillCurrent = () => panelScopeRef.current === panelScope) => {
    if (node.kind !== "delivery") return;
    const { runs } = await api.listProjectNodeRuns(projectId);
    const latestWithReceipt = runs.find((run) => run.node_id === node.id && distributionRunIdFromError(run.error?.message));
    const runId = distributionRunIdFromError(latestWithReceipt?.error?.message);
    const result = runId ? await api.getDistributionRun(runId).catch(() => null) : null;
    if (stillCurrent()) setDistributionRun(result);
  };

  useEffect(() => {
    if (node.kind !== "delivery") return;
    let active = true;
    void api.getDistributionChannelHealth(node.params.publish_transport === "browser_automation" ? "browser_automation" : "official_api").then((health) => { if (active) setDistributionHealth(health); }).catch(() => { if (active) setDistributionHealth({}); });
    return () => { active = false; };
  }, [node.id, node.kind, node.params.publish_transport]);
  useEffect(() => { if (node.kind === "delivery") void refreshDistributionRun().catch(() => setDistributionRun(null)); }, [node.id, node.kind]);
  useEffect(() => { setDistributionPreflight(null); }, [node.id, node.params.platforms, node.params.platform_specs, node.params.mode, node.params.publish_transport]);
  useEffect(() => { setPublishConfirmOpen(false); setPublishReview(null); setPendingDistributionRetry(null); setPublishReviewBusy(false); }, [publicationConfigKey]);
  useEffect(() => { setDistributionRun(null); }, [node.id]);
  useEffect(() => {
    if (!coverPickerPlatform) return;
    let active = true;
    setCoverPickerLoading(true);
    void api.listGlobalMaterials("image").then((items) => { if (active) setCoverPickerMaterials(items.filter((item) => item.kind === "image")); }).catch((error) => { if (active) onToast?.(formatApiError(error)); }).finally(() => { if (active) setCoverPickerLoading(false); });
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setCoverPickerPlatform(null); };
    document.addEventListener("keydown", escape);
    return () => { active = false; document.removeEventListener("keydown", escape); };
  }, [coverPickerPlatform]);

  // Subjects state for resolving agent bound subject
  const [subjectsList, setSubjectsList] = useState<SubjectView[]>([]);
  const [subjectsLoaded, setSubjectsLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchSubjectsCached()
      .then((subs) => {
        if (!cancelled && subs) {
          setSubjectsList(subs);
          setSubjectsLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setSubjectsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Local draft of parameters for smooth typing before onBlur
  const [paramsDraft, setParamsDraft] = useState<Record<string, unknown>>({});
  const localForegroundRun = isLocalForegroundNode(node, paramsDraft);
  const platformSpecsRef = useRef<Record<string, Record<string, unknown>>>(
    node.params.platform_specs && typeof node.params.platform_specs === "object" && !Array.isArray(node.params.platform_specs)
      ? node.params.platform_specs as Record<string, Record<string, unknown>> : {},
  );
  const platformSpecsNodeRef = useRef(node.id);
  const platformSaveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const platformSavePendingRef = useRef(0);
  if (platformSpecsNodeRef.current !== node.id) {
    platformSpecsNodeRef.current = node.id;
    platformSpecsRef.current = node.params.platform_specs && typeof node.params.platform_specs === "object" && !Array.isArray(node.params.platform_specs)
      ? node.params.platform_specs as Record<string, Record<string, unknown>> : {};
  }
  useEffect(() => {
    if (platformSavePendingRef.current === 0) {
      platformSpecsRef.current = node.params.platform_specs && typeof node.params.platform_specs === "object" && !Array.isArray(node.params.platform_specs)
        ? node.params.platform_specs as Record<string, Record<string, unknown>> : {};
    }
  }, [node.id, node.params.platform_specs]);
  useEffect(() => {
    let active = true;
    void api.system.getBackendsHealth().then((health) => { if (active) setLocalH3Enabled(Boolean(health.local_gpu_enabled !== false && health.localGpu?.h3_enabled && (health.localGpu.ok || health.localGpu.auto_start_on_run))); }).catch(() => { if (active) setLocalH3Enabled(false); });
    return () => { active = false; };
  }, []);
  const [availableWorkflows, setAvailableWorkflows] = useState<WorkflowEntry[]>([]);
  const currentImageMode = String(paramsDraft.mode ?? node.params.mode ?? "import");
  const currentEditScene = String(paramsDraft.edit_scene ?? node.params.edit_scene ?? "");
  const currentCapability = ImageEditCapability.parse(paramsDraft.image_edit_capability ?? node.params.image_edit_capability ?? "regular_edit");

  useEffect(() => {
    if (materialType !== "material.image" || currentImageMode === "import") {
      setAvailableWorkflows([]);
      return;
    }
    let active = true;
    const taskType = currentImageMode;
    const editScene = currentImageMode === "image_edit" && currentCapability === "regular_edit" && currentEditScene ? currentEditScene : undefined;
    api.getWorkflows({ task_type: taskType, edit_scene: editScene, capability_id: currentImageMode === "image_edit" ? currentCapability : undefined })
      .then((res) => {
        if (active && res && Array.isArray(res.workflows) && res.workflows.length > 0) {
          setAvailableWorkflows(res.workflows);
        } else if (active) {
          const filtered = DEFAULT_WORKFLOWS.filter((w) =>
            w.task_types.includes(taskType as any) && (taskType !== "image_edit" || imageEditCapabilityForWorkflow(w) === currentCapability) &&
            (!editScene || w.edit_scenes.length === 0 || w.edit_scenes.includes(editScene as any))
          );
          setAvailableWorkflows(filtered);
        }
      })
      .catch((err) => {
        console.warn("Failed to fetch workflows, fallback to default workflows:", err);
        if (active) {
          const filtered = DEFAULT_WORKFLOWS.filter((w) =>
            w.task_types.includes(taskType as any) && (taskType !== "image_edit" || imageEditCapabilityForWorkflow(w) === currentCapability) &&
            (!editScene || w.edit_scenes.length === 0 || w.edit_scenes.includes(editScene as any))
          );
          setAvailableWorkflows(filtered);
        }
      });
    return () => {
      active = false;
    };
  }, [materialType, currentImageMode, currentEditScene, currentCapability]);

  const localVideoUnavailable = node.kind === "material" && node.params.type_id === "material.video" && (paramsDraft.mode ?? node.params.mode) === "first_frame_to_video" && (paramsDraft.preferred_backend ?? node.params.preferred_backend) === "comfyui" && !localH3Enabled;

  const subjectId =
    ((node as any)?.data?.subject_id as string) ||
    (paramsDraft?.subject_id as string) ||
    ((node?.params as any)?.subject_id as string);

  const resolvedSubjectName = useMemo(() => {
    if (!subjectId) return null;
    const found = subjectsList.find((s) => s.subject_id === subjectId);
    if (found) return found.name;
    if (subjectsLoaded) return "(未找到)";
    const fallback = (node?.params?.character as string) || (paramsDraft?.character as string);
    return fallback || "加载中...";
  }, [subjectId, subjectsList, subjectsLoaded, node?.params, paramsDraft]);
  const resolvedSubject = useMemo(() => {
    if (!subjectId) return null;
    return subjectsList.find((s) => s.subject_id === subjectId) || null;
  }, [subjectId, subjectsList]);

  const subjectCoverUrl = useMemo(() => {
    if (!resolvedSubject?.cover_material_id) return null;
    return getMaterialThumbUrl(resolvedSubject.cover_material_id);
  }, [resolvedSubject]);

  const [subjectAvatarError, setSubjectAvatarError] = useState(false);
  const [materialThumbError, setMaterialThumbError] = useState(false);
  const [previewImg, setPreviewImg] = useState<{ items: PreviewItem[]; index?: number; caption?: string } | null>(null);
  const [materialMedia, setMaterialMedia] = useState<ResolvedMedia | null>(null);
  const [materialMediaThumb, setMaterialMediaThumb] = useState<string | undefined>(undefined);
  const [generatedOutputId, setGeneratedOutputId] = useState("");
  const [agentOutputId, setAgentOutputId] = useState("");
  const [agentOutputText, setAgentOutputText] = useState("");
  const [gateRecordId, setGateRecordId] = useState("");
  const [gateRecordText, setGateRecordText] = useState("");
  const [gateReviewReason, setGateReviewReason] = useState("");
  const [gateBusy, setGateBusy] = useState(false);
  const gateRecord = useMemo(() => {
    if (node.kind !== "stage_gate" || !gateRecordText) return null;
    try { return JSON.parse(gateRecordText) as { decision: string; judge_score: number; judge_verdict: string; threshold_score: number; report_material_id: string; candidate_material_id: string; review_reason?: string | null; exception?: boolean; reason: string; final_delivery: boolean }; }
    catch { return null; }
  }, [gateRecordText, node.kind]);
  const judgeReport = useMemo(() => {
    if (node.params.type_id !== "agent.judge" || !agentOutputText) return null;
    try { return JSON.parse(agentOutputText) as PortraitReviewDetailsData & { score: number; verdict: string; summary: string; mime_type: string; subject_id?: string | null; subject_consistency_score?: number | null; subject_consistency_status?: string; measured?: Record<string, unknown>; findings?: Array<{ category: string; severity: string; location: string; evidence: string; recommendation: string }> }; }
    catch { return null; }
  }, [agentOutputText, node.params.type_id]);
  const browserManifest = useMemo(() => {
    if (node.params.type_id !== "agent.browser" || !agentOutputText) return null;
    try { return JSON.parse(agentOutputText) as { source: string; request: string; selected_candidate_url: string | null; candidates: Array<{ id: string; title: string; source_page: string; media_url: string; preview_url: string; mime_type: string; size_bytes: number }> }; }
    catch { return null; }
  }, [agentOutputText, node.params.type_id]);
  const stylistPlan = useMemo(() => {
    if (node.params.type_id !== "agent.stylist" || !agentOutputText) return null;
    try { return JSON.parse(agentOutputText) as { options: Array<{ port: string; type: string; name: string; prompt: string; tags: string; prompt_id: string }>; provider_request_id?: string }; }
    catch { return null; }
  }, [agentOutputText, node.params.type_id]);
  const directorPlan = useMemo(() => {
    if (node.params.type_id !== "agent.director" || !agentOutputText) return null;
    try { return JSON.parse(agentOutputText) as { goal_summary: string; deliverable: string; tasks: Array<{ id: string; role: string; description: string; depends_on: string[]; output_type: string; estimated_gpu_minutes: number }>; estimated_total_gpu_minutes: number; executed_subtasks: Array<{ role: string; status: string; provider_request_id: string }>; pending_roles: string[]; risks: string[] }; }
    catch { return null; }
  }, [agentOutputText, node.params.type_id]);
  const [directorProposal, setDirectorProposal] = useState<Awaited<ReturnType<typeof api.previewDirectorProposal>> | null>(null);
  const [directorProposalBusy, setDirectorProposalBusy] = useState(false);
  const [stylistApplied, setStylistApplied] = useState<{ port: string; version: number } | null>(null);
  const [stylistBusy, setStylistBusy] = useState(false);
  const [writerProposal, setWriterProposal] = useState<Awaited<ReturnType<typeof api.previewWriterProposal>> | null>(null);
  const [writerProposalBusy, setWriterProposalBusy] = useState(false);
  const [resultVersions, setResultVersions] = useState<Array<{ node_run_id: string; created_at: string; outputs: Record<string, string>; selected: boolean }>>([]);
  const [toolOutputs, setToolOutputs] = useState<Array<{ port: string; materialId: string; media: ResolvedMedia }>>([]);
  const [libraryWorkflowRevision, setLibraryWorkflowRevision] = useState<number | null>(null);
  const isGeneratedMaterial = node.kind === "material" && ((node.params.type_id === "material.image" && ["text_to_image", "image_to_image", "image_edit"].includes(String(node.params.mode ?? ""))) || (node.params.type_id === "material.audio" && ["tts", "music"].includes(String(node.params.mode ?? ""))) || (node.params.type_id === "material.video" && node.params.mode === "first_frame_to_video"));
  // Every music-mode audio node is historical (YuE2 generation, MuLaCover remix): read-only, never run.
  const retiredMusic = node.params.type_id === "material.audio" && node.params.mode === "music"
    || isMusicJobIOSchema(node.params.io_schema as import("@acp/contract").WorkflowIOSchema | undefined);
  const isRunnableKind = Boolean(node && isRunnableNodeKind(node));
  const isVersionedNode = isRunnableKind;

  useEffect(() => {
    if (!isGeneratedMaterial || !projectId) { setGeneratedOutputId(""); return; }
    let active = true;
    const ticket = runGuardRef.current.capture();
    api.getLatestNodeRun(projectId, node.id).then((run) => {
      if (active && runGuardRef.current.isCurrent(ticket)) setGeneratedOutputId(run && !run.stale ? run.outputs.image ?? run.outputs.audio ?? run.outputs.video ?? "" : "");
    }).catch(() => { if (active && runGuardRef.current.isCurrent(ticket)) setGeneratedOutputId(""); });
    return () => { active = false; };
  }, [isGeneratedMaterial, projectId, node.id, node.params]);
  useEffect(() => {
    if (!isVersionedNode || !projectId) { setResultVersions([]); return; }
    let active = true;
    const ticket = runGuardRef.current.capture();
    api.listNodeRuns(projectId, node.id).then(({ runs }) => { if (active && runGuardRef.current.isCurrent(ticket)) setResultVersions(runs); }).catch(() => { if (active && runGuardRef.current.isCurrent(ticket)) setResultVersions([]); });
    return () => { active = false; };
  }, [isVersionedNode, projectId, node.id, node.params]);

  useEffect(() => {
    let active = true;
    const handleRunsUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (!detail?.nodeId || detail.nodeId === node.id) {
        if (projectId && isRunnableKind) {
          const ticket = runGuardRef.current.capture();
          api.listNodeRuns(projectId, node.id)
            .then((res) => { if (active && runGuardRef.current.isCurrent(ticket)) setResultVersions(res.runs); })
            .catch(() => undefined);
        }
      }
    };
    window.addEventListener("acp:node-runs-updated", handleRunsUpdated);
    return () => { active = false; window.removeEventListener("acp:node-runs-updated", handleRunsUpdated); };
  }, [projectId, node.id, isRunnableKind]);

  const refreshAgentOutput = async (stillCurrent = () => panelScopeRef.current === panelScope) => {
    if (node.kind !== "agent" || !["agent.writer", "agent.judge", "agent.stylist", "agent.director", "agent.browser"].includes(String(node.params.type_id ?? "")) || !projectId) { setAgentOutputId(""); setAgentOutputText(""); return; }
    const run = await api.getLatestNodeRun(projectId, node.id);
    const materialId = run && (!run.stale || node.params.type_id === "agent.browser") ? node.params.type_id === "agent.director" ? run.outputs.plan ?? "" : run.outputs.candidates ?? run.outputs.script ?? run.outputs.verdict ?? run.outputs.plan ?? "" : "";
    if (!stillCurrent()) return;
    setAgentOutputId(materialId);
    if (!materialId) { setAgentOutputText(""); return; }
    const response = await fetch(materialDownloadUrl(materialId));
    if (!response.ok) throw new Error(`无法读取剧本素材：${response.status}`);
    const content = await response.text();
    if (stillCurrent()) setAgentOutputText(content);
  };
  const openWriterProposal = async (target: "text" | "storyboard" | "timeline") => {
    setWriterProposalBusy(true);
    try { setWriterProposal(await api.previewWriterProposal(projectId, node.id, target)); }
    catch (error) { onToast?.(formatApiError(error)); }
    finally { setWriterProposalBusy(false); }
  };
  const applyWriterProposal = async () => {
    if (!writerProposal) return;
    setWriterProposalBusy(true);
    try {
      await api.applyWriterProposal(projectId, node.id, {
        target: writerProposal.target as "text" | "storyboard" | "timeline",
        candidate_node_id: writerProposal.proposed_node.id,
        base_revision: writerProposal.base_revision,
        preview_token: writerProposal.preview_token,
        confirmed: true,
      });
      setWriterProposal(null);
      onGraphUpdated?.();
      onClose();
    } catch (error) { onToast?.(formatApiError(error)); }
    finally { setWriterProposalBusy(false); }
  };
  useEffect(() => {
    let active = true;
    if (node.kind !== "agent" || !["agent.writer", "agent.judge", "agent.stylist", "agent.director", "agent.browser"].includes(String(node.params.type_id ?? "")) || !projectId) { setAgentOutputId(""); setAgentOutputText(""); return; }
    api.getLatestNodeRun(projectId, node.id).then(async (run) => {
      const materialId = run && (!run.stale || node.params.type_id === "agent.browser") ? node.params.type_id === "agent.director" ? run.outputs.plan ?? "" : run.outputs.candidates ?? run.outputs.script ?? run.outputs.verdict ?? run.outputs.plan ?? "" : "";
      const response = materialId ? await fetch(materialDownloadUrl(materialId)) : null;
      const content = response?.ok ? await response.text() : "";
      if (active) { setAgentOutputId(materialId); setAgentOutputText(content); }
    }).catch(() => { if (active) { setAgentOutputId(""); setAgentOutputText(""); } });
    return () => { active = false; };
  }, [projectId, node.id, node.kind, node.params]);
  const refreshGateRecord = async (stillCurrent = () => panelScopeRef.current === panelScope) => {
    if (node.kind !== "stage_gate" || !projectId) { setGateRecordId(""); setGateRecordText(""); return; }
    const run = await api.getLatestNodeRun(projectId, node.id);
    const materialId = run && !run.stale ? run.outputs.record ?? "" : "";
    const response = materialId ? await fetch(materialDownloadUrl(materialId)) : null;
    const content = response?.ok ? await response.text() : "";
    if (stillCurrent()) { setGateRecordId(materialId); setGateRecordText(content); }
  };
  useEffect(() => {
    let active = true;
    if (node.kind !== "stage_gate" || !projectId) { setGateRecordId(""); setGateRecordText(""); return; }
    api.getLatestNodeRun(projectId, node.id).then(async (run) => {
      const materialId = run && !run.stale ? run.outputs.record ?? "" : "";
      const response = materialId ? await fetch(materialDownloadUrl(materialId)) : null;
      const content = response?.ok ? await response.text() : "";
      if (active) { setGateRecordId(materialId); setGateRecordText(content); }
    }).catch(() => { if (active) { setGateRecordId(""); setGateRecordText(""); } });
    return () => { active = false; };
  }, [projectId, node.id, node.kind, node.params]);
  const resolveGate = async (decision: "approve" | "reject") => {
    if (!gateRecord || !gateReviewReason.trim() || gateBusy) return;
    setGateBusy(true);
    try {
      await api.resolveGate(projectId, node.id, { report_material_id: gateRecord.report_material_id, candidate_material_id: gateRecord.candidate_material_id, decision, reason: gateReviewReason.trim(), confirmed: true });
      await onRunNode?.(node);
      await refreshGateRecord();
      setGateReviewReason("");
    } catch (error) { onToast?.(formatApiError(error)); }
    finally { setGateBusy(false); }
  };
  const applyStylistChoice = async (port: string, materialId: string) => {
    if (!projectId || stylistBusy) return;
    setStylistBusy(true);
    try {
      const applied = await api.applyStylistChoice(projectId, node.id, { output_port: port, material_id: materialId, confirmed: true });
      setStylistApplied({ port, version: applied.subject_version });
      const listed = await api.assets.listSubjects();
      setSubjectsList(listed.subjects);
      onToast?.(`已将选中方案写入主体 v${applied.subject_version}`);
    } catch (error) { onToast?.(formatApiError(error)); }
    finally { setStylistBusy(false); }
  };
  const openDirectorProposal = async () => {
    setDirectorProposalBusy(true);
    try { setDirectorProposal(await api.previewDirectorProposal(projectId, node.id)); }
    catch (error) { onToast?.(formatApiError(error)); }
    finally { setDirectorProposalBusy(false); }
  };
  const applyDirectorProposal = async () => {
    if (!directorProposal) return;
    setDirectorProposalBusy(true);
    try {
      const ids = directorProposal.proposed_nodes.map((item) => item.id);
      await api.applyDirectorProposal(projectId, node.id, { proposed_node_ids: { script: ids[0]!, image: ids[1]!, timeline: ids[2]! }, base_revision: directorProposal.base_revision, preview_token: directorProposal.preview_token, confirmed: true });
      setDirectorProposal(null);
      onGraphUpdated?.();
      onClose();
    } catch (error) { onToast?.(formatApiError(error)); }
    finally { setDirectorProposalBusy(false); }
  };

  const refreshToolOutputs = async (stillCurrent = () => panelScopeRef.current === panelScope) => {
    if (node.kind !== "tool" || !projectId) { setToolOutputs([]); return; }
    const run = await api.getLatestNodeRun(projectId, node.id);
    if (!run || run.stale) { if (stillCurrent()) setToolOutputs([]); return; }
    const entries = await Promise.all(Object.entries(run.outputs).map(async ([port, materialId]) => ({
      port, materialId, media: await resolveMedia({ material_id: materialId }, { probe: true }),
    })));
    if (stillCurrent()) setToolOutputs(entries);
  };
  useEffect(() => {
    let active = true;
    if (node.kind !== "tool" || !projectId) { setToolOutputs([]); return; }
    api.getLatestNodeRun(projectId, node.id).then(async (run) => {
      if (!run || run.stale) { if (active) setToolOutputs([]); return; }
      const entries = await Promise.all(Object.entries(run.outputs).map(async ([port, materialId]) => ({
        port, materialId, media: await resolveMedia({ material_id: materialId }, { probe: true }),
      })));
      if (active) setToolOutputs(entries);
    }).catch(() => { if (active) setToolOutputs([]); });
    return () => { active = false; };
  }, [projectId, node.id, node.kind, node.params]);

  useEffect(() => {
    if (node.kind !== "workflow" || !projectId || typeof node.params.workflow_id !== "string") { setLibraryWorkflowRevision(null); return; }
    let active = true;
    api.getWorkflow(projectId, node.params.workflow_id).then((workflow) => {
      if (active) setLibraryWorkflowRevision(workflow.revision);
    }).catch(() => { if (active) setLibraryWorkflowRevision(null); });
    return () => { active = false; };
  }, [projectId, node.id, node.kind, node.params.workflow_id, node.params.workflow_revision]);

  useEffect(() => {
    setSubjectAvatarError(false);
  }, [subjectId, subjectCoverUrl]);

  useEffect(() => {
    setMaterialThumbError(false);
  }, [node?.id, paramsDraft.material_id, generatedOutputId]);

  useEffect(() => {
    const matId = isGeneratedMaterial ? generatedOutputId : String(paramsDraft.material_id ?? node?.params?.material_id ?? "");
    if (!matId) {
      setMaterialMedia(null);
      setMaterialMediaThumb(undefined);
      return;
    }
    let active = true;
    resolveMedia({ material_id: matId, ...paramsDraft }, { probe: true }).then((media) => {
      if (!active) return;
      setMaterialMedia(media);
      if (media.kind === "image") {
        setMaterialMediaThumb(media.url || getMaterialThumbUrl(matId));
      } else if (media.kind === "video") {
        resolveMaterialThumb({ material_id: matId, ...paramsDraft }).then((t) => {
          if (active) setMaterialMediaThumb(t);
        });
      }
    });
    return () => {
      active = false;
    };
  }, [node?.id, paramsDraft.material_id, paramsDraft.mime_type, paramsDraft.kind, isGeneratedMaterial, generatedOutputId]);

  // The prompt the user runs the node with (generation modes only)
  const promptParam = node.params.type_id === "material.audio" ? "text" : "prompt";
  const nodePrompt = (): string => String(node.params[promptParam] ?? "");
  const [promptText, setPromptText] = useState(nodePrompt);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [textColorsOpen, setTextColorsOpen] = useState(false);
  const [promptRunning, setPromptRunning] = useState(false);
  useEffect(() => { setPromptRunning(false); }, [panelScope]);
  const [writerAssetPickerOpen, setWriterAssetPickerOpen] = useState(false);
  const [referenceSearch, setReferenceSearch] = useState("");
  const [referenceMaterials, setReferenceMaterials] = useState<UnifiedMaterialItem[]>([]);
  const writerReferenceUploadRef = useRef<HTMLInputElement | null>(null);
  const [referenceLoading, setReferenceLoading] = useState(false);
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<{ nodeId: string; left: number; top: number } | null>(null);
  const lastPanAtRef = useRef(0);
  const ensureVisibleRef = useRef(onEnsureVisible);
  ensureVisibleRef.current = onEnsureVisible;

  useEffect(() => {
    if (!writerAssetPickerOpen) return;
    let active = true;
    setReferenceLoading(true);
    void api.listGlobalMaterials().then((materials) => {
      if (active) setReferenceMaterials(Array.isArray(materials) ? materials : []);
    }).catch(() => undefined).finally(() => { if (active) setReferenceLoading(false); });
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setWriterAssetPickerOpen(false); };
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      active = false;
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [writerAssetPickerOpen]);
  const referenceBusy = referenceLoading;

  useEffect(() => {
    const panel = panelRef.current;
    const region = panel?.closest<HTMLElement>(".canvas-region");
    if (!panel || !region || composerExpanded) return;
    let frame = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      frame = 0;
      const target = Array.from(region.querySelectorAll<HTMLElement>(".react-flow__node"))
        .find((element) => element.dataset.id === node.id);
      if (!target) return;
      const nodeBounds = target.getBoundingClientRect();
      const regionBounds = region.getBoundingClientRect();
      const railBounds = document.querySelector<HTMLElement>(".studio .tb-rail")?.getBoundingClientRect();
      panel.style.maxWidth = "";
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const preferredLeft = (nodeBounds.left + nodeBounds.right - width) / 2;
      const textToolbar = isTextNode;
      const top = textToolbar ? (nodeBounds.top >= height + 70 ? nodeBounds.top - height - 12 : nodeBounds.bottom + 12) : nodeBounds.bottom + 12;
      const clearRail = railBounds && regionBounds.width >= width + railBounds.right - railBounds.left + 24;
      const safeLeft = clearRail ? railBounds.right + 12 : regionBounds.left + 12;
      const rightLimit = regionBounds.right;
      const minimapBounds = region.querySelector<HTMLElement>(".react-flow__minimap")?.getBoundingClientRect();
      const minimapLeft = minimapBounds ? minimapBounds.right + 12 : 0;
      const minimapInPanelRow = minimapBounds && top < minimapBounds.bottom + 8 && top + height > minimapBounds.top - 8;
      const canPlaceRightOfMinimap = minimapLeft + width + 12 <= rightLimit;
      const shiftedForMinimap = !textToolbar && minimapInPanelRow && canPlaceRightOfMinimap && preferredLeft < minimapLeft - 1;
      const left = textToolbar
        ? Math.max(safeLeft, Math.min(preferredLeft, rightLimit - width - 12))
        : shiftedForMinimap
          ? minimapLeft
          : preferredLeft;
      const next = { nodeId: node.id, left: Math.round(left), top: Math.round(top) };
      setAnchor((previous) => previous?.nodeId === next.nodeId && previous.left === next.left && previous.top === next.top ? previous : next);
      const actionbarBounds = region.querySelector<HTMLElement>(".canvas-actionbar")?.getBoundingClientRect();
      const overlapsActionbar = actionbarBounds && left < actionbarBounds.right + 8 && left + width > actionbarBounds.left - 8;
      const overlapsMinimap = minimapBounds && left < minimapBounds.right + 8 && left + width > minimapBounds.left - 8;
      const safeBottom = Math.min(regionBounds.bottom - 12, overlapsActionbar ? actionbarBounds.top - 12 : Infinity, overlapsMinimap ? minimapBounds.top - 12 : Infinity);
      const bottomOverflow = top + height - safeBottom;
      const leftOverflow = safeLeft - left;
      const rightOverflow = left + width + 12 - rightLimit;
      if (!textToolbar && (shiftedForMinimap || bottomOverflow > 1 || leftOverflow > 1 || rightOverflow > 1)) {
        const elapsed = performance.now() - lastPanAtRef.current;
        if (elapsed > 300) {
          lastPanAtRef.current = performance.now();
          ensureVisibleRef.current?.(node.id, width, height);
        } else if (!retryTimer) {
          retryTimer = setTimeout(() => { retryTimer = null; schedule(); }, Math.max(16, 310 - elapsed));
        }
      }
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    const target = Array.from(region.querySelectorAll<HTMLElement>(".react-flow__node"))
      .find((element) => element.dataset.id === node.id);
    const viewport = region.querySelector<HTMLElement>(".react-flow__viewport");
    const movementObserver = new MutationObserver(schedule);
    if (target) movementObserver.observe(target, { attributes: true, attributeFilter: ["style"] });
    if (viewport) movementObserver.observe(viewport, { attributes: true, attributeFilter: ["style"] });
    if (region.parentElement) movementObserver.observe(region.parentElement, { childList: true });
    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(panel);
    resizeObserver.observe(region);
    window.addEventListener("resize", schedule);
    region.addEventListener("pointermove", schedule, { passive: true });
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (retryTimer) clearTimeout(retryTimer);
      movementObserver.disconnect();
      resizeObserver.disconnect();
      window.removeEventListener("resize", schedule);
      region.removeEventListener("pointermove", schedule);
    };
  }, [node.id, composerExpanded, isTextNode]);

  // Custom parameter addition state
  const [customKey, setCustomKey] = useState("");
  const [customVal, setCustomVal] = useState("");
  const [showAddParam, setShowAddParam] = useState(false);

  // Synchronize drafts on node change
  useEffect(() => {
    setTitleDraft(node.title);
    setIsEditingTitle(false);
    setParamsDraft({ ...(node.params || {}) });
    setPromptText(nodePrompt());
    setComposerExpanded(false);
    setTextColorsOpen(false);
    setWriterAssetPickerOpen(false);
    setReferenceSearch("");
    setShowAddParam(false);
    setCustomKey("");
    setCustomVal("");
    setWriterProposal(null);

  }, [node.id, node.title]);

  // Undo/redo and remote graph refresh can change parameters while the same
  // node remains selected. Reflect the persisted values in the open console.
  useEffect(() => {
    const focused = document.activeElement;
    if (focused && panelRef.current?.contains(focused) && focused.matches("input, textarea, select")) return;
    setParamsDraft({ ...(node.params || {}) });
  }, [node.id, node.params]);

  // Version changes can also arrive through canvas undo/redo. Keep the
  // selector aligned with the persisted graph without resetting other drafts.
  useEffect(() => {
    setParamsDraft((previous) => ({
      ...previous,
      selected_result_material_id: node.params?.selected_result_material_id ?? "",
    }));
  }, [node.id, node.params?.selected_result_material_id]);

  // Focus title input when editing begins
  useEffect(() => {
    if (isEditingTitle && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [isEditingTitle]);

  const handleCommitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== node.title) {
      onRename(node.id, trimmed);
    } else {
      setTitleDraft(node.title);
    }
    setIsEditingTitle(false);
  };

  const handleTitleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleCommitTitle();
    } else if (e.key === "Escape") {
      setTitleDraft(node.title);
      setIsEditingTitle(false);
    }
  };

  const executeRun = async (confirmPublish = false, retry?: { runId: string; platform: string }, randomizeSeed = false) => {
    if (!node || !onRunNode || retiredMusic) return;
    const ticket = runGuardRef.current.begin(panelScope, localForegroundRun);
    if (!ticket) return;
    const stillCurrent = () => runGuardRef.current.isCurrent(ticket);
    try {
      await onRunNode(node, {
        confirm_publish: confirmPublish,
        randomize_seed: randomizeSeed,
        ...(retry ? { retry_distribution_run_id: retry.runId, retry_platforms: [retry.platform] } : {}),
      });
      if (!stillCurrent()) return;
      if (isRunnableKind && projectId) {
        const run = await api.getLatestNodeRun(projectId, node.id).catch(() => null);
        if (!stillCurrent()) return;
        if (isGeneratedMaterial) setGeneratedOutputId(run && !run.stale ? run.outputs.image ?? run.outputs.audio ?? run.outputs.video ?? "" : "");
        const versions = await api.listNodeRuns(projectId, node.id).catch(() => ({ runs: [] }));
        if (!stillCurrent()) return;
        setResultVersions(versions.runs);
        if (node.kind === "agent") await refreshAgentOutput(stillCurrent).catch(() => undefined);
        if (!stillCurrent()) return;
        window.dispatchEvent(new CustomEvent("acp:node-runs-updated", { detail: { nodeId: node.id } }));
      }
      await refreshToolOutputs(stillCurrent).catch(() => undefined);
      if (!stillCurrent()) return;
      if (node.kind === "stage_gate") await refreshGateRecord(stillCurrent).catch(() => undefined);
      if (!stillCurrent()) return;
      if (node.kind === "delivery") await refreshDistributionRun(stillCurrent).catch(() => undefined);
    } finally {
      runGuardRef.current.finish(ticket);
    }
  };
  const preparePublishReview = async (retry?: { runId: string; platform: string }) => {
    if (publishReviewBusy) return;
    const reviewOwner = panelScopeRef.current;
    const reviewConfig = publicationConfigRef.current;
    setPublishReviewBusy(true);
    try {
      await platformSaveQueueRef.current;
      if (reviewOwner !== panelScopeRef.current || reviewConfig !== publicationConfigRef.current) return;
      const preflight = await api.preflightDistributionNode(projectId, node.id);
      if (reviewOwner !== panelScopeRef.current || reviewConfig !== publicationConfigRef.current) return;
      setDistributionPreflight(preflight);
      const platforms = retry ? [retry.platform] : Array.isArray(paramsDraft.platforms) ? paramsDraft.platforms.map(String) : Array.isArray(node.params.platforms) ? node.params.platforms.map(String) : [];
      const specs = JSON.parse(JSON.stringify(platformSpecsRef.current)) as Record<string, Record<string, unknown>>;
      setPublishReview({ preflight, platforms, specs });
      setPendingDistributionRetry(retry ?? null);
      setPublishConfirmOpen(true);
    } catch (error) {
      if (reviewOwner !== panelScopeRef.current || reviewConfig !== publicationConfigRef.current) return;
      setPublishReview(null);
      onToast?.(formatApiError(error));
    } finally {
      if (reviewOwner === panelScopeRef.current) setPublishReviewBusy(false);
    }
  };

  const handleParamChange = (key: string, value: unknown) => {
    setParamsDraft((prev) => ({ ...prev, [key]: value }));
  };
  const writerReferenceIds = Array.isArray(paramsDraft.reference_material_ids) ? paramsDraft.reference_material_ids.filter((id): id is string => typeof id === "string") : [];
  const setWriterReferences = (ids: string[]) => {
    handleParamChange("reference_material_ids", ids);
    onEditParam(node.id, "reference_material_ids", ids);
  };
  const uploadWriterReferences = async (files: FileList | null) => {
    if (!files?.length) return;
    try {
      const ids = [...writerReferenceIds];
      for (const file of Array.from(files)) {
        if (ids.length >= 5) break;
        const registered = await registerLocalMaterialFile(file, projectId);
        if (!ids.includes(registered.material_id)) ids.push(registered.material_id);
      }
      setWriterReferences(ids);
      setReferenceMaterials(await api.listGlobalMaterials());
      setWriterAssetPickerOpen(false);
    } catch (error) { onToast?.(formatApiError(error)); }
    finally { if (writerReferenceUploadRef.current) writerReferenceUploadRef.current.value = ""; }
  };

  const handleParamBlur = (key: string, value: unknown) => {
    if (node.params[key] !== value) {
      onEditParam(node.id, key, value);
    }
  };

  const setQuickParam = (key: string, value: string | number) => {
    handleParamChange(key, value);
    handleParamBlur(key, value);
  };

  const quickSelect = (label: string, value: string, choices: Array<[string, string]>, onChange: (value: string) => void) => <QuickSelect key={label} label={label} value={value} choices={choices} onChange={onChange} />;
  const renderQuickControls = () => {
    const applySettings = async (values: Record<string, unknown>) => {
      if (onEditParams) await onEditParams(node.id, values);
      else for (const [key, value] of Object.entries(values)) await onEditParam(node.id, key, value);
      for (const [key, value] of Object.entries(values)) handleParamChange(key, value);
    };
    const generation = mediaGenerationViewModel(materialType, paramsDraft);
    const geometryControl = (geometry: GeometryViewModel) => <MediaGeometryControl {...geometry} onApply={({ ratio: nextRatio, width: nextWidth, height: nextHeight, count }) => applySettings({ aspect_ratio: nextRatio, width: nextWidth, height: nextHeight, output_count: count })} />;
    if (isTextNode) return null;
    if (node.kind === "workflow") return <WorkflowGenerationControl key={`${projectId}/${node.id}`} projectId={projectId} nodeId={node.id} values={paramsDraft} localGpuEnabled={localGpuEnabled} onApply={applySettings} />;
    if (generation?.kind === "image") {
      return <>
        <ImageGenerationControl values={paramsDraft} workflows={availableWorkflows} localGpuEnabled={localGpuEnabled} onApply={async (values) => {
          if (node.config && onEditParams) await applySettings(values);
          else {
            for (const [key, value] of Object.entries(values)) {
              await onEditParam(node.id, key, value);
              handleParamChange(key, value);
            }
          }
        }} />
        {generation.cloudMappingMissing && <span className="nop-generation-warning">云端映射待配置</span>}
          {generation.showGeometry && (currentImageMode === "image_edit" && currentCapability === "high_res_local_edit"
            ? <><span className="nop-generation-warning">保留原图尺寸 · 局部 {String(paramsDraft.crop_size ?? 768)} px</span><QuickSelect label="生成数量" value={String(paramsDraft.output_count ?? 1)} choices={[1,2,3,4].map((count) => [String(count), `${count} 张`])} onChange={(value) => { void applySettings({ output_count: Number(value) }); }} /></>
            : geometryControl(generation.geometry))}
      </>;
    }
    if (generation?.kind === "video") {
      const editMaterialId = generatedOutputId || String(node.material_id ?? paramsDraft.material_id ?? node.params.material_id ?? "");
      return <>
        {editMaterialId && <VideoEditAction key={editMaterialId} materialId={editMaterialId} label={node.title} />}
        <VideoGenerationControl values={paramsDraft} localH3Enabled={localH3Enabled} localGpuEnabled={localGpuEnabled} onApply={async (values) => {
          if (node.config && onEditParams) await applySettings(values);
          else {
            for (const [key, value] of Object.entries(values)) {
              await onEditParam(node.id, key, value);
              handleParamChange(key, value);
            }
          }
        }} />
        {generation.cloudMappingMissing && <span className="nop-generation-warning">云端映射待配置</span>}
        {generation.showGeometry && (generation.backend === "comfyui" ? <>
          {quickSelect("本地视频档位", String(paramsDraft.local_video_tier ?? "production"), Object.entries(LOCAL_VIDEO_PRESETS).map(([id, preset]) => [id, `${preset.label} · ${preset.megapixels} MP`]), (value) => {
            const tier = LocalVideoTier.parse(value);
            const [width, height] = localVideoDimensions(tier, generation.geometry.ratio);
            void applySettings({ local_video_tier: tier, width, height, steps: LOCAL_VIDEO_PRESETS[tier].steps });
          })}
          {quickSelect("视频画幅", generation.geometry.ratio, generation.geometry.capabilities.ratios.map(([id, label]) => [id, label]), (ratio) => {
            const [width, height] = localVideoDimensions(LocalVideoTier.parse(paramsDraft.local_video_tier ?? "production"), ratio);
            void applySettings({ aspect_ratio: ratio, width, height });
          })}
          {quickSelect("生成数量", String(generation.geometry.count), generation.geometry.capabilities.counts.map((count) => [String(count), `${count} 段`]), (value) => { void applySettings({ output_count: Number(value) }); })}
        </> : geometryControl(generation.geometry))}
        {generation.showGeometry && <DurationControl kind="video" {...generation.duration} onApply={(seconds) => applySettings({ runninghub_duration_seconds: seconds, length: Math.round(seconds * 24) + 4 })} />}
      </>;
    }
    if (generation?.kind === "audio") {
      const { mode } = generation;
      return <>
        {quickSelect("音频处理方式", mode, [["import", "导入音频"], ["tts", "文本配音"], ...(mode === "music" ? [["music", "历史音乐 · 只读"] as [string, string]] : [])], (value) => { if (value !== "music") setQuickParam("mode", value); })}
        {mode === "tts" && quickSelect("配音音色", generation.voiceId, [["Microsoft Huihui Desktop", "Huihui · 女声"], ["Microsoft Kangkang", "Kangkang · 男声"], ["Microsoft Yaoyao", "Yaoyao · 女声"], ["Microsoft Zira Desktop", "Zira · 英语女声"]], (value) => setQuickParam("voice_id", value))}
        {mode === "music" && <MusicGenerationControl key={`${projectId}/${node.id}/music`} values={paramsDraft} />}
      </>;
    }
    return null;
  };

  /** Run the node with the prompt the user wrote: the page writes it into the node, then runs it. No chat session is involved. */
  const handleRunWithPrompt = () => {
    const trimmed = promptText.trim();
    if (retiredMusic || !isGeneratedMaterial || !onRunWithPrompt || !trimmed || (promptRunning && !localForegroundRun)) return;
    const cloudKind = materialType === "material.image" ? "image" : materialType === "material.video" ? "video" : null;
    if (cloudKind && paramsDraft.preferred_backend === "runninghub" && !cloudWorkflowConfigured(cloudKind, paramsDraft)) {
      onToast?.("请先在下方“工作流 · 待配置”中填写 RunningHub 工作流和输入节点 ID");
      return;
    }
    const ticket = runGuardRef.current.begin(panelScope, localForegroundRun);
    if (!ticket) return;
    const stillCurrent = () => runGuardRef.current.isCurrent(ticket);
    setPromptRunning(true);
    void Promise.resolve().then(() => onRunWithPrompt(node.id, trimmed))
      .catch((error) => { if (stillCurrent()) onToast?.(`生成失败：${formatApiError(error)}`); })
      .finally(() => { if (runGuardRef.current.finish(ticket)) setPromptRunning(false); });
  };

  const handlePromptKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !(e.currentTarget instanceof HTMLInputElement)) {
      e.preventDefault();
      handleRunWithPrompt();
    }
  };

  // Add custom param
  const handleAddCustomParam = () => {
    const trimmedK = customKey.trim();
    if (!trimmedK) return;
    let parsedVal: unknown = customVal;
    if (customVal === "true") parsedVal = true;
    else if (customVal === "false") parsedVal = false;
    else if (!isNaN(Number(customVal)) && customVal !== "") parsedVal = Number(customVal);

    handleParamChange(trimmedK, parsedVal);
    onEditParam(node.id, trimmedK, parsedVal);
    setCustomKey("");
    setCustomVal("");
    setShowAddParam(false);
  };

  const kindLabel = KIND_LABELS[node.kind] || KIND_LABELS.comfy;

  // Left Content rendering by kind
  const renderLeftContentBody = () => {
    switch (node.kind) {
      case "tool": {
        const typeId = String(node.params.type_id ?? "");
        const config: Record<string, Array<{ key: string; label: string; type?: "select" | "text"; choices?: string[] }>> = {
          "tool.image.grid": [{ key: "rows", label: "行数" }, { key: "columns", label: "列数" }],
          "tool.image.collage": [{ key: "layout", label: "拼接方向", type: "select", choices: ["horizontal", "vertical"] }],
          "tool.image.crop_resize": [{ key: "mode", label: "处理方式", type: "select", choices: ["resize", "crop"] }, { key: "aspect_ratio", label: "缩放比例", type: "select", choices: ["free", "source"] }, { key: "x", label: "起点 X" }, { key: "y", label: "起点 Y" }, { key: "width", label: "宽度" }, { key: "height", label: "高度" }],
          "tool.video.frames": [{ key: "time_seconds", label: "起始秒数" }, { key: "interval_seconds", label: "抽帧间隔/秒" }, { key: "count", label: "张数（最多 9）" }],
          "tool.video.trim": [{ key: "start_seconds", label: "起始秒数" }, { key: "end_seconds", label: "结束秒数" }, { key: "video_codec", label: "视频编码", type: "select", choices: ["h264", "hevc"] }, { key: "crf", label: "画质 CRF（0–51）" }],
          "tool.audio.master": [{ key: "target_lufs", label: "目标响度 LUFS" }, { key: "target_true_peak_dbtp", label: "真峰值上限 dBTP" }, { key: "target_lra_lu", label: "响度范围目标 LU" }],
          "tool.audio.trim": [{ key: "start_seconds", label: "起始秒数" }, { key: "end_seconds", label: "结束秒数" }, { key: "format", label: "输出格式", type: "select", choices: ["wav", "mp3", "aac"] }],
          "tool.audio.separate_stems": [{ key: "threads", label: "CPU 线程数（1–32）" }, { key: "shifts", label: "随机平移次数 shifts（1–10）" }, { key: "overlap", label: "分段重叠 overlap（0.1–0.9）" }, { key: "seed", label: "随机种子" }],
          "tool.image.upscale": [{ key: "model", label: "本地模型", type: "select", choices: ["UltraSharp"] }, { key: "scale", label: "放大倍率（2–4）" }],
          "tool.image.erase": [{ key: "method", label: "消除算法", type: "select", choices: ["telea", "ns"] }, { key: "radius", label: "邻域半径（1–50）" }],
          "tool.image.inpaint": [{ key: "prompt", label: "局部重绘指令", type: "text" }, { key: "edit_strength", label: "模型融合强度（0.05–1）" }],
          "tool.image.outpaint": [{ key: "prompt", label: "扩图指令", type: "text" }, { key: "width", label: "目标宽度" }, { key: "height", label: "目标高度" }],
        };
        const numberLimits: Record<string, { min: number; max?: number }> = {
          rows: { min: 1, max: 9 }, columns: { min: 1, max: 9 }, count: { min: 1, max: 9 },
          x: { min: 0 }, y: { min: 0 }, width: { min: 1, max: 8192 }, height: { min: 1, max: 8192 },
          time_seconds: { min: 0 }, start_seconds: { min: 0 }, end_seconds: { min: 0 }, interval_seconds: { min: 0.001 },
          crf: { min: 0, max: 51 }, scale: { min: 2, max: 4 }, radius: { min: 1, max: 50 },
          target_lufs: { min: -70, max: -5 }, target_true_peak_dbtp: { min: -9, max: 0 }, target_lra_lu: { min: 1, max: 50 },
          edit_strength: { min: 0.05, max: 1 },
          threads: { min: 1, max: 32 }, shifts: { min: 1, max: 10 }, overlap: { min: 0.1, max: 0.9 }, seed: { min: 0, max: 4294967295 },
        };
        const choiceLabels: Record<string, string> = {
          horizontal: "横向拼接", vertical: "纵向拼接",
          resize: "缩放图片", crop: "裁剪区域",
          free: "自由尺寸", source: "保持原图比例",
          h264: "H.264", hevc: "H.265 / HEVC",
          wav: "WAV", mp3: "MP3", aac: "AAC",
          telea: "Telea 消除", ns: "Navier–Stokes 消除",
        };
        return <div className="nop-tool-config">
          {typeId === "tool.audio.master" && <div className="nop-fallback-text"><UiIcon name="audio" size={14} />输出 48kHz / 24bit WAV 与实测检测报告。处理完成后需听审并批准歌曲版本。</div>}
          {typeId === "tool.audio.separate_stems" && <div className="nop-fallback-text"><UiIcon name="audio" size={14} />本机 CPU htdemucs 分轨：输入须为 48kHz 双声道完整歌曲（≤600 秒），输出 24bit 人声、伴奏 WAV 与分轨报告（记录 demucs、torch 版本与脚本 SHA256）。默认参数即冻结后期配置，改动后的运行不能用于派生母带证明。</div>}
          {typeId === "tool.audio.mix_master" && (() => {
            const mix = (paramsDraft.mix ?? MUSIC_POSTPRODUCTION_MIX_DEFAULTS) as { vocal?: { gain_db?: number }; instrumental?: { gain_db?: number }; headroom_dbtp?: number };
            const master = (paramsDraft.master ?? MUSIC_POSTPRODUCTION_MASTER_DEFAULTS) as { target_lufs?: number; true_peak_dbtp?: number; lra_lu?: number };
            return <div className="nop-fallback-text"><UiIcon name="audio" size={14} />连接原音与同一次分轨的人声、伴奏。混音：人声 {mix.vocal?.gain_db ?? 0} dB、伴奏 {mix.instrumental?.gain_db ?? 0} dB、余量 {mix.headroom_dbtp ?? -3} dBTP；母带：{master.target_lufs ?? -16} LUFS / {master.true_peak_dbtp ?? -1.5} dBTP / LRA {master.lra_lu ?? 11}。输出母带、混音、浮点混音与报告，需听审。参数为冻结后期配置，仅可经 API 修改，修改后的运行不能用于派生母带证明。</div>;
          })()}
          {typeId === "tool.audio.listening_copy" && <div className="nop-fallback-text"><UiIcon name="audio" size={14} />输出 FLAC 单声道 16kHz 收听副本，仅供模型原音复核，不能用于发行或真人试听。时长与输入相差超过 50ms 或文件超过 14MiB 时拒绝，绝不截断；核验结果写在输出素材元数据中。</div>}
          {typeId === "tool.music.instrumental_score" && <div className="nop-fallback-text">将模型原谱的主旋律转入器乐声部，保留音高、起点、时值与和弦；异常曲谱拒绝转换。谱面无人声不能代替实际试听检查。</div>}
          <div className="nop-fallback-text">执行输入必须连接左侧具名端口，才能运行。</div>
          {(config[typeId] ?? []).filter((field) => typeId !== "tool.image.crop_resize" ||
            (String(paramsDraft.mode ?? "resize") === "crop" ? field.key !== "aspect_ratio" : field.key !== "x" && field.key !== "y")
          ).map((field) => <Field key={field.key} className="nop-field-group" label={field.label}>

            {field.type === "text" ? <Textarea className="ds-textarea" rows={3} value={String(paramsDraft[field.key] ?? "")} onChange={(event) => handleParamChange(field.key, event.target.value)} onBlur={(event) => handleParamBlur(field.key, event.target.value.trim() ? event.target.value : undefined)} placeholder="描述目标区域或画面扩展内容" /> : field.type === "select" ? <Select value={String(paramsDraft[field.key] ?? (field.key === "video_codec" ? "h264" : field.key === "format" ? "wav" : field.key === "aspect_ratio" ? "free" : field.key === "model" ? "UltraSharp" : field.key === "method" ? "telea" : ""))} onValueChange={(selectedValue) => { handleParamChange(field.key, selectedValue); handleParamBlur(field.key, selectedValue); }}>
              {(field.choices ?? []).map((choice) => <option key={choice} value={choice}>{choiceLabels[choice] ?? choice}</option>)}
            </Select> : <Input className="ds-input" type="number" min={numberLimits[field.key]?.min} max={numberLimits[field.key]?.max} step={field.key.startsWith("target_") ? "0.1" : field.key === "interval_seconds" ? "0.001" : field.key === "edit_strength" || field.key === "overlap" ? "0.05" : field.key.includes("seconds") ? "0.1" : "1"} value={String(paramsDraft[field.key] ?? (field.key === "radius" ? 3 : ""))} onChange={(event) => handleParamChange(field.key, event.target.value === "" ? "" : Number(event.target.value))} onBlur={(event) => {
              if (event.target.value !== "") {
                const limits = numberLimits[field.key];
                const entered = Number(event.target.value);
                const normalized = limits ? Math.min(limits.max ?? Infinity, Math.max(limits.min, entered)) : entered;
                handleParamChange(field.key, normalized);
                handleParamBlur(field.key, normalized);
                return;
              }
              if ((typeId === "tool.image.grid" && (field.key === "rows" || field.key === "columns")) || (typeId === "tool.video.frames" && field.key === "count")) {
                handleParamChange(field.key, Number(node.params[field.key] ?? (field.key === "count" ? 1 : 2)));
                return;
              }
              handleParamBlur(field.key, undefined);
            }} placeholder="按需填写" />}
          </Field>)}
          {toolOutputs.length > 0 && <div className="nop-tool-results">
            <div className="nop-section-title"><span>实际产物 · {toolOutputs.length}</span></div>
            {toolOutputs.map((item) => <div className="nop-tool-result" key={item.port}>
              <span className="nop-tool-result-port">{item.port}</span>
              {item.media.kind === "image" && item.media.url && <button type="button" className={`nop-tool-result-preview${typeId === "tool.image.remove_bg" ? " is-transparent" : ""}`} onClick={() => { const images = toolOutputs.filter(output => output.media.kind === 'image' && output.media.url); setPreviewImg({ items: images.map(output => ({ url: output.media.url!, kind: 'image', caption: output.port })), index: images.findIndex(output => output.port === item.port) }); }} aria-label={`预览 ${item.port}`}><img src={item.media.url} alt={item.port} /></button>}
              {item.media.kind === "video" && item.media.url && <><VideoPlayer preload="metadata" src={item.media.url} className="nop-tool-result-video" aria-label={`${item.port} 视频预览`} /><MediaInfoBadge materialId={item.materialId} kind="video" /><VideoEditAction key={item.materialId} materialId={item.materialId} label={node.title} /></>}
              {item.media.kind === "audio" && item.media.url && <div className="nop-tool-result-audio"><div className="nop-tool-result-wave" aria-label={`${item.port} 音频波形`}>{(item.media.peaks ?? DEFAULT_AUDIO_PEAKS).map((peak, index) => <span key={index} style={{ height: `${Math.max(8, Math.round(peak * 100))}%` }} />)}</div><AudioPlayer  preload="metadata" src={item.media.url} aria-label={`${item.port} 音频试听`} /></div>}
              <a href={materialDownloadUrl(item.materialId)} download aria-label={`下载 ${item.port}`}>下载</a>
            </div>)}
          </div>}
          {!EXECUTABLE_TOOL_TYPES.has(typeId) && <div className="nop-fallback-text">此 AI 工具尚未接通真实模型，当前不可运行。</div>}
        </div>;
      }
      case "material": {
        if (node.params.type_id === "material.text" || node.params.mime === "text/plain" || node.params.mime === "text/markdown") {
          return <div className="nop-text-settings">
            <div className="nop-section-title"><span>文本设置</span></div>
            <div className="nop-fallback-text">Markdown · {String(paramsDraft.text ?? "").length} 字。双击卡片直接编辑渲染后的正文。</div>
          </div>;
        }
        const isImageNode = node.params.type_id === "material.image";
        const isVideoNode = node.params.type_id === "material.video";
        const isAudioNode = node.params.type_id === "material.audio";
        const materialId = isGeneratedMaterial ? generatedOutputId : String(
          paramsDraft.material_id ?? node.params?.material_id ?? (node as any).material_id ?? ""
        );
        const chosenSubject = subjectsList.find((subject) => subject.subject_id === String(paramsDraft.subject_id ?? ""));
        const subjectControls = <FormGrid className="nop-tool-dimension-row">
          <Field className="nop-field-group" label="主体参考"><Select aria-label="生成主体参考" value={String(paramsDraft.subject_id ?? "")} onValueChange={(selectedValue) => { const id = selectedValue; handleParamChange("subject_id", id); handleParamChange("subject_version", ""); void Promise.resolve(onEditParam(node.id, "subject_id", id)).then(() => onEditParam(node.id, "subject_version", "")).catch((error) => onToast?.(formatApiError(error))); }}><option value="">不指定主体</option>{subjectsList.map((subject) => <option key={subject.subject_id} value={subject.subject_id}>{subject.name} · {subject.kind}</option>)}</Select></Field>
          {chosenSubject && <Field className="nop-field-group" label="主体版本"><Select aria-label="生成主体版本" value={String(paramsDraft.subject_version ?? "")} onValueChange={(selectedValue) => { handleParamChange("subject_version", selectedValue); handleParamBlur("subject_version", selectedValue); }}><option value="">跟随最新 v{chosenSubject.version}</option>{Array.from({ length: chosenSubject.version }, (_, index) => <option key={index + 1} value={index + 1}>固定 v{index + 1}</option>)}</Select></Field>}
        </FormGrid>;
        return (
          <>
            {isImageNode && <div className="nop-image-generation-controls">
              <div className="nop-section-title"><span>图片节点模式 (3层配置)</span></div>
              {/* ① 任务类型 */}
              <Field className="nop-field-group" label="① 处理方式 (任务类型)">
                <Select value={String(paramsDraft.mode ?? "import")} onValueChange={(selectedValue) => {
                  const mode = selectedValue;
                  handleParamChange("mode", mode);
                  const defaultProfile = mode === "text_to_image" ? "krea.turbo" : mode === "image_to_image" ? "qwen.i2i" : "image-edit.qwen.standard";
                  const defaultWf = mode === "text_to_image" ? "krea2_turbo_t2i_i2i" : (paramsDraft.edit_scene === "head_swap" || paramsDraft.edit_scene === "outfit_swap" || paramsDraft.edit_scene === "multi_ref") ? "qwen_edit_multi_ref" : "qwen_edit_basic";
                  handleParamChange("profile_ref", defaultProfile);
                  handleParamChange("workflow_id", defaultWf);
                  onEditParam(node.id, "mode", mode);
                  onEditParam(node.id, "profile_ref", defaultProfile);
                  onEditParam(node.id, "workflow_id", defaultWf);
                  if (mode !== "text_to_image" && paramsDraft.preferred_backend === "runninghub") handleParamChange("preferred_backend", "comfyui");
                }}>
                  <option value="import">导入或引用图片</option>
                  <option value="text_to_image">文生图{paramsDraft.preferred_backend === "runninghub" ? " · RunningHub 工作流" : " · Krea 2"}</option>
                  <option value="image_to_image">图生图 · Qwen 2.1</option>
                  <option value="image_edit">整体改图 · Qwen 2.1</option>
                </Select>
              </Field>
              {/* ② 改图子场景 (仅 image_edit) */}
              {paramsDraft.mode === "image_edit" && (
                <Field className="nop-field-group" label="② 改图类型 (子场景)">
                  <Select value={String(paramsDraft.edit_scene ?? "instruct")} onValueChange={(selectedValue) => {
                    const scene = selectedValue;
                    handleParamChange("edit_scene", scene);
                    const wf = (scene === "head_swap" || scene === "outfit_swap" || scene === "multi_ref") ? "qwen_edit_multi_ref" : "qwen_edit_basic";
                    handleParamChange("workflow_id", wf);
                    onEditParam(node.id, "edit_scene", scene);
                    onEditParam(node.id, "workflow_id", wf);
                  }}>
                    <option value="head_swap">换头 · Head Swap (2图)</option>
                    <option value="outfit_swap">换身 · Outfit Swap (2图)</option>
                    <option value="instruct">指令改图 · Instruct (1图)</option>
                    <option value="multi_ref">多参考合成 · Multi-Ref (多图)</option>
                    <option value="background">换背景RGBA · Background (1图)</option>
                  </Select>
                </Field>
              )}

              {/* ③ 执行工作流 (工作流池) */}
              {["text_to_image", "image_to_image", "image_edit"].includes(String(paramsDraft.mode ?? "")) && (
                <Field className="nop-field-group" label="③ 执行工作流 (池内可选)">
                  <Select value={String(paramsDraft.workflow_id ?? "")} onValueChange={(selectedValue) => {
                    const wfid = selectedValue;
                    handleParamChange("workflow_id", wfid);
                    const selectedWf = availableWorkflows.find((w) => w.workflow_id === wfid);
                    // Qwen Image 2.1 only edits (user 2026-11-07): its workflows are never offered for text-to-image.
                    const newProfile = selectedWf?.model === "qwen-2.1" && paramsDraft.mode !== "text_to_image"
                      ? "image-edit.qwen.standard"
                      : (selectedWf?.model === "krea2" ? "krea.turbo" : undefined);
                    if (newProfile) {
                      handleParamChange("profile_ref", newProfile);
                      onEditParam(node.id, "profile_ref", newProfile);
                    }
                    onEditParam(node.id, "workflow_id", wfid);
                  }}>
                    {availableWorkflows.map((w) => (
                      <option key={w.workflow_id} value={w.workflow_id}>
                        {w.name}{w.recommended ? " (推荐默认)" : ""} · {w.model}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}

              {/* 动态输入图数量提示 */}
              {["text_to_image", "image_to_image", "image_edit"].includes(String(paramsDraft.mode ?? "")) && (
                <div className="nop-fallback-text is-info">
                  {paramsDraft.mode === "text_to_image" && "输入要求：纯文本提示词生图，无需连接图片输入端口。"}
                  {paramsDraft.mode === "image_to_image" && "输入要求：需要 1 张输入底图（连接至左侧 image 输入端口）。"}
                  {paramsDraft.mode === "image_edit" && (
                    (paramsDraft.edit_scene === "head_swap" || paramsDraft.edit_scene === "outfit_swap")
                      ? "输入要求：需要 2 张输入图（底模连入 image 端口，目标参考连入 ref_image 端口）。"
                      : paramsDraft.edit_scene === "multi_ref"
                        ? "输入要求：需要多张输入图（底图连入 image 端口，参考图连入 ref_image 端口）。"
                        : "输入要求：需要 1 张原图（待编辑图片连入 image 端口）。"
                  )}
                </div>
              )}

              {["text_to_image", "image_to_image", "image_edit"].includes(String(paramsDraft.mode ?? "")) && <>
                <div className="nop-capability-strip" aria-label="图片生成能力">
                  <span>模型：{paramsDraft.preferred_backend === "runninghub" ? "由工作流决定" : paramsDraft.mode === "text_to_image" ? "Krea 2" : "Qwen Image 2.1"}</span>
                  <span>工作流：{availableWorkflows.find((w) => w.workflow_id === paramsDraft.workflow_id)?.name || String(paramsDraft.workflow_id || "默认")}</span>
                  <span>比例：{paramsDraft.preferred_backend === "runninghub" ? "工作流决定" : aspectLabel(paramsDraft.width ?? 512, paramsDraft.height ?? 512)}</span>
                  <span>分辨率：{paramsDraft.preferred_backend === "runninghub" ? "工作流决定" : `${paramsDraft.width ?? 512}×${paramsDraft.height ?? 512}`}</span>
                  <span>单次：1 张</span>
                </div>
                <Field className="nop-field-group" label="执行后端"><Select value={String(paramsDraft.preferred_backend ?? defaultBackend)} onValueChange={(selectedValue) => { const backend = selectedValue; handleParamChange("preferred_backend", backend); onEditParam(node.id, "preferred_backend", backend); }}>{showLocalOption(paramsDraft.preferred_backend) && <option value="comfyui">本地 GPU · ComfyUI</option>}<option value="runninghub" disabled={paramsDraft.mode !== "text_to_image"}>RunningHub 云端</option>{Boolean(paramsDraft.preferred_backend) && !["comfyui", "runninghub"].includes(String(paramsDraft.preferred_backend)) && <option value={String(paramsDraft.preferred_backend)} disabled>无效后端 · {String(paramsDraft.preferred_backend)}</option>}</Select></Field>
                {paramsDraft.preferred_backend === "runninghub" && <><Field className="nop-field-group" label="RunningHub 工作流 ID"><Input className="ds-input" value={String(paramsDraft.runninghub_workflow_id ?? "")} onChange={(event) => handleParamChange("runninghub_workflow_id", event.target.value)} onBlur={(event) => handleParamBlur("runninghub_workflow_id", event.target.value)} placeholder="填入已验证的 workflowId" /></Field><Field className="nop-field-group" label="提示词节点 ID"><Input className="ds-input" value={String(paramsDraft.runninghub_prompt_node_id ?? "")} onChange={(event) => handleParamChange("runninghub_prompt_node_id", event.target.value)} onBlur={(event) => handleParamBlur("runninghub_prompt_node_id", event.target.value)} placeholder="填入接收提示词的节点 ID" /></Field></>}
                <Field className="nop-field-group" label="生成提示词">
                  <Textarea
                    className="ds-textarea"
                    rows={3}
                    value={String(paramsDraft.prompt ?? paramsDraft.text ?? "")}
                    onChange={(event) => handleParamChange("prompt", event.target.value)}
                    onBlur={(event) => handleParamBlur("prompt", event.target.value)}
                    placeholder={
                      paramsDraft.mode === "text_to_image"
                        ? "Krea 2 四层镜头：[主体描述] + [摄影机位/景别/角度] + [光影与环境氛围] + [质感/胶片/渲染规格]"
                        : paramsDraft.mode === "image_to_image"
                          ? "Qwen 2.1 图生图：基于原图 <image1> 进行衍生重绘，描述画面变化与风格"
                          : paramsDraft.edit_scene === "head_swap"
                            ? "换头语法：将 <image1> 中的人物面部替换为 <image2> 的面部特征，保持原发型、肤色与光影融合"
                            : paramsDraft.edit_scene === "outfit_swap"
                              ? "换身语法：将 <image1> 人物的服装替换为 <image2> 的服装样式与材质，保持人物原有姿态"
                              : paramsDraft.edit_scene === "multi_ref"
                                ? "多参考语法：基于 <image1> 底图，融合 <image2> 的面部与 <image3> 的服装..."
                                : paramsDraft.edit_scene === "background"
                                  ? "换背景RGBA语法：抠出 <image1> 中的主体并将背景替换为...保持边缘发丝自然"
                                  : "Qwen 指令语法：将 <image1> 中的...修改为...，直接输入自然语言修改指令"
                    }
                  />
                </Field>
                {subjectControls}
                {paramsDraft.mode === "image_edit" && <div className="nop-fallback-text">整体编辑可能改变背景；指定区域的保留与重绘请使用遮罩工具。</div>}
                {paramsDraft.mode === "image_to_image" && <Field className="nop-field-group" label="变化强度（0–1）"><Input className="ds-input" type="number" min="0.05" max="1" step="0.05" value={String(paramsDraft.denoise ?? 0.7)} onChange={(event) => handleParamChange("denoise", Number(event.target.value))} onBlur={(event) => handleParamBlur("denoise", Number(event.target.value))} /></Field>}
                {paramsDraft.preferred_backend !== "runninghub" && <FormGrid className="nop-tool-dimension-row">
                  {(["width", "height", "seed"] as const).map((key) => <Field className="nop-field-group" key={key} label={key === "width" ? "宽度" : key === "height" ? "高度" : "种子"}><Input className="ds-input" type="number" min={key === "seed" ? 0 : 64} step={key === "seed" ? 1 : 64} value={String(paramsDraft[key] ?? (key === "seed" ? 0 : 512))} onChange={(event) => handleParamChange(key, Number(event.target.value))} onBlur={(event) => handleParamBlur(key, Number(event.target.value))} /></Field>)}
                </FormGrid>}
              </>}
            </div>}
            {isVideoNode && <div className="nop-image-generation-controls">
              <div className="nop-section-title"><span>视频节点模式</span></div>
              <Field className="nop-field-group" label="处理方式"><Select value={String(paramsDraft.mode ?? "import")} onValueChange={(selectedValue) => { handleParamChange("mode", selectedValue); onEditParam(node.id, "mode", selectedValue); }}><option value="import">导入或引用视频</option><option value="first_frame_to_video">首帧生成视频 · H3</option></Select></Field>
              {paramsDraft.mode === "first_frame_to_video" && <>
                <div className="nop-capability-strip" aria-label="视频生成能力"><span>模型：{localVideoUnavailable ? "MiniMax H3 · 运行时启动" : "MiniMax H3"}</span><span>画幅：{aspectLabel(paramsDraft.width ?? 768, paramsDraft.height ?? 432)}</span><span>单次：1 条</span></div>
                <div className="nop-fallback-text">连接图片到 first_frame 输入端，或选择有主参考图的主体；生成结果保存为带音轨的视频。</div>
                <Field className="nop-field-group" label="执行后端"><Select value={String(paramsDraft.preferred_backend ?? defaultBackend)} onValueChange={(selectedValue) => { const backend = selectedValue; handleParamChange("preferred_backend", backend); onEditParam(node.id, "preferred_backend", backend); }}>{showLocalOption(paramsDraft.preferred_backend) && <option value="comfyui" disabled={!localH3Enabled}>本地 GPU · {localH3Enabled ? "ComfyUI" : "H3 当前不可用"}</option>}<option value="runninghub">RunningHub 云端</option>{Boolean(paramsDraft.preferred_backend) && !["comfyui", "runninghub"].includes(String(paramsDraft.preferred_backend)) && <option value={String(paramsDraft.preferred_backend)} disabled>无效后端 · {String(paramsDraft.preferred_backend)}</option>}</Select></Field>
                {localGpuEnabled && !localH3Enabled && <div className="nop-fallback-text">本地 H3 模型在当前环境未通过健康验证；请使用已接通的 RunningHub 视频工作流。</div>}
                <Field className="nop-field-group" label="视频提示词"><Textarea className="ds-textarea" rows={3} value={String(paramsDraft.prompt ?? paramsDraft.text ?? "")} onChange={(event) => handleParamChange("prompt", event.target.value)} onBlur={(event) => handleParamBlur("prompt", event.target.value)} placeholder="描述主体动作、镜头运动和声音，也可连接文本节点" /></Field>
                <FormGrid className="nop-tool-dimension-row">
                  <Field className="nop-field-group" label="景别"><Select value={String(paramsDraft.shot_size ?? "auto")} onValueChange={(selectedValue) => { handleParamChange("shot_size", selectedValue); handleParamBlur("shot_size", selectedValue); }}><option value="auto">由提示词决定</option><option value="wide">全景</option><option value="medium">中景</option><option value="closeup">特写</option></Select></Field>
                  <Field className="nop-field-group" label="机位"><Select value={String(paramsDraft.camera_angle ?? "auto")} onValueChange={(selectedValue) => { handleParamChange("camera_angle", selectedValue); handleParamBlur("camera_angle", selectedValue); }}><option value="auto">由提示词决定</option><option value="eye">平视</option><option value="high">俯拍</option><option value="low">仰拍</option></Select></Field>
                  <Field className="nop-field-group" label="运镜"><Select value={String(paramsDraft.camera_move ?? "auto")} onValueChange={(selectedValue) => { handleParamChange("camera_move", selectedValue); handleParamBlur("camera_move", selectedValue); }}><option value="auto">由提示词决定</option><option value="static">固定机位</option><option value="push">缓慢推近</option><option value="orbit">环绕</option><option value="pan">横移</option></Select></Field>
                </FormGrid>
                {subjectControls}
                {paramsDraft.preferred_backend === "runninghub" ? <>
                  {([ ["runninghub_workflow_id", "RunningHub 工作流 ID"], ["runninghub_prompt_node_id", "提示词节点 ID"], ["runninghub_image_node_id", "首帧 LoadImage 节点 ID"], ["runninghub_duration_node_id", "时长节点 ID"], ["runninghub_steps_node_id", "步数节点 ID（可选）"], ["runninghub_seed_node_id", "种子节点 ID（可选）"] ] as const).map(([key, label]) => <Field className="nop-field-group" key={key} label={label}><Input className="ds-input" value={String(paramsDraft[key] ?? "")} onChange={(event) => handleParamChange(key, event.target.value)} onBlur={(event) => handleParamBlur(key, event.target.value)} /></Field>)}
                  <Field className="nop-field-group" label="云端时长（5–15 秒）"><Input className="ds-input" type="number" min="5" max="15" step="0.01" value={String(paramsDraft.runninghub_duration_seconds ?? 5)} onChange={(event) => handleParamChange("runninghub_duration_seconds", Number(event.target.value))} onBlur={(event) => handleParamBlur("runninghub_duration_seconds", Number(event.target.value))} /></Field>
                  <div className="nop-fallback-text">比例、尺寸与时长由底栏明确设置，并写入云端工作流对应输入。</div>
                </> : <FormGrid className="nop-tool-dimension-row">{(["width", "height", "length", "seed"] as const).map((key) => <Field className="nop-field-group" key={key} label={key === "width" ? "宽度" : key === "height" ? "高度" : key === "length" ? "帧数" : "种子"}><Input className="ds-input" type="number" min={key === "seed" ? 0 : key === "length" ? 1 : 64} step={key === "seed" || key === "length" ? 1 : 64} value={String(paramsDraft[key] ?? (key === "length" ? 22 : key === "seed" ? 0 : 512))} onChange={(event) => handleParamChange(key, Number(event.target.value))} onBlur={(event) => handleParamBlur(key, Number(event.target.value))} /></Field>)}</FormGrid>}
              </>}
            </div>}
            {isAudioNode && <div className="nop-image-generation-controls">
              <div className="nop-section-title"><span>音频节点模式</span></div>
              <Field className="nop-field-group" label="处理方式"><Select value={String(paramsDraft.mode ?? "import")} onValueChange={(selectedValue) => { if (selectedValue === "music") return; handleParamChange("mode", selectedValue); onEditParam(node.id, "mode", selectedValue); }}><option value="import">导入或引用音频</option><option value="tts">文本配音 · 系统语音</option>{paramsDraft.mode === "music" && <option value="music">历史音乐生成 · 只读</option>}</Select></Field>
              {paramsDraft.mode === "tts" && <>
                <Field className="nop-field-group" label="配音文本"><Textarea className="ds-textarea" rows={3} value={String(paramsDraft.text ?? "")} onChange={(event) => handleParamChange("text", event.target.value)} onBlur={(event) => handleParamBlur("text", event.target.value)} placeholder="输入台词，或从文本节点连入" /></Field>
                <Field className="nop-field-group" label="系统音色"><Select value={String(paramsDraft.voice_id ?? "Microsoft Huihui Desktop")} onValueChange={(selectedValue) => { handleParamChange("voice_id", selectedValue); handleParamBlur("voice_id", selectedValue); }}><option value="Microsoft Huihui Desktop">Huihui · 女声</option><option value="Microsoft Kangkang">Kangkang · 男声</option><option value="Microsoft Yaoyao">Yaoyao · 女声</option><option value="Microsoft Huihui">Huihui · 新版</option><option value="Microsoft Zira Desktop">Zira · 英语女声</option></Select></Field>
                <div className="nop-fallback-text">本机系统语音音质基础，适合草稿配音。</div>
              </>}
              {paramsDraft.mode === "music" && <>
                <MusicGenerationControl key={`${projectId}/${node.id}/music-panel`} values={paramsDraft} />
                <MusicWorkflowResults projectId={projectId} nodeId={node.id} refreshKey={JSON.stringify([node.params, resultVersions])} />
                <SongVersionPicker projectId={projectId} />
              </>}
            </div>}
            {/* 素材大图/多媒体预览块 (最大 120px) */}
            {materialId && (
              <div
                className={`nop-material-preview-block media-${materialMedia?.kind || "unknown"}`}
                onClick={async () => {
                  const targetUrl = materialMedia?.url || materialMediaThumb || getMaterialThumbUrl(materialId);
                  if (targetUrl) {
                    const owner = panelScopeRef.current;
                    const images = materialMedia?.kind === 'image' && resultVersions.length > 1 ? await materialImagePreviews(resultVersions.flatMap((run, index) => Object.entries(run.outputs).map(([port, id]) => ({ id, label: `第 ${resultVersions.length - index} 版 · ${port}` })))) : [];
                    if (panelScopeRef.current !== owner) return;
                    const index = images.findIndex(item => item.url === materialDownloadUrl(materialId));
                    setPreviewImg({
                      items: index >= 0 ? images : [
                        {
                          url: targetUrl,
                          kind: materialMedia?.kind === "video" ? "video" : materialMedia?.kind === "audio" ? "audio" : "image",
                          caption: String(paramsDraft.label ?? node.title),
                        },
                      ],
                      index: Math.max(0, index),
                      caption: String(paramsDraft.label ?? node.title),
                    });
                  }
                }}
                title={
                  materialMedia?.kind === "video"
                    ? "点击预览视频"
                    : materialMedia?.kind === "audio"
                    ? "点击试听音频"
                    : "点击预览素材大图"
                }
              >
                {materialMedia?.kind === "audio" ? (
                  <div className="nop-material-audio-preview">
                    <UiIcon name="music" size={14} />
                    <div className="nop-audio-waveform">
                      {(materialMedia.peaks || DEFAULT_AUDIO_PEAKS).map((val, i) => (
                        <span
                          key={i}
                          className="nop-wave-bar"
                          style={{ height: `${Math.max(15, Math.round(val * 100))}%` }}
                        />
                      ))}
                    </div>
                    {materialMedia?.durationSec !== undefined && materialMedia.durationSec > 0 && (
                      <span className="acp-media-duration-badge">
                        {formatDuration(materialMedia.durationSec)}
                      </span>
                    )}
                    <span className="nop-material-preview-overlay">点击试听</span>
                  </div>
                ) : materialMediaThumb && !materialThumbError ? (
                  <>
                    <img
                      src={materialMediaThumb}
                      alt={String(paramsDraft.label ?? node.title)}
                      className="nop-material-preview"
                      onError={() => setMaterialThumbError(true)}
                    />
                    {materialMedia?.kind === "video" && (
                      <span className="nop-video-play-badge">
                        <UiIcon name="play" size={14} />
                      </span>
                    )}
                    {materialMedia?.durationSec !== undefined && materialMedia.durationSec > 0 && (
                      <span className="acp-media-duration-badge">
                        {formatDuration(materialMedia.durationSec)}
                      </span>
                    )}
                    <span className="nop-material-preview-overlay">
                      <UiIcon name="search" size={14} />
                      点击预览
                    </span>
                  </>
                ) : (
                  <div className="nop-material-fallback">
                    {materialMedia?.kind === "video" ? (
                      <UiIcon name="video" size={14} />
                    ) : (
                      <UiIcon name="image" size={14} />
                    )}
                    {materialMedia?.durationSec !== undefined && materialMedia.durationSec > 0 && (
                      <span className="acp-media-duration-badge">
                        {formatDuration(materialMedia.durationSec)}
                      </span>
                    )}
                    <span className="nop-material-preview-overlay">点击预览</span>
                  </div>
                )}
              </div>
            )}

            <div className="nop-section-title">
              <span>素材说明</span>
            </div>

            <Field className="nop-field-group" label="名称">

              <Input
                type="text"
                className="ds-input"
                value={String(paramsDraft.label ?? node.title)}
                onChange={(e) => handleParamChange("label", e.target.value)}
                onBlur={(e) => handleParamBlur("label", e.target.value)}
                placeholder="输入素材名称或标识..."
              />
            </Field>

            <Field className="nop-field-group" label="备注">

              <Textarea
                className="ds-textarea"
                value={String(paramsDraft.description ?? "")}
                onChange={(e) => handleParamChange("description", e.target.value)}
                onBlur={(e) => handleParamBlur("description", e.target.value)}
                placeholder="关于该物料的视觉特征、光影或参考要点..."
                rows={2}
              />
            </Field>
          </>
        );
      }

      case "subject": {
        return <SubjectEditor projectId={projectId} nodeId={node.id} params={node.params} onEditParam={onEditParam} onGraphUpdated={onGraphUpdated} />;
      }

      case "pipeline": {
        const promptKey =
          node.params.prompt !== undefined
            ? "prompt"
            : node.params.description !== undefined
            ? "description"
            : node.params.text !== undefined
            ? "text"
            : "prompt";
        const promptValue = String(paramsDraft[promptKey] ?? "");

        // Excluded standard keys that have specific controls
        const excludedKeys = new Set([
          "prompt",
          "description",
          "text",
          "label",
          "preferred_backend",
          "seed",
          "steps",
          "cfg",
          "denoise",
        ]);

        const otherParamKeys = Object.keys(paramsDraft).filter((k) => !excludedKeys.has(k));

        return (
          <>
            <div className="nop-section-title">
              <span>生成提示词与描述</span>
              <span className="nop-section-key">{promptKey}</span>
            </div>

            <div className="nop-field-group">
              <Textarea
                className="ds-textarea"
                value={promptValue}
                onChange={(e) => handleParamChange(promptKey, e.target.value)}
                onBlur={(e) => handleParamBlur(promptKey, e.target.value)}
                placeholder="输入正向生成提示词、主体外貌、场景与运镜细节..."
              />
            </div>

            <div className="nop-section-title">
              <span>推理参数矩阵</span>
              <Button size="sm" variant="quiet" icon="plus" onClick={() => setShowAddParam((v) => !v)}>
                {showAddParam ? "取消" : "新增参数"}
              </Button>
            </div>

            {showAddParam && (
              <div className="nop-compact-row is-new">
                <Input
                  type="text"
                  className="nop-compact-input is-name"
                  placeholder="参数名 (如 width)"
                  value={customKey}
                  onChange={(e) => setCustomKey(e.target.value)}
                />
                <Input
                  type="text"
                  className="nop-compact-input"
                  placeholder="参数值"
                  value={customVal}
                  onChange={(e) => setCustomVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddCustomParam();
                  }}
                />
                <Button size="sm" onClick={handleAddCustomParam}>
                  添加
                </Button>
              </div>
            )}

            <div className="nop-compact-grid">
              {/* Preferred Backend */}
              <div className="nop-compact-row">
                <span className="nop-compact-label">调度后端</span>
                <Select
                  value={String(paramsDraft.preferred_backend ?? (localGpuEnabled ? "local" : "runninghub"))}
                  onValueChange={(selectedValue) => {
                    handleParamChange("preferred_backend", selectedValue);
                    onEditParam(node.id, "preferred_backend", selectedValue);
                  }}
                >
                  {(localGpuEnabled || paramsDraft.preferred_backend === "local" || paramsDraft.preferred_backend === "comfyui") && <option value="local">本地 RTX4090</option>}
                  <option value="runninghub">云端 RunningHub</option>
                </Select>
              </div>

              {/* Seed */}
              <div className="nop-compact-row">
                <span className="nop-compact-label">随机种子</span>
                <Input
                  type="number"
                  className="nop-compact-input"
                  value={paramsDraft.seed !== undefined ? Number(paramsDraft.seed) : 42}
                  onChange={(e) => handleParamChange("seed", Number(e.target.value))}
                  onBlur={(e) => handleParamBlur("seed", Number(e.target.value))}
                />
              </div>

              {/* Steps */}
              <div className="nop-compact-row">
                <span className="nop-compact-label">采样步数</span>
                <Input
                  type="number"
                  className="nop-compact-input"
                  value={paramsDraft.steps !== undefined ? Number(paramsDraft.steps) : 20}
                  onChange={(e) => handleParamChange("steps", Number(e.target.value))}
                  onBlur={(e) => handleParamBlur("steps", Number(e.target.value))}
                />
              </div>

              {/* CFG */}
              <div className="nop-compact-row">
                <span className="nop-compact-label">CFG 引导</span>
                <Input
                  type="number"
                  step="0.5"
                  className="nop-compact-input"
                  value={paramsDraft.cfg !== undefined ? Number(paramsDraft.cfg) : 7.0}
                  onChange={(e) => handleParamChange("cfg", Number(e.target.value))}
                  onBlur={(e) => handleParamBlur("cfg", Number(e.target.value))}
                />
              </div>

              {/* Denoise */}
              <div className="nop-compact-row">
                <span className="nop-compact-label">重绘幅度</span>
                <Input
                  type="number"
                  step="0.05"
                  className="nop-compact-input"
                  value={paramsDraft.denoise !== undefined ? Number(paramsDraft.denoise) : 0.75}
                  onChange={(e) => handleParamChange("denoise", Number(e.target.value))}
                  onBlur={(e) => handleParamBlur("denoise", Number(e.target.value))}
                />
              </div>

              {/* Dynamic parameters in node.params */}
              {otherParamKeys.map((k) => {
                const val = paramsDraft[k];
                if (typeof val === "object" && val !== null) return null;
                return (
                  <div key={k} className="nop-compact-row">
                    <span className="nop-compact-label" title={k}>
                      {k}
                    </span>
                    <Input
                      type="text"
                      className="nop-compact-input"
                      value={String(val ?? "")}
                      onChange={(e) => handleParamChange(k, e.target.value)}
                      onBlur={(e) => {
                        let parsed: unknown = e.target.value;
                        if (typeof val === "number" && !isNaN(Number(e.target.value))) {
                          parsed = Number(e.target.value);
                        } else if (typeof val === "boolean") {
                          parsed = e.target.value === "true";
                        }
                        handleParamBlur(k, parsed);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </>
        );
      }

      case "workflow": {
        const pinnedRevision = Number(node.params.workflow_revision ?? 0);
        return (
          <div className="nop-workflow-card">
            <div className="nop-workflow-summary">
              <span className="nop-workflow-name">{node.title}</span>
              {pinnedRevision > 0 && <span className="nop-workflow-io-badge">v{pinnedRevision}</span>}
            </div>
            <Field className="nop-field-group" label="生成份数">
              <Input id="workflow-generation-copies" type="number" min={1} max={12} step={1} value={String(paramsDraft.output_count ?? 1)} onChange={event => handleParamChange('output_count', event.target.value)} onBlur={event => handleParamBlur('output_count', Number(event.target.value))} />
              <p className="ds-hint">同一提示词与参数，使用不同种子分别排队；工作流须暴露种子端口，每份单独计费。</p></Field>
            {libraryWorkflowRevision && libraryWorkflowRevision !== pinnedRevision && <div className="nop-workflow-upgrade"><span>已有 v{libraryWorkflowRevision}；在下方工作流配置中选择版本并核对输入输出。</span></div>}
            {isAsrIOSchema(node.params.io_schema as import("@acp/contract").WorkflowIOSchema | undefined) && <AsrWorkflowResults projectId={projectId} nodeId={node.id} refreshKey={JSON.stringify([node.params, resultVersions])} />}
            {isMusicJobIOSchema(node.params.io_schema as import("@acp/contract").WorkflowIOSchema | undefined) && <MusicWorkflowResults projectId={projectId} nodeId={node.id} refreshKey={JSON.stringify([node.params, resultVersions])} />}
            {isMusicJobIOSchema(node.params.io_schema as import("@acp/contract").WorkflowIOSchema | undefined) && <SongVersionPicker projectId={projectId} />}
            <p className="ds-hint">
              双击节点编辑工作步骤；下方统一配置执行位置、固定版本和输入参数。
            </p>
            <Button size="sm" icon="maximize" onClick={() => onOpenInterior(node.id)}>
              编辑工作流
            </Button>
          </div>
        );
      }

      case "agent": {
        const roleKey = String(paramsDraft.agent_role || "").toLowerCase();
        const roleInfo = AGENT_ROLE_MAP[roleKey] || {
          label: `${node.title} (Agent)`,
          desc: "协同智能体节点，负责特定创作环节的意图发散与任务总控",
        };

        const goalKey =
          node.params.goal_template !== undefined
            ? "goal_template"
            : node.params.browser_goal !== undefined
            ? "browser_goal"
            : "goal";
        const goalValue = String(paramsDraft[goalKey] ?? "");

        return (
          <>
            <div className="nop-agent-role-card">
              <div className="nop-agent-role-info">
                <IconSparkles />
                <div>
                  <div className="nop-agent-role-title">{roleInfo.label}</div>
                  <div className="nop-agent-role-desc">{roleInfo.desc}</div>
                </div>
              </div>
            </div>
            {subjectId && (
              <div className="nop-subject-bind-bar">
                <span>
                  {subjectCoverUrl && !subjectAvatarError ? (
                    <img
                      src={subjectCoverUrl}
                      alt="主体头像"
                      className="nop-subject-avatar"
                      onClick={async () => {
                        try {
                          const items = await resolveSubjectPreviewItems(subjectId, resolvedSubjectName || undefined);
                          if (items.length > 0) {
                            setPreviewImg({ items, caption: `主体: ${resolvedSubjectName}` });
                          } else if (subjectCoverUrl) {
                            setPreviewImg({
                              items: [{ url: subjectCoverUrl, kind: "image" as const, caption: `主体头像: ${resolvedSubjectName}` }],
                              caption: `主体头像: ${resolvedSubjectName}`,
                            });
                          }
                        } catch {
                          if (subjectCoverUrl) {
                            setPreviewImg({
                              items: [{ url: subjectCoverUrl, kind: "image" as const, caption: `主体头像: ${resolvedSubjectName}` }],
                              caption: `主体头像: ${resolvedSubjectName}`,
                            });
                          }
                        }
                      }}
                      onError={() => setSubjectAvatarError(true)}
                      title="点击预览主体全部参考图"
                    />
                  ) : (
                    <UiIcon name="user" size={14} />
                  )}
                  绑定主体：{resolvedSubjectName}
                </span>
              </div>
            )}

            <Field className="nop-field-group" label={<>
                <span>智能体执行目标与提示模板 ({goalKey})</span>
               </>}>

              <Textarea
                className="ds-textarea"
                value={goalValue}
                onChange={(e) => handleParamChange(goalKey, e.target.value)}
                onBlur={(e) => handleParamBlur(goalKey, e.target.value)}
                placeholder="设定智能体的角色职责、生成规范与动作执行准则..."
              />
            </Field>
            {node.params.type_id === "agent.director" && <>
              <div className="nop-fallback-text">连接真实创作目标文本。导演会先规划依赖和预算，再分派编剧模型生成可追踪剧本；图像、视频和质检任务需确认提案后逐项执行。</div>
              <Field className="nop-field-group" label="目标时长（5–300 秒）"><Input className="ds-input" type="number" min="5" max="300" value={Number(paramsDraft.duration_seconds ?? 30)} onChange={(event) => handleParamChange("duration_seconds", Number(event.target.value))} onBlur={(event) => handleParamBlur("duration_seconds", Number(event.target.value))} /></Field>
              <Field className="nop-field-group" label="主体角色"><Select value={String(paramsDraft.subject_id ?? "")} onValueChange={(selectedValue) => { handleParamChange("subject_id", selectedValue); handleParamBlur("subject_id", selectedValue); }}><option value="">不指定主体</option>{subjectsList.map((subject) => <option key={subject.subject_id} value={subject.subject_id}>{subject.name} · {subject.kind}</option>)}</Select></Field>
              {directorPlan && <div className="nop-tool-results"><div className="nop-section-title"><span>总控执行方案</span>{agentOutputId && <a href={materialDownloadUrl(agentOutputId)} download>下载 JSON</a>}</div><div className="nop-judge-report"><p>{directorPlan.goal_summary}</p><small>目标：{directorPlan.deliverable}</small><small>预计 GPU {directorPlan.estimated_total_gpu_minutes} 分钟 · 仅为估算</small><small>编剧子任务：{directorPlan.executed_subtasks?.[0]?.status === "succeeded" ? "真实模型已完成" : "未完成"} · {directorPlan.executed_subtasks?.[0]?.provider_request_id ?? "无回执"}</small>{directorPlan.tasks.map((task) => <article key={task.id}><header><b>{task.role} · {task.id}</b><em>{task.estimated_gpu_minutes} GPU 分钟</em></header><p>{task.description}</p><small>依赖：{task.depends_on.length ? task.depends_on.join("、") : "无"} · 产物：{task.output_type}</small></article>)}</div><Inline className="nop-writer-proposal-actions"><Button size="sm" disabled={directorProposalBusy} onClick={() => void openDirectorProposal()}>{directorProposalBusy ? "准备中…" : "预览画布与时间线提案"}</Button></Inline></div>}
            </>}
            {node.params.type_id === "agent.stylist" && <>
              <div className="nop-fallback-text">连接角色文本或选择主体。运行后真实生成两套服装人台和两款无面发型；只会把明确选中的方案写入主体。</div>
              <Field className="nop-field-group" label="目标主体"><Select value={String(paramsDraft.subject_id ?? "")} onValueChange={(selectedValue) => { const id = selectedValue; const chosen = subjectsList.find((item) => item.subject_id === id); handleParamChange("subject_id", id); handleParamChange("subject_version", chosen?.version ?? null); void Promise.resolve(onEditParam(node.id, "subject_id", id)).then(() => onEditParam(node.id, "subject_version", chosen?.version ?? null)); }}><option value="">仅打样，不写入主体</option>{subjectsList.map((subject) => <option key={subject.subject_id} value={subject.subject_id}>{subject.name} · {subject.kind}</option>)}</Select></Field>
              {paramsDraft.subject_id && paramsDraft.subject_version && <div className="nop-fallback-text">造型参考固定为主体 v{String(paramsDraft.subject_version)}；当前主体 v{resolvedSubject?.version ?? "—"}。{resolvedSubject && Number(paramsDraft.subject_version) < resolvedSubject.version && <Button size="sm" onClick={() => { handleParamChange("subject_version", resolvedSubject.version); onEditParam(node.id, "subject_version", resolvedSubject.version); }}>下次打样使用当前版本</Button>}</div>}
              <Field className="nop-field-group" label="真实生成模型"><Select value={String(paramsDraft.model ?? "krea")} onValueChange={(selectedValue) => { handleParamChange("model", selectedValue); handleParamBlur("model", selectedValue); }}><option value="krea">本地 Krea 2 Turbo</option><option value="qwen">本地 Qwen 2.1</option></Select></Field>
              {stylistPlan && <div className="nop-tool-results"><div className="nop-section-title"><span>真实造型打样 · 4 方案</span>{agentOutputId && <a href={materialDownloadUrl(agentOutputId)} download>下载设计规格</a>}</div><div className="nop-stylist-grid">{stylistPlan.options.map((option) => { const version = resultVersions.find((item) => item.outputs.plan === agentOutputId); const materialId = version?.outputs[option.port] ?? ""; const currentChoice = Boolean(materialId && resolvedSubject?.material_ids.includes(materialId)); return <article key={option.port} className="nop-stylist-card"><img src={materialId ? materialDownloadUrl(materialId) : ""} alt={option.name} /><strong>{option.name}</strong><small>{option.type === "costume" ? "服装人台" : "无面发模"} · {option.port}</small><p>{option.tags}</p><Inline className="nop-writer-proposal-actions"><a href={materialDownloadUrl(materialId)} download>下载图片</a><Button size="sm" disabled={!materialId || !paramsDraft.subject_id || stylistBusy || currentChoice} onClick={() => void applyStylistChoice(option.port, materialId)}>{currentChoice ? `主体当前 v${resolvedSubject?.version}` : stylistApplied?.port === option.port ? `已写入主体 v${stylistApplied.version}` : "选用到主体"}</Button></Inline></article>; })}</div></div>}
            </>}
            {node.params.type_id === "agent.writer" && <>
              <Field className="nop-field-group" label="目标时长（5–300 秒）"><Input className="ds-input" type="number" min="5" max="300" step="1" value={String(paramsDraft.duration_seconds ?? 30)} onChange={(event) => handleParamChange("duration_seconds", Number(event.target.value))} onBlur={(event) => handleParamBlur("duration_seconds", Number(event.target.value))} /></Field>
              <Field className="nop-field-group" label="主体角色"><Select value={String(paramsDraft.subject_id ?? "")} onValueChange={(selectedValue) => { handleParamChange("subject_id", selectedValue); handleParamBlur("subject_id", selectedValue); }}><option value="">不指定主体</option>{subjectsList.map((subject) => <option key={subject.subject_id} value={subject.subject_id}>{subject.name} · {subject.kind}</option>)}</Select></Field>
              <Field className="nop-field-group" label="执行参考素材（最多 5 项）"><Inline className="nop-writer-proposal-actions"><Button size="sm" onClick={() => { setReferenceSearch(""); setWriterAssetPickerOpen(true); }}>添加素材</Button>{writerReferenceIds.map((id) => <Button size="sm" key={id} title="点击移除执行参考" onClick={() => setWriterReferences(writerReferenceIds.filter((entry) => entry !== id))}>{referenceMaterials.find((item) => item.material_id === id)?.label ?? id.slice(0, 16)} <UiIcon name="x" size={12} /></Button>)}</Inline></Field>
              <Field className="nop-field-group" label="分段修改要求"><Textarea className="ds-textarea" rows={2} value={String(paramsDraft.revision_instruction ?? "")} onChange={(event) => handleParamChange("revision_instruction", event.target.value)} onBlur={(event) => handleParamBlur("revision_instruction", event.target.value)} placeholder="留空生成第一版；填写后基于上一版局部修改" /></Field>
              {agentOutputId && <div className="nop-tool-results"><div className="nop-section-title"><span>实际剧本产物</span><a href={materialDownloadUrl(agentOutputId)} download>下载 Markdown</a></div><pre className="nop-pre">{agentOutputText.slice(0, 3000)}</pre><Inline className="nop-writer-proposal-actions"><Button size="sm" disabled={writerProposalBusy} onClick={() => void openWriterProposal("text")}>提案到文本</Button><Button size="sm" disabled={writerProposalBusy} onClick={() => void openWriterProposal("storyboard")}>提案到分镜</Button><Button size="sm" disabled={writerProposalBusy} onClick={() => void openWriterProposal("timeline")}>提案到时间线</Button></Inline></div>}
            </>}
            {node.params.type_id === "agent.judge" && <>
              <div className="nop-fallback-text">候选图片、视频或音频须连接左侧 candidate 执行端口。</div>
              <Field className="nop-field-group" label="审查方式"><Select value={String(paramsDraft.review_mode ?? "legacy")} onValueChange={(selectedValue) => { handleParamChange("review_mode", selectedValue); handleParamBlur("review_mode", selectedValue); }}><option value="legacy">图片 / 抽帧检查</option><option value="native_av">完整音画（可选审阅）</option></Select></Field>
              {paramsDraft.review_mode === "native_av" && <div className="nop-fallback-text">审查含原音轨的完整 MP4，并对照人物参考。仅在需要时执行模型审阅；未执行不表示通过，观察不足保留为“无法判断”。</div>}
              {paramsDraft.review_mode === "native_av" && <Field className="nop-field-group" label="评分标准"><Select value={String(paramsDraft.review_rubric ?? "")} onValueChange={(selectedValue) => { const value=selectedValue||undefined; handleParamChange("review_rubric",value); handleParamBlur("review_rubric",value); }}><option value="">旧版自由评分</option><option value="portrait-v1">人物视频 · 六维加权评分</option></Select><small>逐项给出时间、依据和改进建议；总分由程序计算。历史评分与分歧按原报告保留。</small></Field>}
              <Field className="nop-field-group" label="质检标准"><Textarea className="ds-textarea" rows={3} value={String(paramsDraft.criteria_text ?? "")} onChange={(event) => handleParamChange("criteria_text", event.target.value)} onBlur={(event) => handleParamBlur("criteria_text", event.target.value)} placeholder="检查规格、画面或音频质量、主体一致性" /></Field>
              <Field className="nop-field-group" label="对照主体"><Select value={String(paramsDraft.subject_id ?? "")} onValueChange={(selectedValue) => { handleParamChange("subject_id", selectedValue); handleParamBlur("subject_id", selectedValue); }}><option value="">不指定主体</option>{subjectsList.map((subject) => <option key={subject.subject_id} value={subject.subject_id}>{subject.name} · {subject.kind}</option>)}</Select></Field>
              {agentOutputId && <div className="nop-tool-results"><div className="nop-section-title"><span>真实质检报告</span><a href={materialDownloadUrl(agentOutputId)} download>下载 JSON</a></div>{judgeReport ? <div className="nop-judge-report"><div className="nop-judge-score"><strong>{judgeReport.score}</strong><span>{judgeReport.verdict === "pass" ? "通过" : judgeReport.verdict === "fail" ? "不通过" : "需复核"}</span></div><p>{judgeReport.summary}</p><small>{judgeReport.mime_type} · {judgeReport.measured?.width ? `${judgeReport.measured.width}×${judgeReport.measured.height}` : "音频"} · {judgeReport.measured?.duration_seconds ? `${judgeReport.measured.duration_seconds}s` : "静态图片"}</small>{judgeReport.subject_id && <small>主体一致性：{judgeReport.subject_consistency_status === "unassessable" ? "参考证据不足，无法评分" : judgeReport.subject_consistency_score == null ? "以实际报告为准；缺观察不能推定通过" : `${judgeReport.subject_consistency_score} 分`}</small>}{<PortraitReviewDetails report={judgeReport} />}{(judgeReport.findings ?? []).map((finding, index) => <article key={index}><header><b>{finding.category}</b><em>{finding.severity}</em></header><span>位置：{finding.location}</span><p>依据：{finding.evidence}</p><p>建议：{finding.recommendation}</p></article>)}</div> : <div className="nop-fallback-text">报告格式暂不可预览，请下载 JSON 检查。</div>}</div>}
            </>}
            {node.params.type_id === "agent.browser" && <>
              <div className="nop-fallback-text">关键词搜索 Wikimedia Commons 图片/视频；公共媒体直链接受 Commons 文件或 Pexels 图片。先运行获取候选，选定后再次运行导入资产；直链运行时直接入库。</div>
              <Field className="nop-field-group" label="搜索词或公共媒体 URL"><Input className="ds-input" value={String(paramsDraft.search_query ?? "")} onChange={(event) => handleParamChange("search_query", event.target.value)} onBlur={(event) => handleParamBlur("search_query", event.target.value)} placeholder="例如 ceramic teapot 或图片直链" /></Field>
              {paramsDraft.selected_candidate_url && <Field className="nop-field-group" label="已选择的候选"><Inline className="nop-writer-proposal-actions"><span title={String(paramsDraft.selected_candidate_url)}>{String(paramsDraft.selected_candidate_url).slice(0, 56)}…</span><Button size="sm" onClick={() => { handleParamChange("selected_candidate_url", ""); onEditParam(node.id, "selected_candidate_url", ""); }}>清除选择</Button></Inline></Field>}
              {browserManifest && <div className="nop-tool-results"><div className="nop-section-title"><span>真实来源候选 · {browserManifest.candidates.length}</span><a href={materialDownloadUrl(agentOutputId)} download>下载清单</a></div><div className="nop-stylist-grid">{browserManifest.candidates.map((candidate) => <article className="nop-stylist-card" key={candidate.id}><img src={candidate.preview_url} alt={candidate.title} loading="lazy" /><strong>{candidate.title}</strong><small>{candidate.mime_type || "媒体"} · {candidate.size_bytes ? `${(candidate.size_bytes / 1024 / 1024).toFixed(1)} MiB` : "待下载"}</small><Inline className="nop-writer-proposal-actions"><a href={candidate.source_page} target="_blank" rel="noopener noreferrer">查看来源</a><Button size="sm" disabled={String(paramsDraft.selected_candidate_url || browserManifest.selected_candidate_url || "") === candidate.media_url} onClick={() => { handleParamChange("selected_candidate_url", candidate.media_url); onEditParam(node.id, "selected_candidate_url", candidate.media_url); }}>{String(paramsDraft.selected_candidate_url || browserManifest.selected_candidate_url || "") === candidate.media_url ? (browserManifest.request.startsWith("https://") ? "已导入" : "已选 · 运行导入") : "选用"}</Button></Inline></article>)}</div>{browserManifest.selected_candidate_url && (() => { const version = resultVersions.find((entry) => entry.outputs.candidates === agentOutputId); const mediaId = version?.outputs.media_image ?? version?.outputs.media_video; return mediaId ? <Inline className="nop-writer-proposal-actions"><a href={materialDownloadUrl(mediaId)} download>下载已入库媒体</a><small>素材 {mediaId}</small></Inline> : null; })()}</div>}
            </>}
          </>
        );
      }

      case "stage_gate": {
        return (
          <>
            <div className="nop-section-title"><span>质检门禁</span></div>
            <div className="nop-fallback-text">连接 Judge 的 verdict 报告和同一候选媒体；只有放行端口会传给下游。</div>
            <Field className="nop-field-group" label="判定模式"><Select value={String(paramsDraft.policy ?? "require_human")} onValueChange={(selectedValue) => { handleParamChange("policy", selectedValue); onEditParam(node.id, "policy", selectedValue); }}><option value="require_human">人工确认</option><option value="auto">评分自动放行</option></Select></Field>
            <Field className="nop-field-group" label="最低通过分数（0–100）"><Input className="ds-input" type="number" min={0} max={100} step={1} value={Number(paramsDraft.min_score ?? 80)} onChange={(event) => handleParamChange("min_score", Number(event.target.value))} onBlur={(event) => handleParamBlur("min_score", Number(event.target.value))} /></Field>
            <Checkbox className="nop-field-group" label="最终交付，必须人工确认" checked={paramsDraft.final_delivery === true} onCheckedChange={(checked) => { handleParamChange("final_delivery", checked); onEditParam(node.id, "final_delivery", checked); }} />
            {gateRecord && <div className="nop-tool-results"><div className="nop-section-title"><span>当前门禁记录</span>{gateRecordId && <a href={materialDownloadUrl(gateRecordId)} download>下载 JSON</a>}</div><div className="nop-judge-report"><div className="nop-judge-score"><strong>{gateRecord.judge_score}</strong><span>{gateRecord.decision === "approved" ? "已放行" : gateRecord.decision === "rejected" ? "已退回" : gateRecord.decision === "awaiting_human" ? "待人工确认" : "已拦截"}</span></div><p>{gateRecord.reason}</p><small>Judge {gateRecord.judge_verdict} · 阈值 {gateRecord.threshold_score} 分</small>{gateRecord.review_reason && <small>{gateRecord.exception ? "人工例外放行" : "人工审核依据"} · {gateRecord.review_reason}</small>}</div><Field className="nop-field-group" label="人工审核依据"><Textarea className="ds-textarea" rows={2} value={gateReviewReason} onChange={(event) => setGateReviewReason(event.target.value)} placeholder="说明通过、退回或例外放行的依据" /></Field><Inline className="nop-writer-proposal-actions"><Button size="sm" disabled={gateBusy || !gateReviewReason.trim()} onClick={() => void resolveGate("approve")}>{gateBusy ? "处理中…" : "确认放行"}</Button><Button size="sm" disabled={gateBusy || !gateReviewReason.trim()} onClick={() => void resolveGate("reject")}>退回</Button></Inline></div>}
          </>
        );
      }

      case "assembly": {
        if (node.params.type_id === "creative.timeline") return <TimelineEditor key={node.id} projectId={projectId} nodeId={node.id} params={node.params} onEditParam={onEditParam} onRunNode={() => onRunNode?.(node)} />;
        return (
          <>
            <div className="nop-section-title">
              <span>后期装配与合成参数</span>
            </div>

            <div className="nop-compact-grid">
              <div className="nop-compact-row">
                <span className="nop-compact-label">装配模式</span>
                <Select
                  className="nop-compact-input"
                  value={String(paramsDraft.mode ?? "audio_mux")}
                  onValueChange={(selectedValue) => {
                    handleParamChange("mode", selectedValue);
                    onEditParam(node.id, "mode", selectedValue);
                  }}
                >
                  <option value="audio_mux">音视频混流 (audio_mux)</option>
                  <option value="concat">多片段拼接 (concat)</option>
                  <option value="delogo">智能去水印 (delogo)</option>
                  <option value="custom">自定义合成 (custom)</option>
                </Select>
              </div>
            </div>

            <Field className="nop-field-group" label="输出规格与备注 (description)">

              <Input
                type="text"
                className="ds-input"
                value={String(paramsDraft.description ?? "")}
                onChange={(e) => handleParamChange("description", e.target.value)}
                onBlur={(e) => handleParamBlur("description", e.target.value)}
                placeholder="例如：9:16 竖屏高清，1080x1920，24fps"
              />
            </Field>
          </>
        );
      }

      case "delivery": {
        const choices = [{ id: "douyin", label: "抖音" }, { id: "kuaishou", label: "快手" }, { id: "xiaohongshu", label: "小红书" }];
        const selected = Array.isArray(paramsDraft.platforms) ? paramsDraft.platforms.map(String) : paramsDraft.channel ? [String(paramsDraft.channel)] : [];
        const specs = platformSpecsRef.current;
        const updateSpec = (platform: string, key: string, value: unknown, persist = false) => {
          const current = platformSpecsRef.current;
          const next = { ...current, [platform]: { ...(current[platform] ?? {}), [key]: value } };
          platformSpecsRef.current = next;
          handleParamChange("platform_specs", next);
          if (persist) {
            platformSavePendingRef.current += 1;
            platformSaveQueueRef.current = platformSaveQueueRef.current.catch(() => undefined).then(() => onEditParam(node.id, "platform_specs", next)).finally(() => { platformSavePendingRef.current -= 1; });
          }
        };
        return (
          <>
            <div className="nop-section-title">
              <span>多平台上传与发布</span>
            </div>
            <div className="nop-fallback-text">连接通过质检的图片或视频。平台未授权时会保留失败回执，不会显示上传成功。</div>
            <Button size="sm" className="nop-distribution-preflight-button" disabled={distributionPreflightBusy} onClick={() => { setDistributionPreflightBusy(true); void api.preflightDistributionNode(projectId, node.id).then(setDistributionPreflight).catch((error) => { setDistributionPreflight(null); onToast?.(formatApiError(error)); }).finally(() => setDistributionPreflightBusy(false)); }}>{distributionPreflightBusy ? "检查中…" : "预检媒体与平台"}</Button>
            <Button size="sm" className="nop-distribution-preflight-button" disabled={publishReviewBusy || !selected.length} onClick={() => { if (String(paramsDraft.mode ?? "draft") === "publish") void preparePublishReview(); else void platformSaveQueueRef.current.then(() => executeRun()).catch((error) => onToast?.(formatApiError(error))); }}>{publishReviewBusy ? "检查中…" : String(paramsDraft.mode ?? "draft") === "publish" ? "检查并确认发布" : paramsDraft.publish_transport === "browser_automation" ? "保存平台草稿" : "上传媒体（不公开）"}</Button>
            {distributionPreflight && <div className="nop-distribution-check" role="status">
              <div className="nop-distribution-check-head"><strong>{distributionPreflight.ok ? "预检通过" : "预检未通过"}</strong><span>{distributionPreflight.media.mime_type} · {distributionPreflight.media.width}×{distributionPreflight.media.height} · {distributionPreflight.media.duration_seconds.toFixed(2)} 秒</span></div>
              {distributionPreflight.checks.map((entry) => <div className="nop-distribution-check-row" key={entry.platform}><b>{choices.find((choice) => choice.id === entry.platform)?.label ?? entry.platform}</b><span>{entry.issues.length ? entry.issues.join("；") : "条件满足"}</span></div>)}
            </div>}
            {distributionRun && <div className="nop-distribution-check" aria-label="最近一次分发回执">
              <div className="nop-distribution-check-head"><strong>最近一次分发：{distributionRun.status === "succeeded" ? "完成" : distributionRun.status === "partially_failed" ? "部分失败" : "失败"}</strong><span>{distributionRun.distribution_run_id}</span></div>
              {distributionRun.receipts.map((receipt) => <div className="nop-distribution-receipt" key={receipt.platform}>
                <b>{choices.find((choice) => choice.id === receipt.platform)?.label ?? receipt.platform}</b>
                <span>{receipt.status === "failed" ? receipt.error || "上传失败" : receipt.status === "uploaded" ? "已上传，未公开" : receipt.status === "draft" ? "平台草稿已创建" : "已发布"}</span>
                {receipt.status === "failed" && <Button size="sm" onClick={() => { const retry = { runId: distributionRun.distribution_run_id, platform: receipt.platform }; if (String(paramsDraft.mode ?? "draft") === "publish") void preparePublishReview(retry); else void executeRun(false, retry); }}>只重试此平台</Button>}
              </div>)}
            </div>}
            <Field className="nop-field-group" label="目标平台">

              <div className="nop-distribution-targets">
                {choices.map((choice) => <Checkbox key={choice.id} aria-label={`选择${choice.label}`} checked={selected.includes(choice.id)} onCheckedChange={(event) => { const next = event ? [...new Set([...selected, choice.id])] : selected.filter((value) => value !== choice.id); handleParamChange("platforms", next); onEditParam(node.id, "platforms", next); }} label={<>{choice.label} <small title={distributionHealth[choice.id]?.error ?? ""}>{distributionHealth[choice.id] ? distributionHealth[choice.id].ok ? "已授权" : "未接通" : "检测中"}</small></>} />)}
              </div>
            </Field>
            <Field className="nop-field-group" label="执行方式">

              <Select aria-label="分发执行方式" value={String(paramsDraft.mode ?? "draft") === "publish" ? "publish" : "draft"} onValueChange={(selectedValue) => { handleParamChange("mode", selectedValue); onEditParam(node.id, "mode", selectedValue); }}><option value="draft">{paramsDraft.publish_transport === "browser_automation" ? "保存平台草稿（不公开）" : "仅上传素材（不公开）"}</option><option value="publish">正式发布</option></Select>
              {String(paramsDraft.mode ?? "draft") !== "publish" && <div className="nop-fallback-text">官方 API 仅上传媒体；浏览器接入保存草稿。媒体 ID 不等于平台草稿或已发布作品，以真实回执为准。</div>}
            </Field>
            <Field className="nop-field-group" label="平台接入方式">

              <Select aria-label="平台接入方式" value={String(paramsDraft.publish_transport ?? "official_api")} onValueChange={(selectedValue) => { handleParamChange("publish_transport", selectedValue); onEditParam(node.id, "publish_transport", selectedValue); }}><option value="official_api">官方 API（抖音、快手）</option><option value="browser_automation">浏览器已登录账号（三平台）</option></Select>
              {selected.includes("xiaohongshu") && String(paramsDraft.publish_transport ?? "official_api") === "official_api" && <div className="nop-fallback-text">小红书笔记请选择浏览器接入；当前未接入其官方发布 API。</div>}
            </Field>
            {String(paramsDraft.mode ?? "draft") === "publish" && <div className="nop-fallback-text">每次正式发布都会弹出确认窗；取消后不会请求平台。</div>}
            {choices.filter((choice) => selected.includes(choice.id)).map((choice) => {
              const spec = specs[choice.id] ?? {};
              return <div className="nop-field-group nop-distribution-platform" key={choice.id}>
                <strong>{choice.label}内容</strong>
                <label className="nop-field-label" htmlFor={`${node.id}-${choice.id}-title`}>标题</label>
                <Input id={`${node.id}-${choice.id}-title`} className="ds-input" value={String(spec.title ?? "")} onChange={(event) => updateSpec(choice.id, "title", event.target.value)} onBlur={(event) => updateSpec(choice.id, "title", event.target.value, true)} placeholder={`${choice.label}标题`} />
                <label className="nop-field-label" htmlFor={`${node.id}-${choice.id}-description`}>文案</label>
                <Textarea id={`${node.id}-${choice.id}-description`} className="ds-textarea" value={String(spec.description ?? "")} onChange={(event) => updateSpec(choice.id, "description", event.target.value)} onBlur={(event) => updateSpec(choice.id, "description", event.target.value, true)} placeholder={`${choice.label}文案`} />
                <label className="nop-field-label" htmlFor={`${node.id}-${choice.id}-tags`}>话题（空格或逗号分隔）</label>
                <Input id={`${node.id}-${choice.id}-tags`} className="ds-input" value={Array.isArray(spec.tags) ? spec.tags.join(" ") : String(spec.tags ?? "")} onChange={(event) => updateSpec(choice.id, "tags", event.target.value)} onBlur={(event) => updateSpec(choice.id, "tags", event.target.value.split(/[\s,，]+/).filter(Boolean), true)} placeholder="#AI创作 #短片" />
                <label className="nop-field-label" htmlFor={`${node.id}-${choice.id}-cover`}>封面素材 ID</label>
                <Input id={`${node.id}-${choice.id}-cover`} className="ds-input" value={String(spec.cover_image_id ?? "")} onChange={(event) => updateSpec(choice.id, "cover_image_id", event.target.value)} onBlur={(event) => updateSpec(choice.id, "cover_image_id", event.target.value, true)} placeholder="matv2_…" />
                <Button size="sm" className="nop-distribution-preflight-button" onClick={() => { setCoverPickerSearch(""); setCoverPickerPlatform(choice.id); }}>从资产库选封面</Button>
              </div>;
            })}
            {coverPickerPlatform && <Dialog open title="选择平台封面" description={`${choices.find((choice) => choice.id === coverPickerPlatform)?.label}封面`} closeOnOverlay onClose={() => setCoverPickerPlatform(null)} footer={<>
              <span className="nop-reference-count">{coverPickerPlatform === "kuaishou" ? "快手视频封面仅显示 JPEG 图片" : "选择真实图片素材作为封面"}</span>
              <Button onClick={() => setCoverPickerPlatform(null)}>取消</Button>
            </>}>
              <Input className="ds-input nop-reference-search" type="search" aria-label="搜索封面素材" placeholder="搜索图片素材" value={coverPickerSearch} onChange={(event) => setCoverPickerSearch(event.target.value)} />
              <div className="nop-reference-list">{coverPickerLoading ? <div className="nop-reference-empty">正在加载图片素材…</div> : (() => { const matches = coverPickerMaterials.filter((item) => (coverPickerPlatform !== "kuaishou" || item.raw?.mime_type === "image/jpeg") && (!coverPickerSearch.trim() || `${item.label} ${item.material_id}`.toLocaleLowerCase().includes(coverPickerSearch.trim().toLocaleLowerCase()))); return matches.length ? matches.slice(0, 40).map((item) => <Card as="button" variant="row" className="nop-reference-item" key={item.material_id} onClick={() => { updateSpec(coverPickerPlatform, "cover_image_id", item.material_id, true); setCoverPickerPlatform(null); }}><span className="nop-reference-item-icon"><img src={getMaterialThumbUrl(item.material_id)} alt="" /></span><span className="nop-reference-item-name">{item.label}<small>{item.material_id}</small></span><span className="nop-reference-item-kind">{item.raw?.mime_type ?? "image"}</span></Card>) : <div className="nop-reference-empty">没有符合格式的图片素材</div>; })()}</div>
            </Dialog>}
          </>
        );
      }

      case "comfy":
      default: {
        const paramKeys = Object.keys(node.params || {});
        return (
          <div className="nop-fallback-box">
            <div className="nop-fallback-text">
              当前为 ComfyUI 底层算子节点。支持在此查看只读参数摘要，或通过双击下钻进入内部画布微调底层连线与控件。
            </div>

            {paramKeys.length > 0 && (
              <table className="nop-readonly-params-table">
                <tbody>
                  {paramKeys.slice(0, 6).map((k) => (
                    <tr key={k}>
                      <td className="nop-readonly-key">{k}</td>
                      <td className="nop-readonly-val">{String(node.params[k])}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <Inline className="nop-actions-row">
              <Button size="sm" icon="maximize" onClick={() => onOpenInterior(node.id)}>
                进入内部画布
              </Button>
            </Inline>
          </div>
        );
      }
    }
  };

  const renderLeftContent = () => {
    return renderLeftContentBody();
  };

  const runTitle = promptRunning && localForegroundRun ? "再次运行，优先执行当前请求" : promptRunning ? "生成中…" : "用这段提示词生成";
  /** Generation controls of the node, plus (in a generation mode) the prompt box and the run button. The page writes the prompt into the node and runs it. */
  const renderPromptComposer = () => <>
    <div className="nop-agent-composer">
      {isVisualMaterial && <div className="nop-composer-toolbar">
        <Inline className="nop-composer-top-actions" justify="end">
          <IconButton variant="quiet" size="sm" icon={composerExpanded ? "minimize" : "maximize"} onClick={() => setComposerExpanded((value) => !value)} aria-label={composerExpanded ? "收起生成面板" : "展开生成面板"} title={composerExpanded ? "收起" : "展开"} />
        </Inline>
      </div>}
      {isGeneratedMaterial && <div className="nop-textarea-wrap"><Textarea
        ref={promptTextareaRef}
        className="nop-agent-textarea"
        aria-label="提示词"
        value={promptText}
        onChange={(event) => setPromptText(event.target.value)}
        onKeyDown={handlePromptKeyDown}
        placeholder=""
      />{!promptText && <div className="nop-textarea-placeholder"><span>输入提示词，点右下角按钮直接用它生成</span></div>}</div>}
    </div>
    <div className="nop-agent-bottom">
      <Inline className="nop-agent-bottom-left">{renderQuickControls()}</Inline>
      {isGeneratedMaterial && <IconButton
        variant="primary"
        icon="send"
        title={runTitle}
        aria-label={runTitle}
        disabled={retiredMusic || !promptText.trim() || (promptRunning && !localForegroundRun)}
        onClick={handleRunWithPrompt}
      />}
    </div>
  </>;

  if (isTextNode) return <div ref={panelRef} className="nop-text-selection-toolbar nowheel nodrag" role="toolbar" aria-label="文本节点操作" style={anchor?.nodeId === node.id ? { left: anchor.left, top: anchor.top } : { visibility: "hidden" }}>
    <div className="nop-text-color-control">
      <Button size="sm" variant="quiet" aria-label="文本背景色" aria-expanded={textColorsOpen} onClick={() => setTextColorsOpen((open) => !open)}><span className="nop-text-color-swatch" style={node.params.background_color ? { background: String(node.params.background_color) } : undefined} />背景色<UiIcon name="chevronDown" size={13} /></Button>
      {textColorsOpen && <div className="nop-text-colors" role="menu" aria-label="选择文本背景色">{TEXT_BACKGROUND_COLORS.map(({ color, label }) => <button key={label} type="button" role="menuitem" aria-label={label} title={label} className={color ? undefined : "is-clear"} style={color ? { background: color } : undefined} onClick={() => { void onEditParam(node.id, "background_color", color); setTextColorsOpen(false); }}>{color ? "" : <UiIcon name="x" size={12} />}</button>)}</div>}
    </div>
    <span className="nop-text-toolbar-divider" />
    <IconButton variant="quiet" size="sm" icon="maximize" aria-label="全屏编辑文本" title="全屏编辑" onClick={() => window.dispatchEvent(new CustomEvent("acp:text-edit-fullscreen", { detail: { nodeId: node.id } }))} />
    <IconButton variant="quiet" size="sm" icon="download" aria-label="下载文本" title="下载 TXT" onClick={() => { const blob = new Blob([String(node.params.text ?? "")], { type: "text/plain;charset=utf-8" }); const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = `${node.title}.txt`; link.click(); URL.revokeObjectURL(url); }} />
  </div>;
  if (node.kind === "subject") return <div ref={panelRef} className="subject-node-panel nowheel nodrag is-unified" onWheel={(event) => event.stopPropagation()} style={anchor?.nodeId === node.id ? { left: anchor.left, top: anchor.top } : { visibility: "hidden" }} role="region" aria-label="主体节点详情">
    <header>
      {isEditingTitle ? <Input ref={titleInputRef} aria-label="编辑主体节点名称" className="subject-panel-title-input" value={titleDraft} onChange={(event) => setTitleDraft(event.target.value)} onBlur={handleCommitTitle} onKeyDown={handleTitleKeyDown} /> : <Button variant="quiet" className="subject-panel-title" onClick={() => setIsEditingTitle(true)} title="点击重命名">{node.title}</Button>}
      <IconButton icon="x" variant="quiet" aria-label="关闭主体详情" onClick={onClose} />
    </header>
    <div className="subject-node-body">{renderLeftContent()}</div>
    {previewImg && <ImagePreview items={previewImg.items} index={previewImg.index} onClose={() => setPreviewImg(null)} />}
  </div>;
  return (
    <div
      ref={panelRef}
      className={`nop-panel nowheel nodrag is-anchored is-unified${isMediaNode ? " is-media" : ""}${materialType === "material.video" && paramsDraft.preferred_backend === "runninghub" ? " is-cloud-video" : ""}${composerExpanded ? " is-expanded" : ""}`}
      onWheel={(event) => event.stopPropagation()}
      style={composerExpanded ? { left: "50%", top: "5vh", transform: "translateX(-50%)" } : anchor?.nodeId === node.id ? { left: anchor.left, top: anchor.top } : { visibility: "hidden" }}
      role="region"
      aria-label="节点操作台"
    >
      {!isMediaNode && <Inline className="nop-header" justify="between">
        <Inline className="nop-header-left">
          <div className="nop-title-wrap">
            {isEditingTitle ? (
              <Input ref={titleInputRef} type="text" className="ds-input nop-title-input" value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)} onBlur={handleCommitTitle}
                onKeyDown={handleTitleKeyDown} placeholder="节点名称..." />
            ) : (
              <Button variant="quiet" size="sm" className="nop-title" onClick={() => setIsEditingTitle(true)} title="点击重命名">
                {node.title}<span className="nop-title-icon-hint"><IconEdit /></span>
              </Button>
            )}
          </div>
          <StatusChip tone="neutral" className="nop-kind-badge">{getKindIcon(node.kind)}{kindLabel}</StatusChip>
        </Inline>
        <IconButton variant="quiet" size="sm" icon="x" onClick={onClose} title="关闭节点面板" aria-label="关闭节点面板" />
      </Inline>}
      <div className="nop-body is-unified">
        {!isMediaNode && <div className="nop-section-content">{renderLeftContent()}</div>}

        {/* 右区：生成设置与“用我的提示词运行” */}
        {(isVisualMaterial || node.kind === "workflow") && <div className="nop-section-agent">
          <div className="nop-agent-header">
            <span className="nop-agent-caption"><IconSparkles />{isVisualMaterial ? "用我的提示词运行" : "执行设置"}</span>
            <span className="nop-agent-target" title={node.title}>{node.title}</span>
          </div>

          {renderPromptComposer()}
        </div>}
      </div>
      <Dialog open={writerAssetPickerOpen} title="选择编剧执行参考" closeOnOverlay onClose={() => setWriterAssetPickerOpen(false)} footer={<>
        <span className="nop-reference-count">已绑定 {writerReferenceIds.length}/5 项</span>
        <Button onClick={() => writerReferenceUploadRef.current?.click()}>上传本地文件</Button>
        <Button aria-label="关闭执行参考" onClick={() => setWriterAssetPickerOpen(false)}>关闭</Button>
        <input ref={writerReferenceUploadRef} type="file" multiple accept="image/*,video/*,audio/*,.txt,.md" hidden onChange={(event) => void uploadWriterReferences(event.target.files)} />
      </>}>
        <Input className="ds-input nop-reference-search" type="search" value={referenceSearch} onChange={(event) => setReferenceSearch(event.target.value)} placeholder="搜索图片、视频、音频或文本" aria-label="搜索执行参考" />
        <div className="nop-reference-list">{referenceBusy ? <div className="nop-reference-empty">正在加载…</div> : referenceMaterials.filter((item) => !referenceSearch.trim() || `${item.label} ${item.kind}`.toLocaleLowerCase().includes(referenceSearch.trim().toLocaleLowerCase())).slice(0, 30).map((item) => <Card as="button" variant="row" key={item.material_id} className="nop-reference-item" selected={writerReferenceIds.includes(item.material_id)} disabled={writerReferenceIds.length >= 5 && !writerReferenceIds.includes(item.material_id)} onClick={() => { if (!writerReferenceIds.includes(item.material_id)) setWriterReferences([...writerReferenceIds, item.material_id]); setWriterAssetPickerOpen(false); }}><span className="nop-reference-item-icon"><ReferenceThumb material={item} /></span><span className="nop-reference-item-name">{item.label}<small>{item.raw?.project_id === projectId ? "当前项目" : "其他项目"} · {item.material_id.slice(-8)}</small></span><span className="nop-reference-item-kind">{writerReferenceIds.includes(item.material_id) ? "已绑定" : item.kind}</span></Card>)}</div>
      </Dialog>
      <Dialog open={Boolean(writerProposal)} closeOnOverlay title="编剧变更提案" onClose={() => setWriterProposal(null)} footer={<>
        <Button onClick={() => setWriterProposal(null)}>取消</Button>
        <Button variant="primary" busy={writerProposalBusy} onClick={() => void applyWriterProposal()}>{writerProposalBusy ? "应用中…" : "确认应用到画布"}</Button>
      </>}>
        {writerProposal && <>
          <p>{writerProposal.summary}</p>
          <dl className="nop-proposal-facts"><dt>目标节点</dt><dd>{writerProposal.proposed_node.title}</dd><dt>来源剧本</dt><dd>{writerProposal.script_material_id}</dd><dt>画布变更</dt><dd>新增 1 个节点；当前节点和已有素材不修改。</dd></dl>
          {writerProposal.target === "timeline" && <p>时间线草案只包含分镜文字与时长，添加真实视频素材后才能渲染。</p>}
        </>}
      </Dialog>
      {publishConfirmOpen && publishReview && <Dialog open size="wide" title="确认正式发布" description="以下内容将提交至所选平台并尝试公开发布。请核对真实媒体、各平台文案、封面及授权账号。" onClose={() => { setPublishConfirmOpen(false); setPublishReview(null); setPendingDistributionRetry(null); }} footer={<>
        <Button onClick={() => { setPublishConfirmOpen(false); setPublishReview(null); setPendingDistributionRetry(null); }}>取消</Button>
        <Button variant="primary" disabled={!publishReview.platforms.length || publishReview.platforms.some((platform) => { const check = publishReview.preflight.checks.find((entry) => entry.platform === platform); return !check || check.issues.length > 0; })} onClick={() => { const retry = pendingDistributionRetry; setPublishConfirmOpen(false); setPublishReview(null); setPendingDistributionRetry(null); void executeRun(true, retry ?? undefined); }}>确认正式发布</Button>
      </>}>
        <div className="nop-publish-review">
          <div className="nop-publish-media">
            {publishReview.preflight.media.mime_type.startsWith("video/") ? <VideoPlayer src={materialDownloadUrl(publishReview.preflight.media.material_id)}  playsInline preload="metadata" aria-label="待发布视频预览" /> : <img src={materialDownloadUrl(publishReview.preflight.media.material_id)} alt="待发布图片预览" />}
            <div><strong>待发布媒体</strong><span>{publishReview.preflight.media.mime_type} · {publishReview.preflight.media.width}×{publishReview.preflight.media.height} · {publishReview.preflight.media.duration_seconds.toFixed(2)} 秒</span><small>{publishReview.preflight.media.material_id}</small></div>
          </div>
          <div className="nop-publish-platforms">{publishReview.platforms.map((platform) => {
            const spec = publishReview.specs[platform] ?? {};
            const check = publishReview.preflight.checks.find((entry) => entry.platform === platform);
            const label = ({ douyin: "抖音", kuaishou: "快手", xiaohongshu: "小红书" } as Record<string, string>)[platform] ?? platform;
            const tags = Array.isArray(spec.tags) ? spec.tags.map(String).join(" ") : String(spec.tags ?? "");
            const coverId = String(spec.cover_image_id ?? "");
            return <section className="nop-publish-platform" key={platform} aria-label={`${label}发布内容`}>
              <div className="nop-publish-platform-head"><strong>{label}</strong><span>{check?.account_ready ? `已授权 · ${distributionHealth[platform]?.accountName || "创作者账号"}` : "未授权"}</span></div>
              <div className="nop-publish-content"><div><b>标题</b><span>{String(spec.title || paramsDraft.title || node.title)}</span><b>文案</b><span>{String(spec.description || paramsDraft.description || "未填写")}</span><b>话题</b><span>{tags || "未填写"}</span></div><div className="nop-publish-cover">{coverId ? <img src={getMaterialThumbUrl(coverId)} alt={`${label}封面`} /> : <span>未设置封面</span>}<small>{coverId || ""}</small></div></div>
              {check?.issues.length ? <p className="nop-publish-issues">{check.issues.join("；")}</p> : <p className="nop-publish-ready">媒体格式与账号预检通过</p>}
            </section>;
          })}</div>
        </div>
      </Dialog>}
      <Dialog open={Boolean(directorProposal)} closeOnOverlay title="导演变更提案" onClose={() => setDirectorProposal(null)} footer={<>
        <Button onClick={() => setDirectorProposal(null)}>取消</Button>
        <Button variant="primary" busy={directorProposalBusy} onClick={() => void applyDirectorProposal()}>{directorProposalBusy ? "应用中…" : "确认应用到画布"}</Button>
      </>}>
        {directorProposal && <>
          <p>{directorProposal.summary}</p>
          <dl className="nop-proposal-facts"><dt>影响</dt><dd>新增 {directorProposal.proposed_nodes.length} 个节点：剧本文本、真实文生图首帧、可编辑时间线草案；已有节点不修改。</dd><dt>任务</dt><dd>{directorProposal.task_count} 项；编剧已真实执行，其余按依赖执行。</dd><dt>预计 GPU</dt><dd>{directorProposal.estimated_gpu_minutes} 分钟，仅为估算。</dd><dt>真实剧本</dt><dd>{directorProposal.script_material_id}</dd></dl>
          <p>时间线草案须添加真实视频后才能渲染；首帧节点需在应用后单独运行。</p>
        </>}
      </Dialog>
      {/* Fullscreen Image Preview */}
      {previewImg && (
        <ImagePreview
          items={previewImg.items}
          index={previewImg.index}
          onClose={() => setPreviewImg(null)}
        />
      )}
    </div>
  );
}

export default NodeOpsPanel;
