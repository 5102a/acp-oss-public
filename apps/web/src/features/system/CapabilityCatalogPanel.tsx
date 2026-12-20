import { useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { LOCAL_ROUTING_CATALOG, type RoutingCatalog } from "../../capability-routing.ts";
import { Stack, ContentCard, CardGrid, Alert, DetailDisclosure, Section, StatusChip, Tabs } from "../../design-system/index.ts";
import "../workbench/workspace-parts.css";
import "../../capability-routing.css";

const executionLabels = { pipeline: "生成流程", workflow_template: "工作流模板", node_executor: "节点功能", recipe: "组合流程", skill_orchestration: "Skill 组合编排" };

export function CapabilityCatalogPanel({ catalog = LOCAL_ROUTING_CATALOG, error }: { catalog?: RoutingCatalog; error?: string | null }): JSX.Element {
  const [selectedFunction, setSelectedFunction] = useState(catalog.categories[0]?.function_id ?? "");
  const categories = catalog.categories.map(group => ({ ...group, capabilities: group.capabilities.filter(capability => capability.capability_id !== 'drama.production') })).filter(group => group.capabilities.length > 0);
  const selected = categories.find((group) => group.function_id === selectedFunction) ?? categories[0];
  const paused = catalog.categories.flatMap(group => group.capabilities).filter(capability => capability.capability_id === 'drama.production');
  const renderCapability = (capability: RoutingCatalog['categories'][number]['capabilities'][number], includePaused = false) => {
    const implementations = catalog.implementations.filter(workflow => workflow.capability_ids.includes(capability.capability_id) && (includePaused || workflow.workflow_id !== 'comfy-drama-studio'));
    return <ContentCard className="capability-card" key={capability.capability_id} data-capability-id={capability.capability_id} title={<>{capability.name}</>} summary={<p className="ds-hint">{capability.description}</p>} actions={<DetailDisclosure label={`查看 ${implementations.length} 项工作流实现`} title={`${capability.name} · 工作流实现`}><div className="capability-implementations">{implementations.length ? implementations.map((workflow) => <div key={workflow.workflow_id} data-workflow-id={workflow.workflow_id} title={workflow.description}><UiIcon name="workflow" size={14} /><span><strong>{workflow.name}</strong><small className="ds-hint">{executionLabels[workflow.execution_type]}{workflow.support_status === "alias" ? " · 共用实现目录" : workflow.shared_implementation_id ? " · 复用实现" : ""}</small>{workflow.description && <small className="ds-hint">{workflow.description}</small>}</span><StatusChip tone={workflow.available ? "done" : "neutral"}>{workflow.available ? workflow.support_status === "alias" ? "目录别名" : "已登记" : "待实现"}</StatusChip></div>) : <p className="ds-hint">暂无已登记实现</p>}</div></DetailDisclosure>} />;
  };
  return <Section title="功能与能力目录" description="先看二级能力，再比较工作流实现。优先级在各 Skill 中配置。" className="capability-catalog" aria-label="功能与二级能力" actions={<StatusChip tone="decide">推荐方案待选择</StatusChip>}><Stack>
    {error && <Alert tone="warn">{error}；当前显示内置功能目录。</Alert>}
    <Tabs aria-label="一级功能" className="capability-tabs" value={selected?.function_id ?? ""} onChange={setSelectedFunction} items={categories.map((group) => ({ value: group.function_id, label: group.name }))} />
    <CardGrid className="capability-grid">{selected?.capabilities.map(capability => renderCapability(capability))}</CardGrid>
    {paused.length > 0 && <details className="capability-paused ws-disclosure"><summary>漫剧 / 短剧</summary><Stack><p className="ds-hint">漫剧与短剧的能力与已有实现；制作请到「漫剧与 MV」页面。</p><CardGrid className="capability-grid">{paused.map(capability => renderCapability(capability, true))}</CardGrid></Stack></details>}
    <p className="routing-footnote ds-hint">工作流表示功能实现。本地与 RunningHub 是执行后端，绑定是否就绪在工作流建议之后单独展示，不改变工作流优先级。</p>
  </Stack></Section>;
}
