import { videoPlacements } from '@acp/contract/timeline-composition';
import type { TimelineTrack as EditingTrack } from '@acp/contract';
import { isRunnableNodeKind } from "./features/node-ops/run-policy.ts";
import { minimumNodeHeight } from "@acp/sdk/canvas-layout";
import { UiIcon } from "./UiIcon.tsx";
import { isAsrIOSchema } from "./features/node-ops/asr-inputs.ts";
import { isMusicJobIOSchema, musicPortLabel, musicVersionCount, visibleMusicPorts } from "./features/music/music-artifacts.ts";
import { MusicNodePreview } from "./features/music/MusicNodePreview.tsx";
import React, { memo, useState, useEffect, useRef } from "react";
import { Handle, NodeResizeControl, Position, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import {
  api,
  materialDownloadUrl,
  type GraphNodeView,
  type SubjectView,
} from "./api.ts";
import { CaseImagesStrip } from "./CaseImagesStrip.tsx";
import { ImagePreview, type PreviewItem } from "./ImagePreview.tsx";
import {
  resolveMedia,
  resolveMaterialThumb,
  formatDuration,
  type ResolvedMedia,
} from "./materialThumb.ts";
import { resolveSubjectPreviewItems } from "./features/assets/subjectThumb.ts";
import { LazySuspense } from "./lazy-recovery.tsx";
import { Button, IconButton, Loading, StatusChip } from "./design-system/index.ts";
import { NODE_TAG_COLORS } from "./features/canvas/node-colors.ts";

const CanvasTextEditing = React.lazy(() => import("./CanvasTextEditing.tsx").then(module => ({ default: module.CanvasTextEditing })));
const CanvasMarkdownPreview = React.lazy(() => import("./features/canvas/CanvasMarkdownPreview.tsx"));

/* ==========================================================================
   Module-Level Subjects Cache & Material Thumbnail Helpers
   ========================================================================== */

let cachedSubjects: SubjectView[] | null = null;
let subjectsPromise: Promise<SubjectView[]> | null = null;
let lastSubjectsFetch = 0;
const SUBJECTS_CACHE_TTL_MS = 60_000;

export async function fetchSubjectsCached(force = false): Promise<SubjectView[]> {
  const now = Date.now();
  if (!force && cachedSubjects && now - lastSubjectsFetch < SUBJECTS_CACHE_TTL_MS) {
    return cachedSubjects;
  }
  if (subjectsPromise) return subjectsPromise;
  subjectsPromise = (async () => {
    try {
      const res = await api.assets.listSubjects();
      cachedSubjects = res?.subjects || [];
      lastSubjectsFetch = Date.now();
      return cachedSubjects;
    } catch {
      return cachedSubjects || [];
    } finally {
      subjectsPromise = null;
    }
  })();
  return subjectsPromise;
}

export function getMaterialThumbUrl(materialId: string): string {
  if (!materialId) return "";
  if (
    materialId.startsWith("http://") ||
    materialId.startsWith("https://") ||
    materialId.startsWith("data:") ||
    materialId.startsWith("/")
  ) {
    return materialId;
  }
  if (typeof (api as any).materialThumbUrl === "function") {
    return (api as any).materialThumbUrl(materialId);
  }
  return materialDownloadUrl(materialId);
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp|svg|avif)($|\?|#)/i;
const NON_IMAGE_EXTENSIONS = /\.(mp4|webm|mov|mkv|avi|mp3|wav|ogg|flac|m4a|txt|json|md|csv)($|\?|#)/i;

export function isImageMaterial(
  nodeOrParams:
    | {
        kind?: string;
        title?: string;
        material_id?: string;
        params?: Record<string, unknown>;
        ports?: Array<{ kind?: string; name?: string }>;
      }
    | Record<string, unknown>
): boolean {
  if (!nodeOrParams) return false;

  const params: Record<string, unknown> =
    "params" in nodeOrParams && typeof nodeOrParams.params === "object" && nodeOrParams.params
      ? (nodeOrParams.params as Record<string, unknown>)
      : (nodeOrParams as Record<string, unknown>);

  const kind = String(("kind" in nodeOrParams ? nodeOrParams.kind : params.kind) || "");
  if (kind && kind !== "material") return false;

  const declaredPorts = "ports" in nodeOrParams && Array.isArray((nodeOrParams as any).ports)
    ? (nodeOrParams as any).ports as Array<{ kind?: string; direction?: string }>
    : [];
  const outputKinds = declaredPorts.filter((port) => !port.direction || port.direction === "out").map((port) => port.kind);
  if (outputKinds.includes("material.image")) return true;
  if (outputKinds.some((outputKind) => outputKind === "scalar.text" || outputKind === "material.video" || outputKind === "material.audio")) return false;

  // 1. mime check
  const mime = String(params.mime_type || params.mime || params.content_type || "");
  if (mime) {
    if (mime.toLowerCase().startsWith("image/")) return true;
    if (
      mime.toLowerCase().startsWith("video/") ||
      mime.toLowerCase().startsWith("audio/") ||
      mime.toLowerCase().startsWith("text/")
    ) {
      return false;
    }
  }

  // 2. extension check on material_id, path, url, filename, label, title
  const candidates = [
    params.material_id,
    "material_id" in nodeOrParams ? (nodeOrParams as any).material_id : undefined,
    params.path,
    params.url,
    params.filename,
    params.label,
    "title" in nodeOrParams ? (nodeOrParams as any).title : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      if (IMAGE_EXTENSIONS.test(c)) return true;
      if (NON_IMAGE_EXTENSIONS.test(c)) return false;
    }
  }

  // 3. type_id or kind check
  const typeId = String(params.type_id || params.material_type || "");
  if (typeId) {
    if (typeId.toLowerCase().includes("image")) return true;
    if (
      typeId.toLowerCase().includes("video") ||
      typeId.toLowerCase().includes("audio") ||
      typeId.toLowerCase().includes("text")
    ) {
      return false;
    }
  }

  // 4. role check
  const role = String(params.role || "");
  if (["first_frame", "reference_image", "subject_reference"].includes(role)) {
    return true;
  }
  if (["video", "audio", "text"].includes(role)) {
    return false;
  }

  // 5. ports check
  const ports =
    "ports" in nodeOrParams && Array.isArray((nodeOrParams as any).ports)
      ? (nodeOrParams as any).ports
      : [];
  if (ports.some((p: any) => p?.kind === "material.image" || p?.name === "image")) {
    return true;
  }

  // Default: if material_id exists and not explicitly excluded, assume image candidate
  if (params.material_id || ("material_id" in nodeOrParams && (nodeOrParams as any).material_id)) {
    return true;
  }

  return false;
}
export { isRunnableNodeKind } from "./features/node-ops/run-policy.ts";

export type NodeRunItem = {
  node_run_id: string;
  created_at: string;
  outputs: Record<string, string>;
  selected: boolean;
};

export function getVersionPrimaryOutput(outputs: Record<string, string> = {}): { materialId: string; type: "image" | "video" | "audio" | "text" | "json" | "other" } {
  if (!outputs || typeof outputs !== "object") return { materialId: "", type: "other" };
  if (outputs.image) return { materialId: outputs.image, type: "image" };
  if (outputs.video) return { materialId: outputs.video, type: "video" };
  if (outputs.audio) return { materialId: outputs.audio, type: "audio" };
  if (outputs.script) return { materialId: outputs.script, type: "text" };
  if (outputs.text) return { materialId: outputs.text, type: "text" };
  if (outputs.abc) return { materialId: outputs.abc, type: "text" };
  if (outputs.plan) return { materialId: outputs.plan, type: "json" };
  if (outputs.verdict) return { materialId: outputs.verdict, type: "json" };
  if (outputs.candidates) return { materialId: outputs.candidates, type: "json" };
  for (const [key, val] of Object.entries(outputs)) {
    if (!val) continue;
    const lk = key.toLowerCase();
    if (lk.includes("image") || lk.includes("img") || lk.includes("pic") || lk.includes("photo")) return { materialId: val, type: "image" };
    if (lk.includes("video") || lk.includes("vid")) return { materialId: val, type: "video" };
    if (lk.includes("audio") || lk.includes("music") || lk.includes("sound") || lk.includes("voice")) return { materialId: val, type: "audio" };
  }
  const firstVal = Object.values(outputs).find(Boolean) || "";
  return { materialId: firstVal, type: "other" };
}

export type ComfyNodeData = {
  node: GraphNodeView;
  projectId?: string;
  status?: string;
  connectedInputPorts?: string[];
  connectedOutputPorts?: string[];
  kind?: string;
  onOpenInterior?: (nodeId: string) => void;
  onInspectNode?: (nodeId: string) => void;
  onRunNode?: (
    node: GraphNodeView,
    options?: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean }
  ) => void | Promise<void>;
  onHandleMenu?: (nodeId: string, direction: "in" | "out", portName: string, x: number, y: number) => void;
  onRenameNode?: (nodeId: string, title: string) => void | Promise<void>;
  onEditText?: (nodeId: string, text: string, format: "plain" | "markdown") => void | Promise<void>;
  onEditParam?: (nodeId: string, param: string, value: unknown) => void | Promise<void>;
  onStartTextEdit?: (nodeId: string) => void;
  onEndTextEdit?: (nodeId: string) => void;
  onResizeStart?: (rect: { x: number; y: number; width: number; height: number }) => void;
  onResizeNode?: (rect: { x: number; y: number; width: number; height: number }) => void;
  [key: string]: unknown;
};

export type ComfyNodeType = Node<ComfyNodeData, "comfyNode">;

/** The icon in front of a node's title, by kind. The kind and role badges and their colours are gone: the title and the icon say what a node is. */
const KIND_ICON: Record<string, JSX.Element> = {
  material: <UiIcon name="image" size={14} />,
  subject: <UiIcon name="user" size={14} />,
  tool: <UiIcon name="wrench" size={14} />,
  pipeline: <UiIcon name="workflow" size={14} />,
  stage_gate: <UiIcon name="scan" size={14} />,
  gate: <UiIcon name="scan" size={14} />,
  assembly: <UiIcon name="layers" size={14} />,
  delivery: <UiIcon name="check" size={14} />,
  workflow: <UiIcon name="workflow" size={14} />,
  agent: <UiIcon name="user" size={14} />,
};

function MaterialVisualIcon({ kind }: { kind: "text" | "image" | "video" | "audio" }): JSX.Element {
  if (kind === "text") {
    return <UiIcon name="type" size={14} />;
  }
  if (kind === "video") {
    return <UiIcon name="video" size={14} />;
  }
  if (kind === "audio") {
    return <UiIcon name="audio" size={14} />;
  }
  return <UiIcon name="image" size={14} />;
}

function portGlyph(kind: string): JSX.Element {
  const name = kind.includes("image") || kind.includes("mask") ? "image"
    : kind.includes("video") ? "video"
    : kind.includes("audio") ? "audio"
    : kind.includes("text") ? "type"
    : kind.includes("subject") ? "user"
    : kind.includes("report") ? "check"
    : kind.includes("timeline") ? "film" : "box";
  return <UiIcon name={name} size={13} />;
}

export const ComfyNode: React.FC<NodeProps<ComfyNodeType>> = memo((props) => {
  const { data, selected } = props;
  const node = data.node;
  const status = data.status || "idle";
  const nodeKind = (((data as any).kind || node.kind || "pipeline") as string).toLowerCase();
  const isWorkflow = nodeKind === "workflow";
  const isMusicWorkflow = isWorkflow && isMusicJobIOSchema(node.params.io_schema as Parameters<typeof isMusicJobIOSchema>[0]);
  const [musicPortsExpanded, setMusicPortsExpanded] = useState(false);
  const updateNodeInternals = useUpdateNodeInternals();
  const isAgent = nodeKind === "agent";
  const acceptsContext = nodeKind === "material" || nodeKind === "pipeline" || nodeKind === "subject" || isAgent;
  const kindIcon = KIND_ICON[nodeKind] || KIND_ICON.pipeline;

  // Ports: filter out advanced ports
  const inPorts = isMusicWorkflow ? visibleMusicPorts(node.ports || [], "in", data.connectedInputPorts, musicPortsExpanded) : (node.ports || []).filter((p) => p.direction === "in" && !(p as any).advanced);
  const outPorts = isMusicWorkflow ? visibleMusicPorts(node.ports || [], "out", data.connectedOutputPorts, musicPortsExpanded) : (node.ports || []).filter((p) => p.direction === "out" && !(p as any).advanced);
  const visiblePortKey = [...inPorts, ...outPorts].map((port) => port.name).join("|");
  useEffect(() => { if (isMusicWorkflow) updateNodeInternals(node.id); }, [isMusicWorkflow, node.id, visiblePortKey, updateNodeInternals]);

  // Fallbacks if no explicit ports declared
  // Only declared graph ports can form a valid connection.
  const hasDefaultIn = false;
  const hasDefaultOut = false;

  const openHandleMenu = (event: React.MouseEvent, direction: "in" | "out", portName: string) => {
    event.preventDefault();
    event.stopPropagation();
    data.onHandleMenu?.(node.id, direction, portName, event.clientX, event.clientY);
  };
  const openHandleMenuFromKeyboard = (event: React.KeyboardEvent, direction: "in" | "out", portName: string) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    data.onHandleMenu?.(node.id, direction, portName, bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
  };

  // Workflow specifics
  const workflowName = (node.params?.instance_name as string) || node.title || "工作流封装";
  const nodeCount =
    typeof node.params?.node_count === "number"
      ? node.params.node_count
      : typeof (node.params?.io_schema as any)?.nodes_count === "number"
      ? (node.params?.io_schema as any).nodes_count
      : undefined;
  const timelineTracks = Array.isArray(node.params?.tracks) ? node.params.tracks as EditingTrack[] : [];
  const timelineClips = timelineTracks.flatMap((track) => Array.isArray(track.clips) ? track.clips : []);
  const clipDuration = (clip: { duration_seconds?: number; trim_start_seconds?: number; trim_end_seconds?: number }) => Number(clip.duration_seconds ?? (clip.trim_end_seconds !== undefined ? Number(clip.trim_end_seconds) - Number(clip.trim_start_seconds ?? 0) : 0));
  const timelineFps = Number(node.params?.fps) || 24;
  const videoDuration = Math.max(0, ...videoPlacements(timelineTracks.filter(track => track.kind === 'video').flatMap(track => track.clips ?? []).map(clip => ({ ...clip, frames: Math.ceil(Math.max(0, clipDuration(clip)) * timelineFps - 1e-8) })), timelineFps).filter(span => !span.overlay).map(span => span.end)) / timelineFps;
  const otherDuration = timelineTracks.filter((track) => track.kind !== "video").flatMap((track) => track.clips ?? []).reduce((max, clip) => Math.max(max, Number(clip.at_seconds ?? 0) + Math.max(0, clipDuration(clip))), 0);
  const timelineDuration = videoDuration || otherDuration;
  const timelineCardText = node.params?.type_id === "creative.timeline"
    ? `${timelineClips.length} 段 · ${Math.round(timelineDuration)} 秒${node.params?.draft_requires_video ? " · 待补视频" : ""}`
    : null;

  // Agent specifics
  const goalTemplate = (node.params?.goal_template as string) || "";

  // Prompt / Title
  const promptText = (node.params?.text as string) || (node.params?.prompt as string);
  const displayTitle = node.title || workflowName;
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(displayTitle);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editFinishedRef = useRef(false);
  useEffect(() => {
    if (!editingTitle) setTitleDraft(displayTitle);
  }, [displayTitle, editingTitle]);
  useEffect(() => {
    if (editingTitle) titleInputRef.current?.select();
  }, [editingTitle]);
  const commitTitle = () => {
    if (editFinishedRef.current) return;
    editFinishedRef.current = true;
    setEditingTitle(false);
    const next = titleDraft.trim();
    if (next && next !== displayTitle) void data.onRenameNode?.(node.id, next);
    else setTitleDraft(displayTitle);
  };

  // Material media thumb & info
  const isGeneratedMaterial = nodeKind === "material" && ["text_to_image", "image_to_image", "image_edit", "first_frame_to_video", "tts", "music"].includes(String(node.params?.mode ?? ""));
  const [toolOutputMaterialId, setToolOutputMaterialId] = useState("");
  const [toolOutputCount, setToolOutputCount] = useState(0);
  const [nodeOutputs, setNodeOutputs] = useState<Record<string, string>>({});
  const isRunnable = isRunnableNodeKind(node);
  const [candidateCount, setCandidateCount] = useState<number>(0);
  const [runsList, setRunsList] = useState<NodeRunItem[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [cardRunning, setCardRunning] = useState<boolean>(false);
  const historyPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!data.projectId || !isRunnable) {
      setCandidateCount(0);
      setRunsList([]);
      return;
    }
    let active = true;
    api.listNodeRuns(data.projectId, node.id).then((res) => {
      if (active) {
        setCandidateCount(res.runs.length);
        setRunsList(res.runs);
      }
    }).catch(() => {
      if (active) {
        setCandidateCount(0);
        setRunsList([]);
      }
    });
    return () => { active = false; };
  }, [data.projectId, node.id, isRunnable, node.params]);

  useEffect(() => {
    const handleRunsUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (!detail?.nodeId || detail.nodeId === node.id) {
        if (data.projectId && isRunnable) {
          api.listNodeRuns(data.projectId, node.id).then((res) => {
            setCandidateCount(res.runs.length);
            setRunsList(res.runs);
          }).catch(() => undefined);
          api.getLatestNodeRun(data.projectId, node.id).then((run) => {
            if (!run || run.stale) { setToolOutputMaterialId(""); setToolOutputCount(0); setNodeOutputs({}); return; }
            const ids = Object.values(run.outputs ?? {});
            setToolOutputMaterialId(ids[0] || "");
            setToolOutputCount(ids.length);
            setNodeOutputs(run.outputs ?? {});
          }).catch(() => undefined);
        }
      }
    };
    window.addEventListener("acp:node-runs-updated", handleRunsUpdated);
    return () => window.removeEventListener("acp:node-runs-updated", handleRunsUpdated);
  }, [data.projectId, node.id, isRunnable]);

  useEffect(() => {
    if (!data.projectId || (!["tool", "workflow", "pipeline"].includes(nodeKind) && !isGeneratedMaterial && !isRunnable)) return;
    let active = true;
    api.getLatestNodeRun(data.projectId, node.id).then((run) => {
      if (!active) return;
      if (!run || run.stale) { setToolOutputMaterialId(""); setToolOutputCount(0); setNodeOutputs({}); return; }
      const ids = Object.values(run.outputs ?? {});
      setToolOutputMaterialId(ids[0] || "");
      setToolOutputCount(ids.length);
      setNodeOutputs(run.outputs ?? {});
    }).catch(() => { if (active) { setToolOutputMaterialId(""); setToolOutputCount(0); setNodeOutputs({}); } });
    return () => { active = false; };
  }, [nodeKind, isGeneratedMaterial, isRunnable, data.projectId, node.id, node.params]);

  useEffect(() => {
    if (!historyOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as unknown as HTMLElement | null;
      if (
        historyPopoverRef.current &&
        target &&
        !historyPopoverRef.current.contains(target) &&
        !target.closest(".comfy-card-candidate-badge")
      ) {
        setHistoryOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHistoryOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [historyOpen]);

  const handleCardRun = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (cardRunning || !data.projectId) return;
    if (node.kind === "delivery" && node.params?.mode === "publish") {
      data.onInspectNode?.(node.id);
      return;
    }
    setCardRunning(true);
    try {
      const hasFixedSeed = node.params?.seed !== undefined && node.params?.seed !== "" && node.params?.seed !== null;
      const randomizeSeed = !hasFixedSeed;
      if (typeof data.onRunNode === "function") {
        await data.onRunNode(node, { randomize_seed: randomizeSeed });
      } else {
        await api.runGraphNode(data.projectId, node, { randomize_seed: randomizeSeed });
      }
      const runs = await api.listNodeRuns(data.projectId, node.id).catch(() => ({ runs: [] }));
      setRunsList(runs.runs);
      setCandidateCount(runs.runs.length);
      const latest = await api.getLatestNodeRun(data.projectId, node.id).catch(() => null);
      if (latest && !latest.stale) {
        const ids = Object.values(latest.outputs ?? {});
        setToolOutputMaterialId(ids[0] || "");
        setToolOutputCount(ids.length);
        setNodeOutputs(latest.outputs ?? {});
      }
      window.dispatchEvent(new CustomEvent("acp:node-runs-updated", { detail: { nodeId: node.id } }));
    } catch (err) {
      console.error("[ComfyNode] Card run failed:", err);
    } finally {
      setCardRunning(false);
    }
  };

  const handleToggleHistory = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const nextOpen = !historyOpen;
    setHistoryOpen(nextOpen);
    if (nextOpen && data.projectId) {
      setHistoryLoading(true);
      try {
        const res = await api.listNodeRuns(data.projectId, node.id);
        setRunsList(res.runs);
        setCandidateCount(res.runs.length);
      } catch (err) {
        console.error("[ComfyNode] listNodeRuns failed:", err);
      } finally {
        setHistoryLoading(false);
      }
    }
  };

  const handleApplyVersion = async (event: React.MouseEvent, targetMaterialId: string) => {
    event.stopPropagation();
    try {
      if (typeof data.onEditParam === "function") {
        await data.onEditParam(node.id, "selected_result_material_id", targetMaterialId);
      }
      if (data.projectId) {
        const res = await api.listNodeRuns(data.projectId, node.id).catch(() => null);
        if (res) {
          setRunsList(res.runs);
          setCandidateCount(res.runs.length);
        }
      }
      window.dispatchEvent(new CustomEvent("acp:node-runs-updated", { detail: { nodeId: node.id } }));
    } catch (err) {
      console.error("[ComfyNode] Apply version failed:", err);
    }
  };

  const selectedResultMaterialId = String(node.params?.selected_result_material_id ?? "");
  const boundMaterialId =
    (node as any).material_id ||
    (node.params?.material_id as string) ||
    ((data as any)?.material_id as string) ||
    "";
  const materialId = selectedResultMaterialId || (isGeneratedMaterial ? toolOutputMaterialId : boundMaterialId === "mat_pending" ? "" : boundMaterialId || toolOutputMaterialId);
  const isMaterial = nodeKind === "material";
  const hasMediaPreview = isMaterial || ["tool", "workflow", "pipeline"].includes(nodeKind);
  const isGridResult = nodeKind === "tool" && node.params?.type_id === "tool.image.grid" && toolOutputCount > 1;
  const declaredMaterialType = String(node.params?.type_id || "").toLowerCase();
  const declaredMime = String(node.params?.mime_type || node.params?.mime || "").toLowerCase();
  const isTextMaterial = isMaterial && (
    declaredMaterialType === "material.text" ||
    (!(["material.image", "material.video", "material.audio"].includes(declaredMaterialType)) && (
      node.ports.some((port) => port.direction === "out" && port.kind === "scalar.text") ||
      declaredMime.startsWith("text/") ||
      String(node.params?.role || "") === "text" ||
      /文本|text/i.test(displayTitle)
    ))
  );
  const [editingText, setEditingText] = useState(false);
  const [textFullscreenOnStart, setTextFullscreenOnStart] = useState(false);
  const [tagOpen, setTagOpen] = useState(false);
  const nodeRootRef = useRef<HTMLDivElement>(null);
  const beginTextEdit = (event: React.MouseEvent) => {
    if (!isTextMaterial || !data.onEditText || editingText) return;
    event.preventDefault(); event.stopPropagation();
    data.onStartTextEdit?.(node.id);
    setTextFullscreenOnStart(false);
    setEditingText(true);
  };
  useEffect(() => {
    if (!isTextMaterial || !data.onEditText) return;
    const open = (event: Event) => {
      if ((event as CustomEvent<{ nodeId: string }>).detail?.nodeId !== node.id) return;
      data.onStartTextEdit?.(node.id);
      setTextFullscreenOnStart(true);
      setEditingText(true);
    };
    window.addEventListener("acp:text-edit-fullscreen", open);
    return () => window.removeEventListener("acp:text-edit-fullscreen", open);
  }, [data, isTextMaterial, node.id]);
  const textPreview = String(node.params?.text || "双击编辑文本");
  const [mediaInfo, setMediaInfo] = useState<ResolvedMedia | null>(null);
  const [mediaThumb, setMediaThumb] = useState<string | undefined>(undefined);
  const [stripError, setStripError] = useState(false);
  const isVideoMaterial = hasMediaPreview && (
    mediaInfo?.kind === "video" ||
    declaredMaterialType === "material.video" ||
    /视频|video/i.test(displayTitle) ||
    declaredMime.startsWith("video/") ||
    String(node.params?.role || "") === "video"
  );
  const isAudioMaterial = hasMediaPreview && (
    mediaInfo?.kind === "audio" ||
    declaredMaterialType === "material.audio" ||
    /音频|audio/i.test(displayTitle) ||
    declaredMime.startsWith("audio/") ||
    String(node.params?.role || "") === "audio"
  );
  const materialVisualKind = isTextMaterial ? "text" : isVideoMaterial ? "video" : isAudioMaterial ? "audio" : "image";
  const isVideoVisual = (nodeKind === "material" && isVideoMaterial) || (nodeKind === "pipeline" && /视频|video/i.test(displayTitle));

  useEffect(() => {
    if (!hasMediaPreview || !materialId || isTextMaterial || isMusicWorkflow) {
      setMediaInfo(null);
      setMediaThumb(undefined);
      setStripError(false);
      return;
    }
    let active = true;
    setStripError(false);
    resolveMedia({ material_id: materialId, ...node.params }).then((info) => {
      if (!active) return;
      setMediaInfo(info);
      if (info.kind === "image") {
        resolveMaterialThumb({ material_id: materialId, ...node.params }).then((t) => {
          if (active) setMediaThumb(t);
        });
      } else if (info.kind === "video") {
        resolveMaterialThumb({ material_id: materialId, ...node.params }).then((t) => {
          if (active) setMediaThumb(t);
        });
      }
    });
    return () => {
      active = false;
    };
  }, [hasMediaPreview, materialId, isTextMaterial, isMusicWorkflow, node.params]);
  // Agent bound subject cover
  const subjectId = (node.params?.subject_id as string) || ((data as any)?.subject_id as string) || "";
  const [subjectCoverUrl, setSubjectCoverUrl] = useState<string | null>(null);
  const [subjectName, setSubjectName] = useState<string>("");
  const [avatarError, setAvatarError] = useState(false);

  useEffect(() => {
    if (!isAgent || !subjectId) {
      setSubjectCoverUrl(null);
      setSubjectName("");
      setAvatarError(false);
      return;
    }
    let active = true;
    setAvatarError(false);
    fetchSubjectsCached().then((subjects) => {
      if (!active) return;
      const found = subjects.find((s) => s.subject_id === subjectId);
      if (found) {
        setSubjectName(found.name);
        if (found.cover_material_id) {
          setSubjectCoverUrl(getMaterialThumbUrl(found.cover_material_id));
        } else {
          setSubjectCoverUrl(null);
        }
      } else {
        setSubjectCoverUrl(null);
      }
    });
    return () => {
      active = false;
    };
  }, [isAgent, subjectId]);

  // Image preview modal state
  const [previewImg, setPreviewImg] = useState<{ items: PreviewItem[]; index?: number; caption?: string } | null>(null);
  const historyImages = runsList.flatMap((run, index) => {
    const primary = getVersionPrimaryOutput(run.outputs);
    return primary.materialId && !['video', 'audio', 'text', 'json'].includes(primary.type)
      ? [{ url: getMaterialThumbUrl(primary.materialId), kind: 'image' as const, caption: `第 ${runsList.length - index} 版 · ${primary.materialId}` }] : [];
  });

  return (
    <div
      ref={nodeRootRef}
      className={`comfy-node node-acp kind-${nodeKind} node-${nodeKind} ${isMusicWorkflow ? `music-workflow ${musicPortsExpanded ? "music-ports-expanded" : ""}` : ""} ${isMaterial ? `material-${materialVisualKind}` : ""} ${isVideoVisual ? "visual-video" : ""} status-${status} ${selected ? "is-selected" : ""}`}
      data-kind={nodeKind}
      data-node-id={node.id}
      data-status={status}
      onDoubleClick={(event) => {
        if (isTextMaterial && !(event.target as HTMLElement).closest(".comfy-node-title, .comfy-node-title-input, .react-flow__handle, button")) {
          beginTextEdit(event);
          return;
        }
        if (isWorkflow) {
          (data as any).onOpenInterior?.(node.id);
        }
      }}
    >
      {!editingText && <NodeResizeControl position="bottom-right" className="node-corner-resize" minWidth={isTextMaterial ? 260 : 180} minHeight={Math.max(isTextMaterial ? 260 : 160, minimumNodeHeight(data))} maxWidth={1000} maxHeight={Math.max(850, minimumNodeHeight(data))} onResizeStart={(_, rect) => data.onResizeStart?.(rect)} onResizeEnd={(_, rect) => data.onResizeNode?.(rect)}><UiIcon name="resize" size={14} /></NodeResizeControl>}
      {/* Node Header */}
      <div className="comfy-node-header">
        {isAgent && subjectCoverUrl && !avatarError ? (
          <img
            src={subjectCoverUrl}
            alt={subjectName || "主体头像"}
            className="node-avatar"
            title={`主体: ${subjectName || subjectId} (点击预览全部参考图)`}
            onClick={async (e) => {
              e.stopPropagation();
              try {
                const items = await resolveSubjectPreviewItems(subjectId, subjectName);
                if (items.length > 0) {
                  setPreviewImg({ items, caption: `主体: ${subjectName || subjectId}` });
                } else if (subjectCoverUrl) {
                  setPreviewImg({
                    items: [{ url: subjectCoverUrl, kind: "image", caption: `主体: ${subjectName || subjectId}` }],
                    caption: `主体: ${subjectName || subjectId}`,
                  });
                }
              } catch {
                if (subjectCoverUrl) {
                  setPreviewImg({
                    items: [{ url: subjectCoverUrl, kind: "image", caption: `主体: ${subjectName || subjectId}` }],
                    caption: `主体: ${subjectName || subjectId}`,
                  });
                }
              }
            }}
            onError={() => setAvatarError(true)}
          />
        ) : isMaterial ? (
          <MaterialVisualIcon kind={materialVisualKind} />
        ) : kindIcon}
        {editingTitle ? (
          <input
            ref={titleInputRef}
            className="comfy-node-title-input nodrag nopan"
            aria-label="编辑节点名称"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); commitTitle(); }
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); editFinishedRef.current = true; setTitleDraft(displayTitle); setEditingTitle(false); }
            }}
            onBlur={commitTitle}
          />
        ) : (
          <span className="comfy-node-title nodrag nopan" title={`${displayTitle} · 双击改名`} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => {
            event.stopPropagation();
            editFinishedRef.current = false;
            setTitleDraft(displayTitle);
            setEditingTitle(true);
          }}>
            {displayTitle}
          </span>
        )}
        <div className="comfy-node-tag-wrap nodrag nopan">
          <button type="button" className="comfy-node-tag" aria-label="节点颜色标签" aria-expanded={tagOpen} title="设置节点颜色标签" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); setTagOpen((open) => !open); }} style={node.params?.ui_tag_color ? { color: String(node.params.ui_tag_color) } : undefined}>
            <UiIcon name="tag" size={14} />
          </button>
          {tagOpen && <div className="comfy-node-tag-menu" role="menu" aria-label="节点颜色标签" onPointerDown={(event) => event.stopPropagation()}>
            {NODE_TAG_COLORS.map(({ color, label }) => <button key={label} type="button" role="menuitem" aria-label={label} title={label} className={color ? undefined : "is-clear"} style={color ? { backgroundColor: color } : undefined} onClick={(event) => { event.stopPropagation(); void data.onEditParam?.(node.id, "ui_tag_color", color); setTagOpen(false); }}>{color ? "" : <UiIcon name="x" size={12} />}</button>)}
          </div>}
        </div>
      </div>
      <div className="comfy-node-card" style={{ ...(isTextMaterial && typeof node.params?.background_color === "string" ? { backgroundColor: node.params.background_color } : {}), ...(node.params?.ui_tag_color ? { borderColor: String(node.params.ui_tag_color) } : {}) }}>
      {acceptsContext && (
        <Handle
          type="target"
          position={Position.Left}
          id="__context"
          className="comfy-context-anchor"
          isConnectable={false}
        />
      )}
      {/* Material Media Preview */}
      {isMusicWorkflow && <MusicNodePreview abcMaterialId={(runsList.find((run) => selectedResultMaterialId && Object.values(run.outputs).includes(selectedResultMaterialId))?.outputs ?? nodeOutputs).abc} audioMaterialId={(runsList.find((run) => selectedResultMaterialId && Object.values(run.outputs).includes(selectedResultMaterialId))?.outputs ?? nodeOutputs).audio} />}
      {isGridResult && <div className="node-tool-grid-preview" style={{ gridTemplateColumns: `repeat(${Math.max(1, Math.min(9, Number(node.params?.columns) || 2))}, minmax(0, 1fr))` }}>
        {Object.entries(nodeOutputs).map(([port, outputId], index) => <div key={port} className="node-tool-grid-cell nodrag" data-output-port={port} title={`双击预览 ${port}`} onDoubleClick={(event) => { event.stopPropagation(); setPreviewImg({ items: Object.entries(nodeOutputs).map(([name, id]) => ({ url: getMaterialThumbUrl(id), kind: 'image', caption: `${displayTitle} · ${name}` })), index }); }}>
          <img src={getMaterialThumbUrl(outputId)} alt={`${displayTitle} ${port}`} loading="lazy" />
          <span>{index + 1}</span>
        </div>)}
      </div>}
      {hasMediaPreview && materialId && !isTextMaterial && !isGridResult && !isMusicWorkflow && (
        <div
          className={`node-thumb-strip-wrap media-${mediaInfo?.kind || "unknown"}`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (!materialId) return;
            const targetUrl = mediaInfo?.url || mediaThumb || getMaterialThumbUrl(materialId);
            if (targetUrl) {
              const historyIndex = historyImages.findIndex(item => item.url === getMaterialThumbUrl(materialId));
              setPreviewImg({
                items: historyIndex >= 0 && !['video', 'audio'].includes(mediaInfo?.kind ?? '') ? historyImages : [
                  {
                    url: targetUrl,
                    kind: mediaInfo?.kind === "video" ? "video" : mediaInfo?.kind === "audio" ? "audio" : "image",
                    caption: displayTitle || materialId,
                  },
                ],
                index: Math.max(0, historyIndex),
                caption: displayTitle || materialId,
              });
            }
          }}
          title={
            mediaInfo?.kind === "video"
              ? "双击预览视频"
              : mediaInfo?.kind === "audio"
              ? "双击试听音频"
              : "双击预览素材图像"
          }
        >
          {mediaInfo?.kind === "audio" ? (
            <div className="node-thumb-audio-wrap">
              <span className="node-thumb-audio-icon"><MaterialVisualIcon kind="audio" /></span>
              {mediaInfo.peaks?.length ? <div className="node-thumb-waveform">
                {mediaInfo.peaks.map((val, i) => (
                  <span
                    key={i}
                    className="node-thumb-wave-bar"
                    style={{ height: `${Math.max(15, Math.round(val * 100))}%` }}
                  />
                ))}
              </div> : null}
              {mediaInfo?.durationSec !== undefined && mediaInfo.durationSec > 0 && (
                <span className="acp-media-duration-badge">
                  {formatDuration(mediaInfo.durationSec)}
                </span>
              )}
            </div>
          ) : mediaThumb && !stripError ? (
            <div className="node-thumb-media-frame">
              <img
                src={mediaThumb}
                alt={displayTitle || materialId}
                className="node-thumb-strip"
                onError={() => setStripError(true)}
              />
              {mediaInfo?.kind === "video" && (
                <span className="node-thumb-play-overlay">
                  <UiIcon name="play" size={14} />
                </span>
              )}
              {mediaInfo?.durationSec !== undefined && mediaInfo.durationSec > 0 && (
                <span className="acp-media-duration-badge">
                  {formatDuration(mediaInfo.durationSec)}
                </span>
              )}
            </div>
          ) : (
            <div className="node-thumb-fallback">
              <MaterialVisualIcon kind={materialVisualKind} />
              {mediaInfo?.durationSec !== undefined && mediaInfo.durationSec > 0 && (
                <span className="acp-media-duration-badge">
                  {formatDuration(mediaInfo.durationSec)}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {isMaterial && (!materialId || isTextMaterial) && (
        <div className={`comfy-material-empty ${isTextMaterial ? "is-text" : ""}`} title={isTextMaterial ? "双击直接编辑文本正文" : undefined}>
          {isTextMaterial ? (
            editingText ? (
              <LazySuspense fallback={<Loading label="正在打开文本编辑器…" />}>
                <CanvasTextEditing
                  nodeId={node.id}
                  projectId={data.projectId || ""}
                  title={displayTitle}
                  initialText={String(node.params?.text ?? "")}
                  initialFormat={node.params?.text_format === "markdown" || node.params?.mime === "text/markdown" ? "markdown" : "plain"}
                  materialId={materialId}
                  anchorRef={nodeRootRef}
                  startFullscreen={textFullscreenOnStart}
                  onSave={(content, format) => data.onEditText?.(node.id, content, format)}
                  onClose={() => {
                    data.onEndTextEdit?.(node.id);
                    setEditingText(false);
                    setTextFullscreenOnStart(false);
                  }}
                />
              </LazySuspense>
            ) : (
              <div className="comfy-text-preview">
                {node.params?.text ? (
                  <LazySuspense fallback={<Loading label="正在加载文本预览…" />}>
                    <CanvasMarkdownPreview text={textPreview} />
                  </LazySuspense>
                ) : <p>{textPreview}</p>}
              </div>
            )
          ) : (
            <>
              <span className="comfy-material-empty-icon" aria-hidden="true"><MaterialVisualIcon kind={materialVisualKind} /></span>
              <span>{String(node.params?.label || "添加素材，或交给 Agent 生成")}</span>
            </>
          )}
        </div>
      )}
      {!isMaterial && !isMusicWorkflow && !(hasMediaPreview && materialId) && !promptText && !(isAgent && goalTemplate) && (
        <div className="comfy-node-placeholder">
          <span aria-hidden="true">{kindIcon}</span>
          <span>{timelineCardText ?? (isWorkflow ? (toolOutputCount ? `${toolOutputCount} 个真实产物 · 双击预览` : nodeCount !== undefined ? `${nodeCount} 个内部节点 · 双击打开` : "打开查看内部工作流") : isAgent ? "设置 Agent 任务" : nodeKind === "tool" ? (toolOutputCount ? `${toolOutputCount} 个真实产物 · 双击预览` : "连接具名输入并运行") : "选中后描述生成目标")}</span>
        </div>
      )}
      {/* Node Body */}
      <div className="comfy-node-body">
        {/* Workflow Subhead */}
        {isWorkflow && !isMusicWorkflow && (
          <>
            {((node.params as any)?.case_images || (node as any).case_images) && (
              <CaseImagesStrip
                caseImages={(node.params as any)?.case_images || (node as any).case_images}
                previewNodes={(node.params as any)?.preview_nodes || (node as any).preview_nodes}
              />
            )}
          </>
        )}

        {/* Agent Goal Summary */}
        {isAgent && goalTemplate && (
          <div className="agent-goal-preview" title={goalTemplate}>
            {goalTemplate.length > 55 ? goalTemplate.slice(0, 52) + "..." : goalTemplate}
          </div>
        )}

        {/* Prompt snippet preview */}
        {!isWorkflow && !isAgent && promptText && (
          <div className="comfy-prompt-preview" title={promptText}>
            "{promptText.length > 55 ? promptText.slice(0, 52) + "..." : promptText}"
          </div>
        )}
        {/* Ports section */}
        <div className="comfy-ports-container">
          <div className="comfy-in-ports">
            {hasDefaultIn && (
              <div className="comfy-port-row in">
                <Handle
                  type="target"
                  position={Position.Left}
                  id="in"
                  className="comfy-handle handle-target"
                  onClick={(event) => openHandleMenu(event, "in", "in")}
                  onKeyDown={(event) => openHandleMenuFromKeyboard(event, "in", "in")}
                  role="button"
                  tabIndex={0}
                  aria-label="输入端口 in，按回车选择上游节点"
                  title="输入端口 in · 点击或按回车连接"
                />
                <span className="port-name">in</span>
              </div>
            )}
            {inPorts.map((p) => {
              const handleId = (p as any).id || p.name;
              const portLabel = isMusicWorkflow ? musicPortLabel(p.name) : (p as any).label || p.name;
              return (
                <div key={handleId} className="comfy-port-row in">
                  <Handle
                    type="target"
                    position={Position.Left}
                    id={handleId}
                    className="comfy-handle handle-target"
                    onClick={(event) => openHandleMenu(event, "in", handleId)}
                    onKeyDown={(event) => openHandleMenuFromKeyboard(event, "in", handleId)}
                    role="button"
                    tabIndex={0}
                    aria-label={`输入端口 ${portLabel} · ${p.kind}${p.required ? " · 必填" : ""}，按回车选择上游节点`}
                    title={`${portLabel} · ${p.kind}${p.required ? " · 必填" : ""} · 点击或按回车连接`}
                  />
                  <span className="port-name" title={`${portLabel} · ${p.kind}${p.required ? " · 必填" : ""}`}>
                    <span className="port-type-glyph" aria-hidden="true">{portGlyph(p.kind)}</span>{portLabel}{p.required ? <b className="port-required" title="必填">*</b> : null}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="comfy-out-ports">
            {hasDefaultOut && (
              <div className="comfy-port-row out">
                <span className="port-name">out</span>
                <Handle
                  type="source"
                  position={Position.Right}
                  id="out"
                  className="comfy-handle handle-source"
                  onClick={(event) => openHandleMenu(event, "out", "out")}
                  onKeyDown={(event) => openHandleMenuFromKeyboard(event, "out", "out")}
                  role="button"
                  tabIndex={0}
                  aria-label="输出端口 out，按回车选择下游节点"
                  title="输出端口 out · 点击或按回车连接"
                />
              </div>
            )}
            {outPorts.map((p) => {
              const handleId = (p as any).id || p.name;
              const portLabel = isMusicWorkflow ? musicPortLabel(p.name) : (p as any).label || p.name;
              return (
                <div key={handleId} className="comfy-port-row out">
                  <span className="port-name" title={`${portLabel} · ${p.kind}`}>
                    <span className="port-type-glyph" aria-hidden="true">{portGlyph(p.kind)}</span>{portLabel}
                  </span>
                  <Handle
                    type="source"
                    position={Position.Right}
                    id={handleId}
                    className="comfy-handle handle-source"
                    onClick={(event) => openHandleMenu(event, "out", handleId)}
                    onKeyDown={(event) => openHandleMenuFromKeyboard(event, "out", handleId)}
                    role="button"
                    tabIndex={0}
                    aria-label={`输出端口 ${portLabel} · ${p.kind}，按回车选择下游节点`}
                    title={`${portLabel} · ${p.kind} · 点击或按回车连接`}
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer: only for a workflow node (the way into it) and for a node that is running or has failed */}
        {(isWorkflow || status === "running" || status === "failed") && (
          <div className="comfy-node-footer">
            {status !== "idle" && <span className={`status-text text-${status}`}>
              {status === "succeeded" && "已完成"}
              {status === "running" && "运行中..."}
              {status === "failed" && "失败"}
              {status === "cached" && "已缓存"}
            </span>}
            {isWorkflow && (
              <Button
                size="sm"
                className="comfy-enter-interior-btn"
                icon="externalLink"
                title="进入工作流内部 (双击亦可下钻)"
                onClick={(e) => {
                  e.stopPropagation();
                  (data as any).onOpenInterior?.(node.id);
                }}
              >
                进入内部
              </Button>
            )}
            {isMusicWorkflow && <Button size="sm" className="comfy-enter-interior-btn nodrag nopan comfy-music-ports-toggle" icon="layers" aria-expanded={musicPortsExpanded} title="显示全部工件端口，保留已有连线" onClick={(event) => { event.stopPropagation(); setMusicPortsExpanded((value) => !value); }}>{musicPortsExpanded ? "收起端口" : "工件端口"}<UiIcon name={musicPortsExpanded ? "chevronUp" : "chevronDown"} size={10} /></Button>}
          </div>
        )}
      </div>
        {isRunnable && (
          <div className="comfy-node-run-bar nodrag nopan" onClick={(e) => e.stopPropagation()}>
            <div className="comfy-node-run-buttons">
              <Button
                size="sm"
                className="comfy-card-run-btn"
                icon="play"
                busy={cardRunning}
                onClick={handleCardRun}
                title={isAsrIOSchema(node.params.io_schema as Parameters<typeof isAsrIOSchema>[0]) ? "按当前语言、上下文与热词识别语音" : "按当前参数运行（未固定 seed 则随机出新候选）"}
              >
                {cardRunning ? "运行中…" : "运行"}
              </Button>
            </div>
            <Button
              size="sm"
              variant="quiet"
              icon="layers"
              className={`comfy-card-candidate-badge ${historyOpen ? "is-active" : ""}`}
              onClick={handleToggleHistory}
              title="查看运行历史并选择应用版本"
            >
              <span>{isMusicWorkflow ? musicVersionCount(candidateCount, node.ports.some((port) => port.direction === "out" && port.name === "audio")) : candidateCount > 0 ? `${candidateCount} ${isAsrIOSchema(node.params.io_schema as Parameters<typeof isAsrIOSchema>[0]) ? "次运行" : node.params.type_id === "material.audio" ? "段音频" : node.params.type_id === "material.video" ? "段视频" : "张候选"}` : "历史"}</span>
              <UiIcon name={historyOpen ? "chevronUp" : "chevronDown"} size={10} />
            </Button>
          </div>
        )}
        {isRunnable && historyOpen && (
          <div
            ref={historyPopoverRef}
            className="comfy-node-history-popover nodrag nopan nowheel"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label="运行历史与选卡"
          >
            <div className="comfy-history-header">
              <span className="comfy-history-header-title">
                <UiIcon name="layers" size={12} />
                <span>运行历史 · {runsList.length} 版</span>
              </span>
              <IconButton
                variant="quiet"
                size="sm"
                icon="x"
                className="comfy-history-close-btn"
                onClick={(e) => { e.stopPropagation(); setHistoryOpen(false); }}
                title="关闭"
                aria-label="关闭"
              />
            </div>
            <div className="comfy-history-list">
              <div className={`comfy-history-item ${!selectedResultMaterialId ? "is-applied" : ""}`}>
                <div className="comfy-history-thumb is-auto">
                  <UiIcon name="sparkles" size={16} />
                </div>
                <div className="comfy-history-info">
                  <span className="comfy-history-name">最新结果</span>
                  <span className="comfy-history-meta">自动跟随最新生成</span>
                </div>
                <div className="comfy-history-action">
                  {!selectedResultMaterialId ? (
                    <StatusChip tone="done" className="comfy-history-applied-badge">已应用</StatusChip>
                  ) : (
                    <Button
                      size="sm"
                      className="comfy-history-apply-btn"
                      onClick={(e) => void handleApplyVersion(e, "")}
                      title="重置为自动跟随最新生成"
                    >
                      应用
                    </Button>
                  )}
                </div>
              </div>

              {historyLoading ? (
                <div className="comfy-history-empty">正在读取历史…</div>
              ) : runsList.length === 0 ? (
                <div className="comfy-history-empty">暂无历史，点击「运行」生成候选</div>
              ) : (
                runsList.map((run, index) => {
                  const versionNum = runsList.length - index;
                  const primary = getVersionPrimaryOutput(run.outputs);
                  const isCurrentApplied = Boolean(
                    selectedResultMaterialId &&
                    primary.materialId &&
                    (selectedResultMaterialId === primary.materialId || Object.values(run.outputs).includes(selectedResultMaterialId))
                  );
                  const timeStr = run.created_at
                    ? new Date(run.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
                    : "";
                  const isImage = primary.type === "image" || (!["video", "audio", "text", "json"].includes(primary.type) && Boolean(primary.materialId));

                  return (
                    <div
                      key={run.node_run_id}
                      className={`comfy-history-item ${isCurrentApplied ? "is-applied" : ""}`}
                    >
                      <div
                        className="comfy-history-thumb"
                        title={isImage ? "双击全屏预览图片" : primary.materialId || undefined}
                        onDoubleClick={(e) => {
                          if (primary.materialId && isImage) {
                            e.stopPropagation();
                            setPreviewImg({
                              items: historyImages,
                              index: historyImages.findIndex(item => item.url === getMaterialThumbUrl(primary.materialId!)),
                              caption: `第 ${versionNum} 版 · ${primary.materialId}`,
                            });
                          }
                        }}
                      >
                        {isImage && primary.materialId ? (
                          <img
                            src={getMaterialThumbUrl(primary.materialId)}
                            alt=""
                            onError={(e) => { (e.currentTarget as HTMLElement).style.display = "none"; }}
                          />
                        ) : primary.type === "video" ? (
                          <UiIcon name="film" size={16} />
                        ) : primary.type === "audio" ? (
                          <UiIcon name="audio" size={16} />
                        ) : (
                          <UiIcon name="fileText" size={16} />
                        )}
                      </div>
                      <div className="comfy-history-info">
                        <span className="comfy-history-name">第 {versionNum} 版</span>
                        <span className="comfy-history-meta">
                          {timeStr}{primary.materialId ? ` · ${primary.materialId.slice(0, 12)}…` : " · 无素材"}
                        </span>
                      </div>
                      <div className="comfy-history-action">
                        {isCurrentApplied ? (
                          <StatusChip tone="done" className="comfy-history-applied-badge">已应用</StatusChip>
                        ) : (
                          <Button
                            size="sm"
                            className="comfy-history-apply-btn"
                            disabled={!primary.materialId}
                            onClick={(e) => void handleApplyVersion(e, primary.materialId)}
                            title={`应用第 ${versionNum} 版作为节点产物`}
                          >
                            应用
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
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
});

ComfyNode.displayName = "ComfyNode";
