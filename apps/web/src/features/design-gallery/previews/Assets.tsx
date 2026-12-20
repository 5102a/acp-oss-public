import React, { useState } from "react";
import type { Project } from "../../../api.ts";
import type { ProjectPurgePlan } from "@acp/contract/projects";
import type { SingerView } from "@acp/contract/assets";
import { Button, CopyText, Menu } from "../../../design-system/index.ts";
import { StylePresetForm } from "../../assets/StylePresetForm.tsx";
import { blankDefinition, checkDraft } from "../../assets/style-library-model.ts";
import { SingerTile } from "../../singers/SingersPage.tsx";
import { SkillCard } from "../../skills/SkillCard.tsx";
import { newSkillDraft } from "../../skills/skills-panel-model.ts";
import { PromptAssetCard } from "../../prompts/PromptAssetCard.tsx";
import { ProjectDeleteDialog } from "../../projects/ProjectDeleteDialog.tsx";
import { ProjectPurgeDetails } from "../../projects/ProjectLifecyclePanel.tsx";
import type { PreviewProps } from "../business-model.ts";
import { EXAMPLE_AT, LONG_TEXT, PreviewCase, exampleTitle, usePreviewAction } from "./PreviewCase.tsx";
import "../../assets/style-library.css";
import "../../skills/skills-panel.css";
import "../../singers/singers.css";
import "../../prompts/prompt-generator.css";
import "../../projects/project-lifecycle.css";

export default function AssetsPreview({ module, state }: PreviewProps): JSX.Element {
  const busy = state === "busy", { action, feedback } = usePreviewAction();
  const [draft, setDraft] = useState(() => ({ ...blankDefinition(), name: state === "error" ? "" : "柔和侧光", summary: state === "long" ? LONG_TEXT : "保留人物轮廓与真实肤色", prompt: { en: "soft side lighting, gentle contrast, natural skin texture", zh: "柔和侧光，低反差，保留皮肤纹理" }, ui: { hint: "适合人物近景与半身画面" } }));
  const [selected, setSelected] = useState("singer-example-1"), [deleteOpen, setDeleteOpen] = useState(false);
  const [skill, setSkill] = useState(() => ({ ...newSkillDraft(), name: exampleTitle(state, "图片创作助手"), slash_cmd: "示例生图", blurb: state === "long" ? LONG_TEXT : "整理镜头、画幅与描述，保留每次修改的来源。", description: LONG_TEXT }));
  const project: Project = { project_id: "gallery-project", name: exampleTitle(state, "示例画布"), status: "active", priority: 50, max_active_runs: 1, max_queued_runs: 8, fairness_weight: 1, created_at: EXAMPLE_AT, updated_at: EXAMPLE_AT, archived_at: null };
  const plan: ProjectPurgePlan = { project_id: project.project_id, name: project.name, project_status: "trashed", state: state === "error" ? "blocked" : "scheduled", retention_days: 30, trashed_at: EXAMPLE_AT, purge_at: "2026-12-15T00:00:00.000Z", days_left: 30, protected: false, can_purge_now: state !== "error", reasons: state === "error" ? [{ code: "running_work", message: "项目仍有任务进行中，暂不能清理；原记录与素材继续保留。", evidence: [] }] : [], will_remove: { materials: 12, material_bytes: 204800, documents: 3 }, will_keep: { materials: 2, material_bytes: 4096 }, purged_at: null };
  const singers: SingerView[] = ["singer-example-1", "singer-example-2"].map((id, index) => ({ subject_id: id, name: exampleTitle(state, index ? "第二位人物" : "示例歌手"), description: LONG_TEXT, roles: ["singer"], state: index ? "awaiting_pick" : "draft", voice: { timbre: "清亮女中音", range: "A3–E5", style_tags: ["民谣", "抒情"] }, appearance_brief: "短发，针织外套，自然表情", cover_material_id: null, candidate_set: null, image_confirmation: null, card: null, missing: ["人物规范卡"], deleted_at: null, created_at: EXAMPLE_AT, updated_at: EXAMPLE_AT }));
  if (module === "assets") return <><PreviewCase title="风格预设表单" components="StylePresetForm"><StylePresetForm draft={draft} onChange={setDraft} check={checkDraft(draft)} disabled={busy} showSchema /></PreviewCase>{feedback}</>;
  if (module === "singers") return <><PreviewCase title="人物选择卡片" components="SingerTile, Portrait, Swatch"><ul className="sg-grid">{singers.map(singer => <li key={singer.subject_id}><SingerTile singer={singer} selected={selected === singer.subject_id} onSelect={() => { setSelected(singer.subject_id); action(); }} /></li>)}</ul></PreviewCase>{feedback}</>;
  if (module === "skills") return <><PreviewCase title="技能卡片与常用 / 更多操作" components="SkillCard"><div className="biz-preview-grid">{[skill, { ...skill, skill_id: "second-skill", name: "另一项技能", enabled: false, blurb: "较短说明" }].map(item => <SkillCard key={item.skill_id} skill={item} busy={busy} onCopyCommand={action} onInspect={action} onToggle={() => { setSkill(current => ({ ...current, enabled: !current.enabled })); action(); }} onCopy={action} onRestore={action} onDelete={action} />)}</div></PreviewCase>{feedback}</>;
  if (module === "prompts") return <><PreviewCase title="提示词资产卡与底部操作" components="PromptAssetCard"><div className="biz-preview-grid">{[0, 1].map(index => <PromptAssetCard key={index} asset={{ name: exampleTitle(state, index ? "人物半身肖像" : "雨后街道"), media_type: "image", model: "Krea 2", prompt: state === "long" && !index ? LONG_TEXT.repeat(3) : "雨后街道，柔和侧光，完整构图，保留环境细节。" }} retention={state === "error" ? "来源暂不可用，已有文字保留" : "已转为资产 · 长期保留"} actions={<><CopyText text="这是本地组件示例">复制</CopyText><Button disabled={busy} onClick={action}>应用</Button><Menu label="更多" items={[{key:"save",label:"保存提示词资产",onSelect:action,disabled:busy},{key:"source",label:"查看完整内容与来源",onSelect:action}]} /></>} />)}</div></PreviewCase>{feedback}</>;
  return <><PreviewCase title="项目保留规则与删除确认" components="ProjectPurgeDetails, ProjectDeleteDialog"><div className="biz-preview-stack"><ProjectPurgeDetails plan={plan} /><Button disabled={busy} onClick={() => setDeleteOpen(true)}>查看删除确认示例</Button></div></PreviewCase><ProjectDeleteDialog project={deleteOpen ? project : null} busy={false} onCancel={() => setDeleteOpen(false)} onConfirm={() => { setDeleteOpen(false); action(); }} />{feedback}</>;
}
