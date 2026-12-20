import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SingingPlanInput, type SingingPlanInput as PlanInput } from "@acp/contract";
import { mediaInfo, mimeExtension } from "../../../execution/deterministic-tools.ts";
import { buildSingingPlan } from "./singing-plan.ts";

type MaterialReader = (id: string) => { bytes: Buffer; mime: string };
/** Resolve exact platform materials. User-provided durations/checksums are never trusted. */
export async function planSingingSkill(kv: Record<string, string>, read?: MaterialReader) {
  const fields = ["source_audio_material_id", "character_material_id", "stage_material_id"] as const;
  const missing = fields.filter((field) => !kv[field]);
  if (missing.length) return { skill_id: "digital-human-singing", status: "needs_inputs", missing,
    example: "/演唱 source_audio_material_id=... character_material_id=... stage_material_id=... mode=cuts", submitted: false };
  if (!read) throw new Error("缺少平台素材读取接口，不能锁定真实歌曲及参考素材");
  const dir = mkdtempSync(join(tmpdir(), "acp-singing-plan-"));
  try {
    const probe = async (id: string, type: "audio" | "image") => {
      const material = read(id);
      if (!material.bytes.length || !material.mime.startsWith(`${type}/`)) throw new Error(`素材 ${id} 必须是可读取的 ${type}`);
      const path = join(dir, `${createHash("sha256").update(id).digest("hex")}${mimeExtension(material.mime)}`);
      writeFileSync(path, material.bytes);
      const info = await mediaInfo(path);
      if (type === "audio" ? !info.hasAudio || info.duration <= 0 : !info.width || !info.height) throw new Error(`素材 ${id} 无法解码`);
      return { material_id: id, sha256: createHash("sha256").update(material.bytes).digest("hex"), info };
    };
    const song = await probe(kv.source_audio_material_id!, "audio");
    const character = await probe(kv.character_material_id!, "image");
    const stage = await probe(kv.stage_material_id!, "image");
    const map = kv.stage_map_material_id ? await probe(kv.stage_map_material_id, "image") : undefined;
    const input = SingingPlanInput.parse({ source: { material_id: song.material_id, sha256: song.sha256, duration_seconds: song.info.duration },
      ...(kv.source_window ? { source_window: JSON.parse(kv.source_window) } : {}),
      character: { material_id: character.material_id, sha256: character.sha256 }, stage: { material_id: stage.material_id, sha256: stage.sha256 },
      ...(map ? { stage_map: { material_id: map.material_id, sha256: map.sha256 } } : {}),
      ...(kv.max_shot_seconds ? { max_shot_seconds: Number(kv.max_shot_seconds) } : {}),
      ...(kv.mode ? { mode: kv.mode } : {}), ...(kv.profile ? { profile: kv.profile } : {}),
      ...(kv.purpose ? { purpose: kv.purpose } : {}), ...(kv.upscale ? { upscale: kv.upscale } : {}) });
    return { skill_id: "digital-human-singing", status: "planned", submitted: false, plan: buildSingingPlan(input as PlanInput),
      next_action: "锁定歌曲及镜头提示词审查后，通过固定版本原子工作流创建任务；续接须引用前序已选产物的真实SHA与Latent素材。此结果没有生成或提交任何视频。" };
  } finally {
    const target = resolve(dir);
    if (!target.startsWith(resolve(tmpdir()) + sep)) throw new Error("演唱预检目录超出临时目录");
    rmSync(target, { recursive: true, force: true });
  }
}
