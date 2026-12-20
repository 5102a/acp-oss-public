import { createHash } from "node:crypto";
import { PlatformError, SingingCheckpointWindow, SingingReference, type GraphNode, type ProjectGraph } from "@acp/contract";
import { normalizeCanonicalGraphNode } from "@acp/sdk";
import { validateSingingExecutionGraph, type SingingExecutionContract } from "@acp/adapter-comfyui";
import type { Store } from "../../../db.ts";
import type { PortMaterial } from "../../../execution/node-execution.ts";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import { verifySingingCheckpointOwnership } from "./singing-checkpoint-validator.ts";

export function parseSingingContinuityBinding(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("续接节点引用格式无效");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !["previous_node_id", "source_audio", "expected_previous_window"].includes(key))
    || typeof value.previous_node_id !== "string" || !value.previous_node_id.trim()) fail("续接节点引用包含未知字段或缺少前镜ID");
  return { previous_node_id: value.previous_node_id, source_audio: SingingReference.parse(value.source_audio),
    expected_previous_window: SingingCheckpointWindow.parse(value.expected_previous_window) };
}
type Prompt = Parameters<typeof validateSingingExecutionGraph>[0];
type Run = { node_run_id: string; project_id: string; node_id: string; graph_revision: number; node_hash: string; status: string; inputs_json: string; outputs_json: string };
type Job = { job_id: string; project_id: string; node_id: string; status: string; run_ids_json: string; snapshot_json: string; outputs_json: string };
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "保留原图、计划和任务；核对同项目的确切前镜产物，不重选latest、不补写未来SHA。", 409); }
const same = (left: unknown, right: unknown) => snapshotHash(left) === snapshotHash(right);

