import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MVDirectionPlanV2, PlatformError } from "@acp/contract";
import type { SqliteAutopilotStore } from "../../autopilot/store.ts";

/** Resolve the singer from the Runtime's storyboard, never the caller's concatenated cast description. */
export function mvPerformerSource(db: DatabaseSync, projectId: string, songId: string, paidShotId: string, preparations?: Pick<SqliteAutopilotStore, "mvPreparation">) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mv_storyboards'").get()) return null;
  const scope = /^(9x16|16x9)\.(.+)$/.exec(paidShotId);
  const row = db.prepare("SELECT summary_json,plan_digest,aspect FROM mv_storyboards WHERE song_id=? AND json_extract(summary_json,'$.mv_project_id')=? ORDER BY created_at DESC LIMIT 1").get(songId, projectId) as { summary_json: string; plan_digest: string; aspect: string } | undefined;
  if (!row) return null;
  const summary = JSON.parse(row.summary_json) as { preparation?: unknown; mv_project_id: string; run_root: string; plan_version: number };
  if (!summary.preparation) return null;
  const refuse = (message: string): never => { throw new PlatformError("VALIDATION_FAILED", message, "重新核对本次已确认人物、实际主唱和分镜；未提交生成。", 422); };
  if (!scope || row.aspect !== (scope[1] === "9x16" ? "9:16" : "16:9")) return refuse("演唱任务须绑定当前分镜的画幅与镜号");
  if (summary.mv_project_id !== projectId) refuse("演唱任务不属于当前分镜项目");
  const bytes = readFileSync(join(summary.run_root, "plan", `plan-v${summary.plan_version}.json`));
  if (createHash("sha256").update(bytes).digest("hex") !== row.plan_digest) refuse("演唱任务的冻结方案内容已变化");
  const plan = MVDirectionPlanV2.parse(JSON.parse(bytes.toString("utf8"))), shot = plan.shots.find(shot => shot.id === scope[2]);
  if (plan.source.song_id !== songId || !shot || shot.performance !== "sing") return refuse("实际原音演唱任务与冻结镜头不一致");
  const subjectId = shot.singing_subject_id ?? (shot.on_screen.length === 1 ? shot.on_screen[0]?.subject_id : undefined);
  const person = plan.identity_pack.find(person => person.subject_id === subjectId), reference = person?.references[0];
  if (!person || !reference || !shot.assets?.person || shot.assets.person.asset_id !== subjectId || reference.sha256 !== shot.assets.person.sha256 || reference.material_id !== shot.assets.person.material_id) return refuse("实际主唱未绑定本镜已确认主角的身份参考");
  const proof = plan.preparation;
  if (!proof) return refuse("冻结方案缺少制作身份绑定");
  const prep = preparations?.mvPreparation(proof.production_id);
  const asset = prep?.assets?.find(asset => asset.asset_id === subjectId && asset.kind === "person"), version = asset?.versions.find(version => version.asset_version_id === asset.current_version_id);
  if (!prep?.confirmed || !prep.assets_confirmed || prep.assets_digest !== proof.assets_digest || prep.outline_version_id !== proof.outline_version_id || version?.asset_version_id !== shot.assets.person.asset_version_id || version.material_id !== reference.material_id || version.sha256 !== reference.sha256) return refuse("主唱人物或上游确认已变化，旧分镜不能继续生成");
  return { subject_id: subjectId!, description: asset!.description, reference, plan_digest: row.plan_digest };
}
