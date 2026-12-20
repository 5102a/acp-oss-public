import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PlatformError } from "@acp/contract";
import { inspectSafetensors, SAFETENSORS_MIME, validateSingingExecutionGraph, type SingingExecutionContract } from "@acp/adapter-comfyui";
import type { Store } from "../../../db.ts";
import type { PortMaterial } from "../../../execution/node-execution.ts";

type Prompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "使用同一成功前序运行登记的两个真实 checkpoint；不能自行填写来源 metadata。", 409); }
export const singingExecutionHash = (contract: unknown) => createHash("sha256").update(JSON.stringify(contract)).digest("hex");

/** Trust the registered successful run + frozen provider snapshot, never caller metadata. */
export function verifySingingCheckpointOwnership(store: Store, projectId: string, contract: SingingExecutionContract, graph: Prompt, inputs: Record<string, PortMaterial>) {
  const proof = contract.context_provenance;
  if (!proof) fail("续接缺少 checkpoint 来源");
  const run = store.db.prepare("SELECT project_id,status,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(proof.previous_run_id) as { project_id: string; status: string; outputs_json: string } | undefined;
  if (!run || run.status !== "succeeded" || run.project_id !== projectId) fail("checkpoint 原运行不存在、未成功或不属于当前项目");
  const receipt = store.db.prepare("SELECT state,provider,receipt_json FROM graph_provider_tasks WHERE node_run_id=?").get(proof.previous_run_id) as { state: string; provider: string; receipt_json: string } | undefined;
  if (!receipt || receipt.state !== "succeeded") fail("checkpoint 缺少成功的真实 provider 回执");
  const frozen = JSON.parse(receipt.receipt_json) as { context?: { prompt?: Prompt; outputs?: Record<string, { metadata?: Record<string, unknown> }> }; validated_prompt?: Prompt; singing_execution?: SingingExecutionContract; singing_validation?: Record<string, unknown>; backend_terminal_confirmed?: boolean; backend_graph_verification?: unknown };
  const previousGraph = receipt.provider === "comfyui.direct" ? frozen.context?.prompt : receipt.provider === "runninghub" ? frozen.validated_prompt : undefined;
  if (!previousGraph || (receipt.provider === "comfyui.direct" && (!frozen.backend_terminal_confirmed || !frozen.backend_graph_verification))) fail("checkpoint 原 provider 图未证明真实成功终态");
  const registeredOutputs = JSON.parse(run.outputs_json) as Record<string, string>;
  let commonWindow: unknown, commonExecution: unknown;
  for (const [port, output, expectedHash] of [["context_video_latent", "video_latent", proof.video_sha256], ["context_audio_latent", "audio_latent", proof.audio_sha256]] as const) {
    const input = inputs[port];
    if (!input || registeredOutputs[output] !== input.material_id) fail("checkpoint 素材不是原运行登记的具名 latent 输出");
    const material = store.getMaterialV2(input.material_id), lineage = store.getLineage(input.material_id);
    const actualHash = createHash("sha256").update(input.bytes).digest("hex");
    if (!material || material.type_id !== "latent" || material.mime_type !== SAFETENSORS_MIME || input.mime_type !== material.mime_type || material.project_id !== projectId || material.sha256 !== actualHash || actualHash !== expectedHash || lineage?.produced_by !== proof.previous_run_id) fail("checkpoint 素材类型、真实SHA或lineage原运行不匹配");
    const metadata = JSON.parse(material.metadata_json) as Record<string, unknown>;
    if (metadata.node_run_id !== proof.previous_run_id || metadata.output_port !== output || !metadata.checkpoint_window || !metadata.singing_execution || metadata.singing_execution_sha256 !== singingExecutionHash(metadata.singing_execution)) fail("checkpoint 缺少执行器登记的窗口或执行散列");
    const bound = receipt.provider === "comfyui.direct" ? frozen.context?.outputs?.[output]?.metadata : { checkpoint_window: frozen.singing_validation?.checkpoint_window, singing_execution: frozen.singing_execution };
    if (!bound || !isDeepStrictEqual(bound.checkpoint_window, metadata.checkpoint_window) || !isDeepStrictEqual(bound.singing_execution, metadata.singing_execution) || !isDeepStrictEqual(metadata.checkpoint_window, proof.checkpoint_window)) fail("checkpoint metadata 与原 provider 固定快照不一致");
    const previousExecution = metadata.singing_execution as SingingExecutionContract;
    const previousValidated = validateSingingExecutionGraph(previousGraph, previousExecution);
    if (!isDeepStrictEqual(previousValidated.checkpoint_window, metadata.checkpoint_window) || previousExecution.profile !== contract.profile) fail("checkpoint 原窗口或模型profile不匹配");
    if (commonWindow && (!isDeepStrictEqual(commonWindow, metadata.checkpoint_window) || !isDeepStrictEqual(commonExecution, metadata.singing_execution))) fail("两个checkpoint来自不同执行窗口");
    commonWindow = metadata.checkpoint_window; commonExecution = metadata.singing_execution;
    const currentRef = graph["136"]?.inputs, previousRef = previousGraph["136"]?.inputs;
    if (!currentRef || !previousRef || currentRef.width !== previousRef.width || currentRef.height !== previousRef.height || graph["127"]?.inputs.unet_name !== previousGraph["127"]?.inputs.unet_name) fail("checkpoint 采样尺寸或模型与当前图不一致");
    const parsed = inspectSafetensors(input.bytes), tensor = parsed.tensors.latent_tensor;
    if (!tensor) fail("checkpoint 缺少原生latent_tensor");
    if (!parsed.format_version_0 || !["F16", "BF16", "F32", "F64"].includes(tensor.dtype)) fail("checkpoint 缺少原生格式标记或浮点tensor");
    if (output === "video_latent") {
      const shape = tensor.shape, expectedTime = 5 * ((proof.checkpoint_window.sampling_frames - 5) / 17) + 2;
      if (shape.length !== 5 || shape[0] !== 1 || shape[1] !== 24 || shape[2] !== expectedTime || shape[3]! * 16 !== previousRef.height || shape[4]! * 16 !== previousRef.width) fail("视频checkpoint实际tensor尺寸或时间轴与窗口不一致");
    } else {
      const shape = tensor.shape, expectedTime = Math.round(proof.checkpoint_window.sampling_frames / 24 * 40);
      if (shape.length !== 4 || shape[0] !== 1 || shape[1] !== 32 || shape[2] !== 2 || shape[3] !== expectedTime) fail("音频checkpoint实际tensor尺寸或时间轴与窗口不一致");
    }
  }
  return { previous_run_id: proof.previous_run_id, checkpoint_window: commonWindow, verified: true };
}