/** Resolves a frozen node reference only after its actual input materials exist. No graph/plan writes. */
export function resolveSingingContinuity(input: {
  store: Store; projectId: string; node: GraphNode; runId: string; prompt: Prompt; inputs: Record<string, PortMaterial>;
  recovery?: { proof: unknown };
}): { node: GraphNode; proof?: Record<string, unknown> } {
  const { store, projectId, node, runId, prompt, inputs } = input;
  const raw = node.params.singing_continuity;
  if (raw === undefined) {
    if (input.recovery?.proof !== undefined) fail("续接来源模式与原回执不一致");
    return { node };
  }
  const binding = parseSingingContinuityBinding(raw);
  const declared = node.params.singing_execution as SingingExecutionContract | undefined;
  if (declared?.workflow_id !== "h3_singing_continuation" || declared.context_provenance !== undefined) fail("续接引用必须使用未解析的continuation契约，不能同时填写手工来源证明");
  if (input.recovery && !input.recovery.proof) fail("续接恢复缺少原冻结证明，不允许重新签发来源");
  const run = (id: string): Run => {
    const row = store.db.prepare("SELECT * FROM graph_node_runs WHERE node_run_id=?").get(id) as Run | undefined;
    if (!row || row.project_id !== projectId) fail("续接运行不存在或属于其他项目");
    return row!;
  };
  const graph = (revision: number): ProjectGraph => {
    const row = store.getGraphRevision(projectId, revision);
    if (!row) fail("续接缺少原图修订");
    return JSON.parse(row!.graph_json) as ProjectGraph;
  };
  const graphNode = (value: ProjectGraph, id: string) => {
    const found = value.nodes.find(candidate => candidate.id === id);
    if (!found) fail("续接引用的冻结节点不存在");
    return normalizeCanonicalGraphNode(found!);
  };
  const ownedJob = (value: Run, successful: boolean): Job => {
    const rows = store.db.prepare("SELECT j.* FROM graph_jobs j, json_each(j.run_ids_json) r WHERE r.value=?").all(value.node_run_id) as Job[];
    if (rows.length !== 1) fail("续接运行必须属于唯一原GraphJob");
    const job = rows[0]!, snapshot = JSON.parse(job.snapshot_json);
    if (job.project_id !== projectId || job.node_id !== value.node_id || !same(JSON.parse(job.run_ids_json), [value.node_run_id])
      || (successful ? job.status !== "succeeded" : !["running", "failed", "reconciling", "succeeded"].includes(job.status))
      || snapshot.graph_revision !== value.graph_revision || snapshot.node_hash !== value.node_hash
      || !same(snapshot.input_material_ids, JSON.parse(value.inputs_json))
      || successful && !same(JSON.parse(job.outputs_json), JSON.parse(value.outputs_json))) fail("续接GraphJob与原NodeRun、输入或产物快照不一致");
    return job;
  };
  const current = run(runId), currentGraph = graph(current.graph_revision);
  if (current.node_id !== node.id || !["running", "failed", "succeeded"].includes(current.status)
    || !same(graphNode(currentGraph, node.id), node)
    || !same(JSON.parse(current.inputs_json), Object.fromEntries(Object.entries(inputs).map(([port, material]) => [port, material.material_id])))) fail("当前续接运行与冻结节点或实际输入不一致");
  const currentJob = ownedJob(current, false);
  for (const [port, from_port] of [["context_video_latent", "video_latent"], ["context_audio_latent", "audio_latent"]]) {
    const edges = currentGraph.edges.filter(edge => edge.to_node === node.id && edge.to_port === port);
    if (edges.length !== 1 || edges[0]!.from_node !== binding.previous_node_id || edges[0]!.from_port !== from_port) fail("两份续接输入必须绑定冻结前镜的具名输出边");
  }
  const video = inputs.context_video_latent, audio = inputs.context_audio_latent;
  if (!video || !audio || !inputs.source_audio) fail("续接缺少实际双Latent或原音输入");
  const parentId = store.getLineage(video!.material_id)?.produced_by;
  if (!parentId || store.getLineage(audio!.material_id)?.produced_by !== parentId) fail("两份Latent不属于同一确切前镜运行");
  const previous = run(parentId!);
  if (previous.node_id !== binding.previous_node_id || previous.status !== "succeeded") fail("Latent不是指定前镜的成功运行产物");
  const previousJob = ownedJob(previous, true), previousNode = graphNode(graph(previous.graph_revision), previous.node_id);
  if (!same(previousNode, graphNode(currentGraph, previous.node_id))) fail("前镜节点自原运行后已漂移");
  const receipt = store.db.prepare("SELECT * FROM graph_provider_tasks WHERE node_run_id=?").get(previous.node_run_id);
  if (!receipt || receipt.state !== "succeeded" || !receipt.external_task_id || receipt.workflow_id !== previousNode.params.workflow_id
    || receipt.workflow_revision !== previousNode.params.workflow_revision) fail("前镜缺少相同工作流版本的成功provider回执");
  const frozen = JSON.parse(String(receipt.receipt_json));
  if (receipt.provider === "comfyui.direct" ? snapshotHash(frozen.context) !== receipt.request_hash
    : receipt.provider !== "runninghub" || !previousNode.params.expected_provider_prompt_sha256 || frozen.provider_prompt_sha256 !== previousNode.params.expected_provider_prompt_sha256) fail("前镜provider请求或固定图SHA不匹配");
  const source = store.getMaterialV2(binding.source_audio.material_id);
  if (!source || source.project_id !== projectId || source.type_id !== "audio" || source.sha256 !== binding.source_audio.sha256) fail("冻结完整原曲身份或SHA已改变");
  const metadata = JSON.parse(store.getMaterialV2(video!.material_id)?.metadata_json ?? "{}");
  if (!same(metadata.checkpoint_window, binding.expected_previous_window)) fail("前镜真实checkpoint窗口与冻结计划不一致");
  const execution: SingingExecutionContract = { ...declared!, context_provenance: {
    previous_run_id: previous.node_run_id, video_sha256: sha(video!.bytes), audio_sha256: sha(audio!.bytes), checkpoint_window: binding.expected_previous_window,
  } };
  verifySingingCheckpointOwnership(store, projectId, execution, prompt, inputs);
  validateSingingExecutionGraph(prompt, execution);
  for (const [owner, contract] of [[previousNode, metadata.singing_execution], [node, execution]] as const) {
    const sourceWindow = owner.params.singing_source_window as Record<string, unknown> | undefined;
    if (sourceWindow && (sourceWindow.material_id !== binding.source_audio.material_id || sourceWindow.sha256 !== binding.source_audio.sha256
      || sourceWindow.start_frame !== contract.source_start_frame || sourceWindow.end_frame !== contract.source_end_frame)) fail("原曲窗口与冻结续接来源不一致");
  }
  const audioOrigin = (value: Run, contract: SingingExecutionContract, actual?: PortMaterial) => {
    const clipId = JSON.parse(value.inputs_json).source_audio, clip = store.getMaterialV2(clipId), lineage = store.getLineage(clipId);
    if (!clip || clip.project_id !== projectId || clip.type_id !== "audio" || !lineage?.produced_by || actual && (actual.material_id !== clipId || actual.mime_type !== clip.mime_type || sha(actual.bytes) !== clip.sha256)) fail("演唱原音切片归属或实际SHA不匹配");
    const trim = run(lineage!.produced_by), trimNode = graphNode(graph(trim.graph_revision), trim.node_id);
    if (trim.status !== "succeeded" || JSON.parse(trim.outputs_json).audio !== clipId || JSON.parse(trim.inputs_json).audio !== source.material_id
      || !same(JSON.parse(lineage!.input_bindings), JSON.parse(trim.inputs_json)) || trimNode.params.type_id !== "tool.audio.trim"
      || trimNode.params.start_seconds !== contract.source_start_frame / 24 || trimNode.params.end_seconds !== contract.source_end_frame / 24
      || trimNode.params.format !== "wav" || trimNode.params.bit_depth !== 24) fail("演唱切片不是同一完整原曲的冻结WAV24位区间");
    return { material_id: clipId, sha256: clip.sha256, trim_run_id: trim.node_run_id };
  };
  const previousAudio = audioOrigin(previous, metadata.singing_execution), currentAudio = audioOrigin(current, execution, inputs.source_audio);
  const stagedSource = receipt.provider === "comfyui.direct" ? frozen.context?.outputs?.video_latent?.metadata?.workflow_input_files?.source_audio : frozen.workflow_input_files?.source_audio;
  if (stagedSource?.material_id !== previousAudio.material_id || stagedSource?.sha256 !== previousAudio.sha256) fail("前镜实际提交原音与切片来源不一致");
  const body = { schema: "acp-singing-continuity-v1", project_id: projectId, node_run_id: runId, graph_job_id: currentJob.job_id,
    binding, previous_job_id: previousJob.job_id, previous_run_id: previous.node_run_id,
    previous_provider: { provider: receipt.provider, workflow_id: receipt.workflow_id, workflow_revision: receipt.workflow_revision, request_hash: receipt.request_hash, external_task_id: receipt.external_task_id },
    input_material_ids: { context_video_latent: video!.material_id, context_audio_latent: audio!.material_id },
    previous_audio: previousAudio, current_audio: currentAudio, context_provenance: execution.context_provenance,
  };
  const proof = { ...body, sha256: snapshotHash(body) };
  if (input.recovery && !same(input.recovery.proof, proof)) fail("原续接证明或输入已漂移，恢复不得重新选择前镜");
  return { node: { ...node, params: { ...node.params, singing_execution: execution } }, proof };
}

