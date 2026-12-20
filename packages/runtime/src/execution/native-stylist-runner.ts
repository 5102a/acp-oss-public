import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import { buildKreaT2IGraph, COMFYUI_DEFAULT_BASE_URL, validateAgainstObjectInfo } from "@acp/adapter-comfyui";
import { DirectComfyTasks, type DirectComfyContext } from "./direct-comfy-tasks.ts";
import { ProviderTaskReceipts } from "./provider-task-receipts.ts";
import { validateNativeStylistOutputs, type StylistEvidence } from "./stylist-outputs.ts";
import type { NodeOutputs } from "./node-execution.ts";

export const NATIVE_STYLIST_WORKFLOW = "stylist-assets-native";
export const STYLIST_PORTS = ["outfit_1", "outfit_2", "hair_1", "hair_2"] as const;

/** One owned native prompt contains four independent candidates; no subprocess or old CLI. */
export function buildNativeStylistContext(runId: string, evidence: StylistEvidence, baseUrl: string): DirectComfyContext {
  if (!evidence.project_id?.trim()) throw new PlatformError("VALIDATION_FAILED", "原生造型任务缺少项目身份", "使用本项目冻结设计方案。", 422);
  if (evidence.options.length !== 4 || evidence.options.some((item, index) => item.type !== (index < 2 ? "costume" : "hairstyle") ||
    [item.name, item.prompt, item.tags, item.category].some(value => typeof value !== "string" || !value.trim()) || item.prompt.length > 1600)) {
    throw new PlatformError("VALIDATION_FAILED", "造型原生执行需要两个服装与两个发型方案", "保留四个完整设计方案。", 422);
  }
  const prompt: DirectComfyContext["prompt"] = {}, outputs: DirectComfyContext["outputs"] = {};
  evidence.options.forEach((option, index) => {
    const seed = createHash("sha256").update(`${runId}:stylist:${index}`).digest().readUInt32BE(0);
    const carrier = option.type === "costume" ? "Displayed on a faceless professional dress form, no human model, no identifiable facial features." :
      "Displayed on a faceless neutral mannequin head sculpture, no identifiable facial features.";
    const compiled = buildKreaT2IGraph({ text: `${option.prompt}\n${carrier} Commercial studio photography, white background, full asset visible.`, width: 768, height: 1344, seed }, "krea.turbo");
    const remap = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        if (value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1]) && Object.hasOwn(compiled.graph, value[0])) return [`s${index}_${value[0]}`, value[1]];
        return value.map(remap);
      }
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item)]));
      return value;
    };
    for (const [id, node] of Object.entries(compiled.graph)) prompt[`s${index}_${id}`] = { ...node, inputs: remap(node.inputs) };
    (prompt[`s${index}_18`] as { inputs: Record<string, unknown> }).inputs.filename_prefix = `acp-stylist-${createHash("sha256").update(runId).digest("hex").slice(0, 16)}-${index}`;
    outputs[STYLIST_PORTS[index]!] = { node_id: `s${index}_18`, metadata: { native_stylist: true, variant_index: index,
      effective_config: compiled.effective_config, ...(index === 0 ? { stylist_evidence: evidence } : {}) } };
  });
  return { base_url: baseUrl.replace(/\/+$/, ""), client_id: `acp-${runId}`, prompt, outputs, family: "workflow", timeout_ms: 1_300_000 };
}

export class NativeStylistRunner {
  constructor(private readonly receipts: ProviderTaskReceipts, private readonly direct: DirectComfyTasks,
    private readonly assertRunning: (runId: string) => void, private readonly baseUrl = process.env.ACP_COMFYUI_URL ?? COMFYUI_DEFAULT_BASE_URL,
    private readonly fetchImpl: typeof fetch = fetch) {}
  owns(runId: string): boolean { return this.receipts.get(runId)?.workflow_id === NATIVE_STYLIST_WORKFLOW; }

  async run(runId: string, evidence: StylistEvidence, signal?: AbortSignal): Promise<NodeOutputs> {
    const row = this.receipts.get(runId);
    if (row && row.workflow_id !== NATIVE_STYLIST_WORKFLOW) throw new PlatformError("GRAPH_CONFLICT", "原造型任务不能改为原生提供方", "仅恢复原回执；新运行才使用原生执行。", 409);
    const context = buildNativeStylistContext(runId, evidence, this.baseUrl);
    if (!row) {
      assertLocalGpuEnabled();
      this.assertRunning(runId); signal?.throwIfAborted();
      const preflight = await validateAgainstObjectInfo(context.prompt as Parameters<typeof validateAgainstObjectInfo>[0], context.base_url, this.fetchImpl, "graph");
      if (!preflight.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", "原生造型图的后端节点输入不兼容", JSON.stringify(preflight), 503);
      signal?.throwIfAborted(); this.assertRunning(runId);
    }
    const outputs = await this.direct.run(runId, context, NATIVE_STYLIST_WORKFLOW, 1, signal);
    return this.finish(runId, outputs, evidence);
  }
  async recover(runId: string): Promise<NodeOutputs | null> {
    const row = this.receipts.get(runId);
    if (!row || row.workflow_id !== NATIVE_STYLIST_WORKFLOW) return null;
    const context = this.direct.context(runId);
    const evidence = context.outputs.outfit_1?.metadata?.stylist_evidence as StylistEvidence | undefined;
    if (!evidence) throw new PlatformError("GRAPH_CONFLICT", "原生造型回执缺少冻结方案", "保留原prompt，不得重提。", 409);
    const outputs = await this.direct.recover(runId);
    return outputs ? this.finish(runId, outputs, evidence) : null;
  }
  cancel(runId: string): Promise<void> { return this.direct.cancel(runId); }
  private async finish(runId: string, outputs: NodeOutputs, evidence: StylistEvidence): Promise<NodeOutputs> {
    const row = this.receipts.get(runId)!;
    const hashes = Object.fromEntries(Object.entries(outputs).map(([port, item]) => [port, createHash("sha256").update(item.bytes).digest("hex")]));
    const previous = JSON.parse(row.receipt_json).stylist_output_hashes;
    if (previous && JSON.stringify(previous) !== JSON.stringify(hashes)) throw new PlatformError("GRAPH_CONFLICT", "原生造型原产物内容已变化", "恢复必须保留原输出SHA，不接受替换文件。", 409);
    const result = await validateNativeStylistOutputs(outputs, evidence, row.external_task_id!);
    this.receipts.record(runId, "succeeded", { stylist_output_hashes: hashes, stylist_outputs_validated: true });
    return result;
  }
}
import { assertLocalGpuEnabled } from '../system/local-gpu.ts';
