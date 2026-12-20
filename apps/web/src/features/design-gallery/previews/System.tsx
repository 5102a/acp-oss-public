import React, { useState } from "react";
import type { BackendsHealth } from "../../../api.ts";
import type { RunningHubBalance, RunningHubUsage } from "@acp/contract/system";
import { resolveWorkspaceBindingAssociation, type ExecutionBindingEvidenceList } from "@acp/contract/workflows";
import type { HomeSection } from "../../../app-route.ts";
import { LOCAL_ROUTING_CATALOG } from "../../../capability-routing.ts";
import { BackendsHealthReadout } from "../../system/BackendsHealthBadge.tsx";
import { BalanceReadout } from "../../system/BalancePill.tsx";
import { RunningHubUsageView } from "../../system/RunningHubUsageDrawer.tsx";
import { CapabilityCatalogPanel } from "../../system/CapabilityCatalogPanel.tsx";
import { BindingEvidenceView } from "../../system/ExecutionBindingEvidencePanel.tsx";
import { WorkbenchNavigation } from "../../navigation/WorkbenchNavigation.tsx";
import { SkillRoutingEditor, type SkillRoutingValue } from "../../chat/SkillRoutingEditor.tsx";
import type { PreviewProps } from "../business-model.ts";
import { EXAMPLE_AT, LONG_TEXT, PreviewCase, usePreviewAction } from "./PreviewCase.tsx";
import "../../../home.css";
import "../../../home-surface.css";

export default function SystemPreview({ module, state }: PreviewProps): JSX.Element {
  const { action, feedback } = usePreviewAction(), [section, setSection] = useState<HomeSection>("design");
  const [routing, setRouting] = useState<SkillRoutingValue>({ capability_ids: [LOCAL_ROUTING_CATALOG.categories[0]!.capabilities[0]!.capability_id], routing_rules: [], routing_status: "draft" });
  const health: BackendsHealth = { ok: state !== "error", local_gpu_enabled: true, localGpu: { ok: state !== "error", device: "示例 GPU", vram_total: 24000, vram_free: 16000, h3_enabled: true }, runninghub: { enabled: true, ok: state !== "error", remain_coins: 1200, remain_money: "0.00" } };
  const balance: RunningHubBalance = { schema: "acp-runninghub-balance-v1", observed_at: EXAMPLE_AT, sites: [{ region: "cn", site: "runninghub.cn", configured: true, ok: state !== "error", remain_coins: 0, remain_money: "0", remain_points: 8800, running_tasks: 0, stale: false, fetched_at: EXAMPLE_AT, error: null }] };
  const usage: RunningHubUsage = { schema: "acp-runninghub-usage-v1", observed_at: EXAMPLE_AT, window_days: 30,
    rate_card: { current: { id: "gallery", effective_from: EXAMPLE_AT, coins_per_second: { lite: 0.13, default: 0.73, plus: 0.97, ultra: 1.94 }, rounding: "ceil", source: "本地展示数据，不是实际报价" }, previous: [] },
    rate_check: { status: state === "error" ? "drift" : "matches", rows: [], note: state === "long" ? LONG_TEXT : "本地费率示例；真实费用以业务回执为准。" },
    totals: [{ site: "cn", tasks: 12, run_seconds: 3600, coins: 120, tasks_charged_elsewhere: 2, coins_at_current_rates: null }],
    by_tier: [{ site: "cn", tier: "default", tasks: 12, run_seconds: 3600, coins: 120, tasks_charged_elsewhere: 2, coins_at_current_rates: null }],
    by_purpose: [{ purpose: "image", label: "图片", tasks: 12, run_seconds: 3600, coins: 120, tasks_charged_elsewhere: 2, coins_at_current_rates: null }], by_epoch: [],
    tiers: [{ priority: 1, tier: "default", label: "标准 24G", vram_gb: 24, coins_per_second: 0.73, coins_per_hour: 2628, relative_to_default: 1, previous_coins_per_second: null, note: "仅供布局检查" }], efficiency_tolerance: 0.1, workloads: [], notes: ["缺少费用的记录不记为免费。"] };
  const evidence: ExecutionBindingEvidenceList = { schema: "acp-execution-binding-evidence-v1", read_at: EXAMPLE_AT, notice: "此处为本地示例：目录声明、执行核验与历史回执分开呈现。",
    sources: [{ source: "workbench_video", state: "ok", binding_count: 1, error: null, note: null }],
    bindings: [{ evidence_id: "workbench_video:gallery", source: "workbench_video", binding_id: "gallery-binding", route: "video_text", title: state === "long" ? LONG_TEXT : "示例视频执行绑定", backend_id: "runninghub", region: "cn", cloud_workflow_id: "gallery-workflow", definition_sha256: null,
      association: resolveWorkspaceBindingAssociation("video_text", null), static_catalog: null, listing: { ready: false, reason: "当前节点未核验" }, node_check: { state: "not_verified", detail: "这是组件库示例，不代表实际执行资格" },
      qualification: { state: "empty", external_task_id: null, observed_at: null, in_this_database: null, provider_state: null },
      observed: { state: "tracked", reason: "示例历史", exact: { succeeded: 0, failed: 0, other: 0, latest_success: null, latest_failure: null }, same_cloud_workflow_unattributed: { succeeded: 0, failed: 0, other: 0, latest_success_task_id: null, latest_failure_task_id: null } } }], };
  if (module === "navigation") return <><PreviewCase title="工作台导航与当前项" components="WorkbenchNavigation"><div className="biz-preview-nav"><WorkbenchNavigation aria-label="组件库导航" section={section} onNavigate={value => { setSection(value); action(); }} brand="ACP 导航示例" /></div></PreviewCase>{feedback}</>;
  if (module === "chat") return <PreviewCase title="技能能力与路由规则编辑" components="SkillRoutingEditor, WorkflowExecutionPreview"><SkillRoutingEditor value={routing} onChange={setRouting} catalog={LOCAL_ROUTING_CATALOG} /></PreviewCase>;
  return <>
    <PreviewCase title="后端状态与额度" components="BackendsHealthReadout, BalanceReadout"><div className="biz-preview-stack"><BackendsHealthReadout backends={state === "busy" ? null : health} healthError={state === "error"} /><BalanceReadout balance={state === "busy" ? null : balance} error={state === "error"} onUsage={action} /></div></PreviewCase>
    <PreviewCase title="用量、费用与档位" components="RunningHubUsageView, UsageCells"><RunningHubUsageView usage={usage} /></PreviewCase>
    <PreviewCase title="能力目录与执行绑定证据" components="CapabilityCatalogPanel, BindingEvidenceView"><div className="biz-preview-stack"><CapabilityCatalogPanel catalog={LOCAL_ROUTING_CATALOG} error={state === "error" ? "实时目录暂不可用，当前展示本地目录" : undefined} /><BindingEvidenceView value={evidence} /></div></PreviewCase>
    {feedback}
  </>;
}
