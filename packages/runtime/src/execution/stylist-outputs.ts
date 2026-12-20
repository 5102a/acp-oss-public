import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve, sep } from "node:path";
import { PlatformError } from "@acp/contract";
import { mediaInfo } from "./deterministic-tools.ts";
import type { NodeOutputs } from "./node-execution.ts";

export type StylistOption = { type: "costume" | "hairstyle"; name: string; prompt: string; tags: string; category: string };
export interface StylistEvidence {
  options: StylistOption[]; subject_id: string | null; subject_version: number | null;
  character: string; agent_session_id: string; provider_request_id: unknown;
  project_id?: string;
  ref_image_material_id?: string | null;
  ref_image_sha256?: string | null;
}

/** Actual native PNG decoding plus stable asset metadata; graph/CAS commit stays in coordinator. */
export async function validateNativeStylistOutputs(outputs: NodeOutputs, evidence: StylistEvidence, promptId: string): Promise<NodeOutputs> {
  const ports = ["outfit_1", "outfit_2", "hair_1", "hair_2"];
  if (!promptId || evidence.options.length !== 4 || Object.keys(outputs).length !== 4 || ports.some(port => !outputs[port])) {
    throw new PlatformError("GRAPH_INVALID", "原生造型回执未提供四个独立方案", "查询原prompt与原输出，不重新生成。", 502);
  }
  const temp = mkdtempSync(join(tmpdir(), "acp-native-stylist-"));
  const result: NodeOutputs = {};
  try {
    for (const [index, port] of ports.entries()) {
      const item = outputs[port]!;
      if (item.mime !== "image/png" || !item.bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        item.metadata?.comfy_prompt_id !== promptId || item.metadata?.provider !== "comfyui.direct") {
        throw new PlatformError("GRAPH_INVALID", "原生造型方案缺少真实PNG或原prompt来源", "核对原生回执。", 502);
      }
      const file = join(temp, `${index}.png`); writeFileSync(file, item.bytes);
      const info = await mediaInfo(file);
      await promisify(execFile)("ffmpeg", ["-hide_banner", "-loglevel", "error", "-xerror", "-nostdin", "-i", file, "-f", "null", "-"], { timeout: 30_000, windowsHide: true });
      if (info.width !== 768 || info.height !== 1344) throw new PlatformError("GRAPH_INVALID", "原生造型图片尺寸不符合冻结契约", "需要768×1344实际PNG。", 502);
      const option = evidence.options[index]!;
      result[port] = { ...item, metadata: { ...item.metadata, adapter: "acp.native-stylist", image_sha256: createHash("sha256").update(item.bytes).digest("hex"),
        width: info.width, height: info.height, variant_type: option.type, variant_name: option.name, prompt_tags: option.tags.split(",").map(tag => tag.trim()).filter(Boolean),
        category: option.category, design_prompt: option.prompt, project_id: evidence.project_id, candidate_source: { agent_session_id: evidence.agent_session_id,
          subject_id: evidence.subject_id, subject_version: evidence.subject_version, ref_image_material_id: evidence.ref_image_material_id ?? null, ref_image_sha256: evidence.ref_image_sha256 ?? null },
        subject_id: evidence.subject_id, subject_version: evidence.subject_version,
        agent_session_id: evidence.agent_session_id, provider_request_id: evidence.provider_request_id } };
    }
    result.plan = { bytes: Buffer.from(JSON.stringify({ schema_version: 2, execution: "acp.native-stylist", ...evidence,
      options: evidence.options.map((option, index) => ({ ...option, port: ports[index], prompt_id: promptId, image_sha256: result[ports[index]!]!.metadata!.image_sha256 })) }, null, 2)),
      mime: "application/vnd.acp.stylist+json", metadata: { adapter: "acp.native-stylist", comfy_prompt_id: promptId, subject_id: evidence.subject_id,
        agent_session_id: evidence.agent_session_id, provider_request_id: evidence.provider_request_id } };
    return result;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

/** Verify the saved CLI files when finishing or recovering the same paid batch. */
export async function readStylistOutputs(outputDir: string, evidence: StylistEvidence): Promise<NodeOutputs> {
  const receiptPath = join(outputDir, "asset-batch.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as { status: string; results: Array<{ status: string; image_path: string; image_sha256: string; meta_path: string; prompt_id?: string }> };
  if (receipt.status !== "success" || receipt.results.length !== 4 || receipt.results.some((item) => item.status !== "success" || !item.prompt_id) || evidence.options.length !== 4) throw new PlatformError("TASK_NOT_RUNNABLE", "造型 CLI 批次未全部成功", `核对 ${receiptPath}，保留已生成部分。`, 502);
  const ownedPath = (path: string) => {
    const absolute = resolve(path);
    if (!absolute.startsWith(resolve(outputDir) + sep)) throw new PlatformError("GRAPH_INVALID", "造型回执的文件不在本批次目录", "核对原 CLI 批次回执。", 422);
    return absolute;
  };
  const outputs: NodeOutputs = {};
  const ports = ["outfit_1", "outfit_2", "hair_1", "hair_2"];
  for (let index = 0; index < 4; index++) {
    const item = receipt.results[index]!;
    const bytes = readFileSync(ownedPath(item.image_path));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const info = await mediaInfo(item.image_path);
    if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || hash !== item.image_sha256 || info.width !== 768 || info.height !== 1344) throw new PlatformError("GRAPH_INVALID", `造型方案 ${index + 1} 图片不符合真实输出契约`, "检查 CLI 图片和回执。", 502);
    const meta = JSON.parse(readFileSync(ownedPath(item.meta_path), "utf8")) as Record<string, unknown>;
    outputs[ports[index]!] = { bytes, mime: "image/png", metadata: { adapter: "comfy-cli.asset.batch", cli_prompt_id: item.prompt_id, cli_receipt_path: receiptPath, cli_image_path: item.image_path, cli_meta_path: item.meta_path, image_sha256: hash, variant_type: evidence.options[index]!.type, variant_name: evidence.options[index]!.name, prompt_tags: meta.prompt_tags, subject_id: evidence.subject_id, subject_version: evidence.subject_version, agent_session_id: evidence.agent_session_id, provider_request_id: evidence.provider_request_id } };
  }
  outputs.plan = { bytes: Buffer.from(JSON.stringify({ schema_version: 1, subject_id: evidence.subject_id, character: evidence.character, options: evidence.options.map((item, index) => ({ ...item, port: ports[index], prompt_id: receipt.results[index]!.prompt_id })), cli_receipt_path: receiptPath, agent_session_id: evidence.agent_session_id, provider_request_id: evidence.provider_request_id }, null, 2)), mime: "application/vnd.acp.stylist+json", metadata: { adapter: "anthropic-local-gateway+comfy-cli.asset.batch", subject_id: evidence.subject_id, cli_receipt_path: receiptPath, agent_session_id: evidence.agent_session_id, provider_request_id: evidence.provider_request_id } };
  return outputs;
}
