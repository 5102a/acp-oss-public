import { useMemo, useState } from "react";
import { resolveSkillWorkflowRoute, resolveWorkflowExecutionBindings, type SkillRouteContext } from "@acp/contract/workflows";
import type { CreativeSkill } from "@acp/contract/agent";
import { UiIcon } from "../../UiIcon.tsx";
import { LOCAL_ROUTING_CATALOG, type RoutingCatalog } from "../../capability-routing.ts";
import { FormSection, CardGrid, Inline, Stack, FormGrid, Alert, Button, Card, Checkbox, Field, IconButton, Input, Section, Select, StatusChip } from "../../design-system/index.ts";
import "../workbench/workspace-parts.css";
import "../../capability-routing.css";

export type SkillRoutingValue = Pick<CreativeSkill, "capability_ids" | "routing_rules" | "routing_status">;
type Rule = CreativeSkill["routing_rules"][number];
const objectiveLabels = { quality: "质量优先", speed: "速度优先", preserve_region: "保留局部区域" };
function WorkflowExecutionPreview({ workflowId, name, catalog }: { workflowId: string; name: string; catalog: RoutingCatalog }): JSX.Element {
  const bindings = catalog.execution_bindings.filter((binding) => binding.workflow_id === workflowId);
  const configuredIds = bindings.filter((binding) => binding.configured && binding.status === "ready").map((binding) => binding.binding_id);
  const previews = bindings.map((binding) => {
    const preview = resolveWorkflowExecutionBindings(workflowId, { backend_id: binding.backend_id, available_binding_ids: configuredIds });
    return { ...binding, readiness: preview.bindings.find((entry) => entry.binding_id === binding.binding_id) };
  });
  return <Section level={4} title={`执行后端 · ${name}`} className="workflow-execution-preview" aria-label="工作流执行后端" divided><Stack>
    <p className="routing-footnote ds-hint">查看当前工作流的执行绑定。后端状态不参与工作流推荐；此处不启用配置或启动生成。</p>
    <CardGrid className="execution-binding-grid">{[
      { id: "local", name: "本地执行", icon: "monitor" as const, bindings: previews.filter((binding) => binding.backend_id !== "runninghub") },
      { id: "runninghub", name: "RunningHub", icon: "cloud" as const, bindings: previews.filter((binding) => binding.backend_id === "runninghub") },
    ].map((backend) => <Card as="article" variant="block" key={backend.id} className="execution-binding-card"><Stack>
      <Inline className="execution-binding-heading"><UiIcon name={backend.icon} size={15} /><strong>{backend.name}</strong></Inline>
      {backend.bindings.length ? backend.bindings.map((binding) => <Stack key={binding.binding_id} className="execution-binding-detail">
        <StatusChip tone={binding.readiness?.ready ? "done" : "neutral"}>{binding.readiness?.ready ? "目录已配置" : binding.status === "unavailable" ? "执行入口待接通" : "执行绑定待配置"}</StatusChip>
        <p className="ds-hint">{binding.readiness?.ready ? binding.reason : (binding.readiness?.reasons ?? [binding.reason]).join("；")}</p>
      </Stack>) : <Stack className="execution-binding-detail"><StatusChip>{backend.id === "runninghub" ? "缺少工作流映射" : "缺少本地执行绑定"}</StatusChip><p className="ds-hint">{backend.id === "runninghub" ? "该工作流尚未配置 RunningHub 工作流与输入输出映射。" : "该工作流尚未配置本地执行入口。"}</p></Stack>}
    </Stack></Card>)}</CardGrid>
    <p className="routing-footnote ds-hint">此处仅显示目录配置声明；实时执行资格请查看绑定证据，并以运行前检查为准。</p>
  </Stack></Section>;
}

