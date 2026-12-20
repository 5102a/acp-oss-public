import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MVDirectionPlanV2, PlatformError, mvStoryboardShots, type PutMvStoryboardInput, type MVAspectRatio } from "@acp/contract";
import { AUTOPILOT_FINAL_PRODUCTION_STATES } from "@acp/contract/autopilot";
import type { RuntimeService } from "../../../store.ts";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import { SqliteAutopilotStore } from "../store.ts";

type Board = Pick<PutMvStoryboardInput, "preparation" | "run_root" | "mv_project_id" | "plan_version" | "plan_digest" | "version_id" | "shots">;
function refuse(message: string): never { throw new PlatformError("MV_PREPARATION_CHANGED", message, "回到制作页面查看当前大纲、人物与场景并重新确认。", 409); }

/** The Runtime reads its own approval and frozen plan; a CLI's preparation label grants no authority. */
export function verifyPreparedStoryboard(runtime: RuntimeService, songId: string, aspect: MVAspectRatio, board: Board): void {
  const db = runtime.getStore(), store = new SqliteAutopilotStore(db);
  if (!db.hasTable("autopilot_productions")) { if (board.preparation) refuse("这个 Runtime 没有制作确认记录"); return; }
  const production = board.preparation ? store.getProduction(board.preparation.production_id)
    : store.listProductions({ kind: "mv", limit: 500 }).find(production => production.brief.kind === "mv" && production.brief.flow_version === "script_first" && production.run_root && resolve(production.run_root) === resolve(board.run_root));
  if (!production && !board.preparation) return;
  if (!production || production.brief.kind !== "mv" || production.brief.flow_version !== "script_first" || production.song_id !== songId || production.aspect !== aspect || production.project_id !== board.mv_project_id || !production.run_root || resolve(production.run_root) !== resolve(board.run_root)) refuse("分镜不属于这个制作");
  if (AUTOPILOT_FINAL_PRODUCTION_STATES.includes(production.state)) refuse("已结束的制作不能修改分镜");
  const prep = store.mvPreparation(production.production_id), proof = board.preparation;
  if (!proof || !prep?.confirmed || !prep.assets_confirmed || prep.version_id !== board.version_id || proof.outline_version_id !== prep.outline_version_id || proof.assets_digest !== prep.assets_digest) refuse("当前大纲或人物与场景尚未确认，或确认已失效");
  if (production.brief.preflight_policy && (!prep.outline_review || !prep.assets_review || proof.preflight_policy !== production.brief.preflight_policy || proof.lip_sync_ratio !== production.brief.lip_sync_ratio)) refuse("前置验收证据或本次对口型时长目标不匹配");
  let bytes: Buffer, plan: MVDirectionPlanV2;
  try { bytes = readFileSync(join(production.run_root, "plan", `plan-v${board.plan_version}.json`)); plan = MVDirectionPlanV2.parse(JSON.parse(bytes.toString("utf8"))); }
  catch { return refuse("分镜没有可核验的冻结方案"); }
  if (createHash("sha256").update(bytes).digest("hex") !== board.plan_digest || snapshotHash(plan.preparation) !== snapshotHash(proof) || plan.source.song_id !== songId || plan.source.version_id !== prep.version_id || plan.aspect_ratio !== aspect || plan.window.scope !== prep.scope || snapshotHash(mvStoryboardShots(plan)) !== snapshotHash(board.shots)) refuse("页面分镜与本次冻结方案不一致");
  if (production.brief.lip_sync_ratio !== undefined) {
    const frames = plan.window.end_frame - plan.window.start_frame, actual = plan.shots.reduce((n, shot) => n + (shot.lip_drive.track !== "none" ? shot.deliver.end_frame - shot.deliver.start_frame : 0), 0);
    if (Math.abs(actual - Math.round(frames * production.brief.lip_sync_ratio)) > 1) refuse("对口型交付时长未达到本次设定占比");
  }
  const jobs = store.jobs(production.production_id);
  for (const shot of plan.shots) {
    if (production.brief.preflight_policy && (!shot.start_state || !shot.end_state)) refuse(`镜头 ${shot.id} 缺少动作起点与终点`);
    if (!shot.assets || !shot.keyframe.ref) refuse(`镜头 ${shot.id} 缺少实际资产引用`);
    const people = [shot.assets.person, ...(shot.assets.supporting_people ?? [])].filter((person): person is NonNullable<typeof person> => person !== null);
    for (const [kind, ref] of [["scene", shot.assets.scene], ...people.map(person => ["person", person] as const)] as const) {
      if (!ref) continue;
      const asset = prep.assets?.find(asset => asset.asset_id === ref.asset_id && asset.kind === kind), version = asset?.versions.find(version => version.asset_version_id === asset.current_version_id);
      if (!version || version.asset_version_id !== ref.asset_version_id || version.material_id !== ref.material_id || version.sha256 !== ref.sha256) refuse(`镜头 ${shot.id} 使用了未确认的资产版本`);
      const file = runtime.readMaterialV2Bytes(ref.material_id);
      if (createHash("sha256").update(file.bytes).digest("hex") !== ref.sha256 || db.db.prepare("SELECT 1 FROM material_soft_deletes WHERE material_id=?").get(ref.material_id)) refuse(`镜头 ${shot.id} 的资产已删除或变化`);
    }
    if (people.length !== shot.on_screen.length || people.some(person => !shot.on_screen.some(on => on.subject_id === person.asset_id)) || (!people.length && shot.lip_drive.track !== "none")) refuse(`镜头 ${shot.id} 的人物与口型设置不一致`);
    const frame = shot.keyframe.ref;
    const image = runtime.readMaterialV2Bytes(frame.material_id);
    if (createHash("sha256").update(image.bytes).digest("hex") !== frame.sha256) refuse(`镜头 ${shot.id} 的首帧内容与回执不一致`);
    if (!jobs.some(job => job.state === "passed" && snapshotHash(job.intent.assets ?? null) === snapshotHash(shot.assets) && (job.result as { material_id?: string; sha256?: string } | null)?.material_id === frame.material_id && (job.result as { sha256?: string } | null)?.sha256 === frame.sha256)) refuse(`镜头 ${shot.id} 的首帧没有对应的实际资产生成回执`);
  }
}