/** Direct-Comfy recovery bypasses WorkflowRunner.run; verify the original frozen proof before any polling. */
export function verifySingingContinuityRecovery(input: {
  store: Store; projectId: string; node: GraphNode; runId: string; inputs: Record<string, PortMaterial>;
  receipt: { request_hash: string; receipt_json: string };
}): void {
  const frozen = JSON.parse(input.receipt.receipt_json), context = frozen.context;
  const metadata = context?.outputs?.video_latent?.metadata;
  if (input.node.params.singing_continuity === undefined && metadata?.singing_continuity === undefined) return;
  if (!context || snapshotHash(context) !== input.receipt.request_hash || !metadata?.singing_continuity
    || !same(metadata.singing_continuity, context.outputs?.audio_latent?.metadata?.singing_continuity)) fail("本地续接原provider快照或双Latent证明不一致");
  const resolved = resolveSingingContinuity({ ...input, prompt: context.prompt, recovery: { proof: metadata.singing_continuity } });
  if (!same(resolved.node.params.singing_execution, metadata.singing_execution)) fail("本地续接原执行窗口与冻结证明不一致");
  for (const [port, id] of [["context_video_latent", "153"], ["context_audio_latent", "154"], ["source_audio", "74"]]) {
    const actual = input.inputs[port!], staged = metadata.workflow_input_files?.[port!];
    if (!actual || staged?.material_id !== actual.material_id || staged.sha256 !== sha(actual.bytes)
      || context.prompt?.[id!]?.inputs?.[port === "source_audio" ? "audio" : "latent"] !== staged.input_file) fail("本地续接恢复输入与原上传文件或SHA不一致");
  }
}
