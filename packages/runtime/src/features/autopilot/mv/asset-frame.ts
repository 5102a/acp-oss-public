import { createHash } from "node:crypto";
import { readFileSync } from 'node:fs';
import { PlatformError, type MvShotAssets, type GraphNode } from "@acp/contract";
import type { MvPreparation } from "@acp/contract/autopilot";
import { sopStageWorkflowResources } from "@acp/adapter-comfyui";
import type { RuntimeService } from "../../../store.ts";
import { GraphService } from "../../../graph-service.ts";
import type { GraphJobService } from "../../../graph-job-service.ts";
import { WorkflowService } from "../../../workflows/workflow-service.ts";
import { InlineCapabilityService } from "../../../workflows/inline-capability-service.ts";
import { findCapabilityBinding, sopStageInlineBindingId } from "../../../execution/capability-inline-graphs.ts";
import { isSopStageTemplate, sopStageInlineNode } from "../../../sop/sop-stage-inline.ts";
import { probeImageDimensions } from "../../../media/image-dimensions.ts";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import type { ImageWorkspaceService } from "../../image/workspace-service.ts";
import type { ExecutorContext } from "../types.ts";

function fail(message: string): never { throw new PlatformError("MV_ASSET_REFERENCE_INVALID", message, "重新查看并确认本次人物与场景。", 409); }
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function prepareAssetFrame(input: {
  runtime: RuntimeService; images: ImageWorkspaceService; jobs: GraphJobService; projectId: string; key: string; prompt: string; seed: number; aspect: "9:16" | "16:9";
  assets: MvShotAssets; assets_digest: string; preparation: MvPreparation | null; context: ExecutorContext;
  capabilities?: Pick<InlineCapabilityService, "status">;
}): Promise<{ node_id: string }> {
  const { runtime, projectId, assets, preparation, context } = input, store = runtime.getStore();
  const people = [assets.person, ...(assets.supporting_people ?? [])].filter((person): person is NonNullable<typeof person> => person !== null);
  if (people.length > 3 || new Set(people.map(person => person.asset_id)).size !== people.length || (!assets.person && people.length)) fail("同镜最多三人，主角与配角不可重复");
  const stage = people.length === 3 ? "sop-s1-four-ref" : "sop-s1-three-ref";
  if (!preparation?.assets_confirmed || preparation.assets_digest !== input.assets_digest) fail("人物与场景确认已变化");
  if (preparation.preflight_policy && (!preparation.outline_review || !preparation.assets_review)) fail("缺少大纲或实际资产图的前置验收记录");
  for (const [kind, ref] of [["scene", assets.scene], ...people.map(person => ["person", person] as const)] as const) {
    if (!ref) continue;
    const asset = preparation.assets?.find(asset => asset.asset_id === ref.asset_id && asset.kind === kind), version = asset?.versions.find(version => version.asset_version_id === asset.current_version_id);
    if (!version || version.asset_version_id !== ref.asset_version_id || version.material_id !== ref.material_id || version.sha256 !== ref.sha256) fail("镜头引用不属于本次已确认的资产版本");
    const material = runtime.getMaterialV2(ref.material_id), bytes = runtime.readMaterialV2Bytes(ref.material_id);
    if (material.type_id !== "image" || material.sha256 !== ref.sha256 || sha(bytes.bytes) !== ref.sha256 || store.db.prepare("SELECT 1 FROM material_soft_deletes WHERE material_id=?").get(ref.material_id)) fail("参考图已删除或内容发生变化");
  }
  const graph = new GraphService(store), workflows = new WorkflowService(store);
  const nodeId = `image_${snapshotHash(input.key).slice(0, 24)}`;
  if (assets.person && graph.getGraph(projectId).nodes.some(node => node.id === nodeId)) return { node_id: nodeId };
  const copy = (ref: MvShotAssets["scene"]): string => {
    const existing = store.db.prepare("SELECT material_id FROM materials_v2 WHERE project_id=? AND sha256=? AND json_valid(metadata_json) AND json_extract(metadata_json,'$.migrated_from_material_id')=? ORDER BY created_at LIMIT 1").get(projectId, ref.sha256, ref.material_id);
    return existing ? String(existing.material_id) : runtime.cloneMaterialV2(ref.material_id, projectId).material_id;
  };
  const sceneId = copy(assets.scene);
  if (!assets.person) {
    const ready = new Set((await input.images.catalog()).bindings.filter(binding => binding.ready && binding.region !== "local").map(binding => binding.binding_id));
    const binding = input.images.configuredBindings().filter(binding => ready.has(binding.binding_id)).sort((a, b) => Number(b.region === "international") - Number(a.region === "international"))
      .find(binding => binding.mode === "edit" && binding.logical_workflow_id === "qwen_edit_basic" && binding.qualification.external_task_id !== null);
    if (!binding) fail("没有已核验的千问场景编辑绑定");
    const file = runtime.readMaterialV2Bytes(sceneId), dims = probeImageDimensions(file.bytes, file.mime, assets.scene.sha256), ratio = input.aspect === "9:16" ? 9 / 16 : 16 / 9;
    const width = Math.max(1, Math.min(dims.width, Math.floor(dims.height * ratio))), height = Math.max(1, Math.min(dims.height, Math.floor(dims.width / ratio)));
    const crop = { mode: "crop", x: Math.floor((dims.width - width) / 2), y: Math.floor((dims.height - height) / 2), width, height };
    const nodeId = `mv_scene_${snapshotHash({ ref: assets.scene, aspect: input.aspect }).slice(0, 24)}`;
    if (!graph.getGraph(projectId).nodes.some(node => node.id === nodeId)) {
      graph.applyGraphPatch(projectId, { base_revision: graph.getGraph(projectId).revision, ops: [
        { op: "add_node", node: { id: `${nodeId}_source`, kind: "material", material_id: sceneId, title: "已确认场景", params: { type_id: "material.image", mode: "import" }, ports: [{ name: "image", kind: "material.image", direction: "out", required: false }] } },
        { op: "add_node", node: { id: nodeId, kind: "tool", title: "场景按MV画幅裁切", params: { type_id: "tool.image.crop_resize", ...crop }, ports: [{ name: "image", kind: "material.image", direction: "in", required: true }, { name: "image", kind: "material.image", direction: "out", required: false }] } },
        { op: "add_edge", edge: { id: `${nodeId}_input`, from_node: `${nodeId}_source`, from_port: "image", to_node: nodeId, to_port: "image" } },
      ] });
    }
    let job = await input.jobs.submit(projectId, nodeId, `mv-scene-crop:${nodeId}`);
    const deadline = Date.now() + 120_000;
    while (["queued", "running", "reconciling"].includes(job.status) && !context.signal.aborted && Date.now() < deadline) {
      await new Promise(done => setTimeout(done, 250)); context.heartbeat(); job = input.jobs.get(job.job_id);
    }
    if (job.status !== "succeeded" || !job.outputs.image) fail(`场景裁切未成功：${job.error?.message ?? job.status}`);
    return input.images.prepare(projectId, { binding_id: binding.binding_id, prompt: `以参考照片中的同一场景为依据，将相机移动到下述分镜描述的机位，并按该景别重新构图。输出的画面中心、取景范围与观察方向按分镜描述执行；参考照片提供空间布局、建筑材质和灯光，不限定原机位。生成单幅连续的空场景照片。分镜描述：${input.prompt}`, aspect: input.aspect, source_material_id: job.outputs.image, idempotency_key: `${input.key}:prepare`, ...(binding.seed_port ? { seed: input.seed } : {}) });
  }
  const capabilities = input.capabilities ?? new InlineCapabilityService(runtime);
  let route: Awaited<ReturnType<InlineCapabilityService["status"]>> | null = null;
  for (const site of ["international", "cn"] as const) {
    const def = findCapabilityBinding({ kind: "sop_stage", binding_id: sopStageInlineBindingId(stage, site) })!;
    const entry = await capabilities.status(def);
    if (entry.ready && entry.state === "qualified") { route = entry; break; }
  }
  if (!route) fail(`人物与场景${people.length === 3 ? "四" : "三"}参考工作流尚未通过资格验证`);
  const resources = sopStageWorkflowResources(stage);
  const existing = workflows.listWorkflows(projectId).workflows.map(item => workflows.getWorkflow(projectId, item.workflow_id)).find(workflow => isSopStageTemplate(stage, workflow));
  const workflow = existing ?? workflows.getWorkflow(projectId, workflows.createWorkflow(projectId, { name: "MV人物与场景合成", doc: resources.doc, io_schema: resources.io_schema as never }).workflow_id);
  const prompt = `生成一张连续完整的电影镜头首图，不分格、不写文字。<image1>提供主角身份，保持脸、服装和外形；${people.length > 1 ? "<image2>提供第一配角身份；" : "<image2>重复场景参考，不增加人物；"}<image3>提供已确认场景的空间布局、材质与光线；${people.length === 3 ? "<image4>提供第二配角身份；" : ""}按分镜描述安排位置、视线和起始动作，恰好出现${people.length}个不同人物，不互换身份。${input.prompt}`;
  const enhancement = await runtime.enhanceModelPrompt(projectId, `mv-frame:${nodeId}`, prompt, {
    point: 'mv.keyframe', binding_id: route.binding_id, model: 'Qwen-Image-2.1', identity: snapshotHash({ stage, resources, route }), max_length: 12000,
    context: { aspect: input.aspect, assets, on_screen_count: people.length },
    rules: readFileSync(new URL('../../../../../../.agents/skills/prompt-enhancement/references/qwen-edit.md', import.meta.url), 'utf8')
      + '\n本点位输出分镜首帧的单段编辑指令。严格保留实际 image 图号职责、人物数量及主配角身份、场景结构和起始姿态；只表现同一瞬间，不加入终态、额外人物、灰底角色卡或分屏拼贴。',
  });
  if (context.signal.aborted) fail('首帧准备已取消，未提交生成');
  for (const ref of [assets.scene, ...people]) {
    if (runtime.getMaterialV2(ref.material_id).sha256 !== ref.sha256 || sha(runtime.readMaterialV2Bytes(ref.material_id).bytes) !== ref.sha256
      || store.db.prepare('SELECT 1 FROM material_soft_deletes WHERE material_id=?').get(ref.material_id)) fail('增强期间参考图已删除或版本发生变化');
  }
  const generationPrompt = enhancement?.prompt ?? prompt;
  const built = sopStageInlineNode({ id: nodeId, title: "MV分镜图与视频首帧", stage, site: route.site as "international" | "cn", entry: route as never, mode: "qualified", workflow: workflow as never,
    instance_overrides: { prompt: generationPrompt, seed: input.seed, aspect_ratio: input.aspect === "9:16" ? "9:16 (Portrait Widescreen)" : "16:9 (Widescreen)", megapixels: 2 } });
  const node: GraphNode = { ...built.node, params: { ...built.node.params, type_id: "workflow.new", paid_image_project: projectId, workbench_candidate: true, workbench_prompt: generationPrompt,
    ...(enhancement ? { workbench_original_prompt: prompt, workbench_prompt_enhancement_id: enhancement.enhancement_id } : {}), mv_asset_references: assets, ...(runtime.isDebugProject(projectId) ? { output_purpose: "debug" } : {}) } };
  if (!graph.getGraph(projectId).nodes.some(existing => existing.id === nodeId)) {
    const roles = [{ port: "character_a", ref: assets.person }, { port: "character_b", ref: people[1] ?? assets.scene }, { port: "scene", ref: assets.scene }, ...(people[2] ? [{ port: "character_c", ref: people[2] }] : [])];
    graph.applyGraphPatch(projectId, { base_revision: graph.getGraph(projectId).revision, ops: [
      ...roles.map(role => ({ op: "add_node" as const, node: { id: `${nodeId}_${role.port}`, kind: "material" as const, title: role.ref.asset_id === assets.scene.asset_id ? "已确认场景" : "已确认人物", material_id: role.ref.asset_id === assets.scene.asset_id ? sceneId : copy(role.ref), params: { type_id: "material.image", mode: "import" }, ports: [{ name: "image", kind: "material.image" as const, direction: "out" as const, required: false }] } })),
      { op: "add_node", node },
      ...roles.map(role => ({ op: "add_edge" as const, edge: { id: `${nodeId}_${role.port}_input`, from_node: `${nodeId}_${role.port}`, from_port: "image", to_node: nodeId, to_port: role.port } })),
    ] });
  }
  return { node_id: nodeId };
}
