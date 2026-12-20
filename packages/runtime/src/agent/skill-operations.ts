import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLATFORM_OPERATIONS, WORKFLOW_IMPLEMENTATIONS, SingingPlan, SkillOperationLinks, type CreativeSkill } from "@acp/contract";
import { SONG_FINALIZATION_GATED_RECIPES } from "../tasks/production-plan-service.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const guidance = new Set(["human-presence", "humanizer", "h3-prompt-writing", "reference-video-remix", "mv-storyboard-director"]);
const orchestration = new Set(["music-production", "digital-human-singing", "comfy-drama-studio", "dance-motion-transfer", "asset-forge"]);

/** Links only: execution and every authorization check remain in the existing operation. */
export function getSkillOperationLinks(skill: CreativeSkill): SkillOperationLinks {
  // A custom copy (copy_of) is linked like the built-in it was copied from.
  const base = skill.copy_of ?? skill.skill_id;
  const known = new Map(PLATFORM_OPERATIONS.map(operation => [operation.operation_id, operation]));
  const registered = (ids: readonly string[]) => ids.filter(id => known.has(id));
  const capabilities = skill.capability_ids.map(capability_id => {
    const implementations = WORKFLOW_IMPLEMENTATIONS.filter(item => item.capability_ids.includes(capability_id));
    let requested = ["graph.job-submit"];
    let state: "mapped" | "partial" | "guidance" | "unmapped" = "mapped";
    let reason = "在已有项目节点和固定输入上提交 GraphJob；仍须通过节点契约、绑定资格、预算与授权检查。";
    if (guidance.has(base)) {
      requested = ["skills.instructions", "agent.step"];
      state = "guidance";
      reason = "本入口提供创作规范或媒体分析方法；读取规范不执行生成，也不代表用户验收。";
    } else if (capability_id === "delivery.publish") requested = ["distribution.start", "distribution.get"];
    else if (capability_id === "material.import") requested = ["materials.import"];
    else if (capability_id === "video.motion_transfer") {
      requested = ["video.motion-prepare", "graph.job-submit"];
      state = "partial";
      reason = "动作入口须引用已有受控 SOP 的精确 run_id、revision 和输入摘要；RGB、深度、骨骼的资格分别核验，不能从旧 ref/char 参数新建运行。";
    }
    else if (capability_id === "video.digital_human_singing") {
      requested = ["advanced-creation.prepare-singing-execution", "production-plan.get", "production-plan.review", "production-plan.advance"];
      reason = "从冻结原曲与已核验模板编译原 ProductionPlan，逐镜执行仍须通过审核、工作流资格与原音门禁。";
    } else if (capability_id === "drama.production") {
      requested = ["sop.prepare", "sop.create", "sop.get", "sop.check-entry", "sop.start", "sop.execute", "sop.validate", "sop.review", "sop.cross-review", "sop.advance", "sop.execution-get", "sop.execution-observe", "sop.execution-reconcile"];
      reason = "沿现有 DramaSopRun 和阶段执行桥准备、准入、执行、审看与对账；执行仍须通过原阶段门禁及授权。";
    }
    else if (capability_id === "audio.music_production" || capability_id === "audio.music") requested = ["music.bindings", "music.simple-prepare", "graph.job-submit", "music.simple-complete"];
    else if (capability_id === "timeline.assembly") requested = ["video.timeline.prepare", "video.timeline.export"];
    else if (capability_id === "gate.review") requested = ["production-plan.review"];
    else if (capability_id.startsWith("agent.") || capability_id === "text.compose") requested = ["agent.step", "graph.job-submit"];
    else if (["image.text_to_image", "image.image_to_image", "image.character_sheet", "image.asset_design", "regular_edit"].includes(capability_id)) requested = ["image.prepare", "graph.job-submit"];
    else if (["video.reference_to_video", "video.text_to_video"].includes(capability_id)) requested = ["video.prepare", "graph.job-submit"];
    const operation_ids = registered(requested);
    const missing = requested.filter(id => !known.has(id));
    if (!implementations.length) {
      state = "unmapped";
      reason = "当前能力没有已登记的逻辑实现；不根据 Skill 名称授予执行入口。";
      operation_ids.length = 0;
    } else if (missing.length && state !== "guidance") {
      state = operation_ids.length ? "partial" : "unmapped";
      reason = `尚未登记完整受控入口：${missing.join("、")}；已有操作不能替代缺少的准备或领域门禁。`;
    }
    return { capability_id, implementations, operation_ids, missing_operation_ids: missing, state, reason };
  });
  const recipe = (recipe_id: string, kind: "fixed_recipe" | "plan_builder", source_ref: string, operations: string[]): SkillOperationLinks["recipes"][number] => {
    const operation_ids = registered(operations), missing_operation_ids = operations.filter(id => !known.has(id));
    return { recipe_id, kind, source_ref,
      source_sha256: createHash("sha256").update(readFileSync(resolve(root, source_ref))).digest("hex"),
      operation_ids, missing_operation_ids,
      state: missing_operation_ids.length ? operation_ids.length ? "partial" : "unmapped" : "mapped",
      reason: missing_operation_ids.length ? `配方已有权威定义，但操作尚未完整登记：${missing_operation_ids.join("、")}`
        : "引用已有配方定义与执行服务；计划、审核与实际任务仍各自保存，不声明媒体验收通过。",
    };
  };
  const recipes: SkillOperationLinks["recipes"] = [];
  if (["music-production", "music-generation"].includes(base)) {
    for (const id of SONG_FINALIZATION_GATED_RECIPES) recipes.push(recipe(id, "plan_builder", "packages/runtime/src/tasks/production-plan-service.ts", ["production-plan.create", "production-plan.get", "production-plan.review", "production-plan.advance"]));
  }
  // The reference compiler (RECIPE in reference-workbench.ts) builds the original ProductionPlan; capabilities stay as declared.
  if (base === "reference-video-remix") recipes.push(recipe("reference-video-remix@1", "plan_builder", "packages/runtime/src/features/video/recipes/reference-workbench.ts", ["advanced-creation.prepare-reference-execution", "production-plan.get", "production-plan.review", "production-plan.advance"]));
  if (base === "digital-human-singing") recipes.push(recipe(SingingPlan.shape.recipe_id.value, "plan_builder", "packages/runtime/src/features/video/recipes/singing-plan.ts", ["advanced-creation.prepare-singing-execution", "production-plan.get", "production-plan.review", "production-plan.advance"]));
  const ids = new Set(["skills.instructions", ...capabilities.flatMap(item => item.operation_ids), ...recipes.flatMap(item => item.operation_ids)]);
  return SkillOperationLinks.parse({
    skill_id: skill.skill_id, enabled: skill.enabled,
    entry_kind: guidance.has(base) ? "guidance" : orchestration.has(base) ? "orchestration" : "execution",
    capabilities, recipes, operations: PLATFORM_OPERATIONS.filter(operation => ids.has(operation.operation_id)), qualification: "not_evaluated",
  });
}