export function SkillRoutingEditor({ value, onChange, catalog = LOCAL_ROUTING_CATALOG }: { value: SkillRoutingValue; onChange: (value: SkillRoutingValue) => void; catalog?: RoutingCatalog }): JSX.Element {
  const capabilities = catalog.categories.flatMap((group) => group.capabilities);
  const routable = catalog.implementations.filter(workflow => !workflow.workspace_route);
  const selectedCapabilities = capabilities.filter((capability) => value.capability_ids.includes(capability.capability_id));
  const [context, setContext] = useState<SkillRouteContext>({ capability_id: value.capability_ids[0] ?? "", reference_count: 0, has_mask: false, has_reference_audio: false, unavailable_workflow_ids: [], unavailable_resource_ids: [] });
  const activeCapabilityId = value.capability_ids.includes(context.capability_id) ? context.capability_id : value.capability_ids[0] ?? "";
  const previewContext = { ...context, capability_id: activeCapabilityId };
  const preview = useMemo(() => {
    if (!activeCapabilityId) return null;
    try { return resolveSkillWorkflowRoute(value, previewContext); }
    catch { return { capability_id: activeCapabilityId, routing_status: value.routing_status, candidates: [], selected_workflow_id: null, selection_required: true, errors: ["请输入有效的预览条件，图片数量须为非负整数。"] }; }
  }, [value, context, activeCapabilityId]);
  const recommendation = preview?.candidates.find((candidate) => candidate.eligible && candidate.matched_rule_ids.length);
  const [inspectedWorkflowId, setInspectedWorkflowId] = useState<string | null>(null);
  const executionWorkflow = preview?.candidates.find((candidate) => candidate.workflow_id === inspectedWorkflowId)
    ?? preview?.candidates.find((candidate) => candidate.workflow_id === preview.selected_workflow_id) ?? recommendation;
  const update = (patch: Partial<SkillRoutingValue>) => onChange({ ...value, ...patch, routing_status: "draft" });
  const patchRule = (index: number, patch: Partial<Rule>) => update({ routing_rules: value.routing_rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  const patchWhen = (index: number, patch: Partial<Rule["when"]>) => patchRule(index, { when: { ...value.routing_rules[index]!.when, ...patch } });
  const toggleCapability = (id: string, checked: boolean) => update({ capability_ids: checked ? [...value.capability_ids, id] : value.capability_ids.filter((item) => item !== id), routing_rules: checked ? value.routing_rules : value.routing_rules.filter((rule) => rule.capability_id !== id) });
  const addRule = () => {
    const capabilityId = selectedCapabilities.find(capability => routable.some(workflow => workflow.capability_ids.includes(capability.capability_id)))?.capability_id;
    const workflow = routable.find((item) => item.capability_ids.includes(capabilityId ?? ""));
    if (!capabilityId || !workflow) return;
    update({ routing_rules: [...value.routing_rules, { rule_id: `rule-${Date.now().toString(36)}-${value.routing_rules.length}`, capability_id: capabilityId, workflow_id: workflow.workflow_id, priority: 100, enabled: true, when: {}, reason: "" }] });
  };
  return <Section level={3} title="能力与工作流路由" className="skill-routing-editor" aria-label="Skill 能力与工作流路由"
    actions={<StatusChip tone={value.routing_status === "approved" ? "done" : "decide"}>{value.routing_status === "approved" ? "已确认 · 修改后待选择" : "草案 · 待用户选择"}</StatusChip>}><Stack>
    <p className="routing-footnote ds-hint">选定能力后配置候选实现。条件匹配的规则按优先级从高到低排序，同级按目录稳定排序，也可显式指定实现。保存只产生草案。</p>
    <details className="routing-config-section ws-disclosure"><summary>能力范围 · {selectedCapabilities.length} 项</summary><FormGrid className="routing-capability-picker">{catalog.categories.map((group) => <FormSection key={group.function_id} title={group.name}>{group.capabilities.map((capability) => <Checkbox key={capability.capability_id} label={capability.name} checked={value.capability_ids.includes(capability.capability_id)} onCheckedChange={(event) => toggleCapability(capability.capability_id, event)} />)}</FormSection>)}</FormGrid></details>
    <details className="routing-config-section ws-disclosure"><summary>条件路由规则 · {value.routing_rules.length} 条</summary>
    <Stack className="routing-rule-list">{value.routing_rules.map((rule, index) => {
      const workflows = routable.filter((workflow) => workflow.capability_ids.includes(rule.capability_id));
      return <Card as="article" variant="block" key={rule.rule_id} className={`routing-rule ${rule.enabled ? "" : "is-disabled"}`}><Stack>
        <Inline justify="between" className="routing-rule-heading"><Checkbox label={`规则 ${index + 1}`} checked={rule.enabled} onCheckedChange={(event) => patchRule(index, { enabled: event })} /><IconButton variant="quiet" size="sm" icon="trash" aria-label={`删除规则 ${index + 1}`} onClick={() => update({ routing_rules: value.routing_rules.filter((_, i) => i !== index) })} /></Inline>
        <FormGrid className="routing-fields"><Field label="二级能力"><Select value={rule.capability_id} onValueChange={(event) => { const id = event; patchRule(index, { capability_id: id, workflow_id: routable.find((workflow) => workflow.capability_ids.includes(id))?.workflow_id ?? "" }); }}>{selectedCapabilities.map((capability) => <option key={capability.capability_id} value={capability.capability_id}>{capability.name}</option>)}</Select></Field>
        <Field label="工作流实现"><Select value={rule.workflow_id} onValueChange={(event) => patchRule(index, { workflow_id: event })}>{!workflows.some(workflow => workflow.workflow_id === rule.workflow_id) && <option value={rule.workflow_id}>{rule.workflow_id}（当前路由不支持）</option>}{workflows.map((workflow) => <option key={workflow.workflow_id} value={workflow.workflow_id}>{workflow.name}{workflow.available ? "" : "（待接入）"}</option>)}</Select></Field>
        <Field label="优先级（越大越优先）"><Input type="number" value={rule.priority} onChange={(event) => patchRule(index, { priority: Math.trunc(Number(event.target.value)) })} /></Field>
        <Field label="目标"><Select value={rule.when.objective ?? ""} onValueChange={(event) => patchWhen(index, { objective: (event || undefined) as Rule["when"]["objective"] })}><option value="">不限</option>{Object.entries(objectiveLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</Select></Field>
        <Field label="蒙版"><Select value={rule.when.has_mask === undefined ? "" : String(rule.when.has_mask)} onValueChange={(event) => patchWhen(index, { has_mask: event === "" ? undefined : event === "true" })}><option value="">不限</option><option value="true">需要蒙版</option><option value="false">无蒙版</option></Select></Field>
        <Field label="参考音频"><Select value={rule.when.has_reference_audio === undefined ? "" : String(rule.when.has_reference_audio)} onValueChange={(event) => patchWhen(index, { has_reference_audio: event === "" ? undefined : event === "true" })}><option value="">不限</option><option value="true">需要参考歌曲</option><option value="false">无参考音频</option></Select></Field>
        <Field label="最少参考图"><Input type="number" min="0" value={rule.when.reference_count?.min ?? ""} placeholder="不限" onChange={(event) => patchWhen(index, { reference_count: { ...rule.when.reference_count, min: event.target.value === "" ? undefined : Math.max(0, Math.trunc(Number(event.target.value))) } })} /></Field>
        <Field label="最多参考图"><Input type="number" min="0" value={rule.when.reference_count?.max ?? ""} placeholder="不限" onChange={(event) => patchWhen(index, { reference_count: { ...rule.when.reference_count, max: event.target.value === "" ? undefined : Math.max(0, Math.trunc(Number(event.target.value))) } })} /></Field>
        <Field className="routing-span" label="适用场景（逗号分隔）"><Input defaultValue={(rule.when.scene ?? []).join(", ")} placeholder="例如 character_sheet, clothing_replace" onBlur={(event) => { const scenes = event.target.value.split(/[,，]/).map((item) => item.trim()).filter(Boolean); patchWhen(index, { scene: scenes.length ? scenes : undefined }); }} /></Field>
        <Field className="routing-span" label="排序理由"><Input value={rule.reason} placeholder="说明什么情况下该实现更合适" onChange={(event) => patchRule(index, { reason: event.target.value })} /></Field>
        </FormGrid>
      </Stack></Card>;
    })}</Stack></details>
    <div><Button icon="plus" disabled={!selectedCapabilities.some(capability => routable.some(workflow => workflow.capability_ids.includes(capability.capability_id)))} onClick={addRule}>添加路由规则</Button></div>
    <Section level={4} title="推荐预览" className="routing-preview" aria-label="路由推荐预览" divided><Stack><p className="routing-footnote ds-hint">修改下方任务条件即可预览排序；不会调用模型或启动任务。</p>
      <FormGrid className="routing-fields"><Field label="二级能力"><Select value={activeCapabilityId} onValueChange={(event) => setContext({ ...context, capability_id: event })}><option value="">请选择能力</option>{selectedCapabilities.map((capability) => <option key={capability.capability_id} value={capability.capability_id}>{capability.name}</option>)}</Select></Field>
      <Field label="目标"><Select value={context.objective ?? ""} onValueChange={(event) => setContext({ ...context, objective: (event || undefined) as SkillRouteContext["objective"] })}><option value="">不限</option>{Object.entries(objectiveLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</Select></Field>
      <Field label="已引用图片总数（含源图/首帧）"><Input type="number" min="0" value={context.reference_count} onChange={(event) => setContext({ ...context, reference_count: Math.max(0, Math.trunc(Number(event.target.value))) })} /></Field>
      <Field label="场景"><Input value={context.scene ?? ""} placeholder="场景标识" onChange={(event) => setContext({ ...context, scene: event.target.value || undefined })} /></Field>
      <Checkbox className="routing-checkbox" label="带蒙版" checked={context.has_mask} onCheckedChange={(event) => setContext({ ...context, has_mask: event })} />
      <Checkbox className="routing-checkbox" label="带参考歌曲音频" checked={context.has_reference_audio} onCheckedChange={(event) => setContext({ ...context, has_reference_audio: event })} />
      </FormGrid>
      {preview ? <>
        <Alert tone="warn">{preview.selection_required ? "待用户选择并确认路由方案" : "当前规则已确认"} · {recommendation ? `建议工作流：${recommendation.name}` : "当前条件暂无匹配建议"}</Alert>
        {preview.errors.map((error, index) => <Alert tone="warn" key={index}>{error}</Alert>)}
        <ol className="routing-candidates">{preview.candidates.map((candidate) => <Card as="li" variant="row" key={candidate.workflow_id} className={candidate.eligible ? "" : "is-blocked"}><Stack>
          <Inline justify="between"><strong>{candidate.name}</strong><span className="ds-hint">优先级 {candidate.priority} · {candidate.eligible ? candidate.matched_rule_ids.length ? "任务条件匹配" : "无规则匹配" : "输入条件不满足"}</span></Inline>
          {candidate.reasons.map((reason, index) => <p className="ds-hint" key={index}>{reason}</p>)}
          {candidate.blockers.map((blocker, index) => <Alert tone="warn" key={index}>{blocker}</Alert>)}
          <Button size="sm" icon="settings" aria-pressed={executionWorkflow?.workflow_id === candidate.workflow_id} variant={executionWorkflow?.workflow_id === candidate.workflow_id ? "ivory" : "default"} onClick={() => setInspectedWorkflowId(candidate.workflow_id)}>查看执行后端</Button>
        </Stack></Card>)}</ol>
        {!preview.candidates.length && <p className="routing-footnote ds-hint">该能力尚未配置候选规则。</p>}
        {executionWorkflow && <WorkflowExecutionPreview workflowId={executionWorkflow.workflow_id} name={executionWorkflow.name} catalog={catalog} />}
      </> : <p className="routing-footnote ds-hint">选择至少一个二级能力以预览。</p>}
    </Stack></Section>
  </Stack></Section>;
}
