/**
 * 音乐工作台“Agent 准备的方案”页的纯逻辑：列出所选项目里 Agent 已准备的歌曲候选，并把计划阶段整理成一句话。
 *
 * 页面只读：歌曲、渲染节点和待审核的制作计划都由 Agent 建立，这里不导入请求文件、不准备歌曲、不提交渲染、不付费，也不是试听或定稿。
 */
import type { MusicWorkbenchCandidates, PreparedMusicCandidate } from "@acp/contract/music";

/** Candidates of exactly this project (song and plan), never another project's. */
export function candidatesOf(list: MusicWorkbenchCandidates | null, projectId: string): PreparedMusicCandidate[] {
  return (list?.candidates ?? []).filter((item) => item.song.project_id === projectId && item.plan.project_id === projectId);
}

const PLAN_STATUS: Record<string, string> = { running: "进行中", waiting_review: "待审核", canceling: "取消中", blocked: "已阻塞", succeeded: "已完成", failed: "失败", canceled: "已取消" };
const STAGE_STATUS: Record<string, string> = { pending: "未开始", submitting: "提交中", running: "运行中", waiting_review: "待审核", succeeded: "已完成", failed: "失败", canceled: "已取消" };
const STAGE_LABEL: Record<string, string> = { source_review: "来源审核", render: "渲染" };
export const REGION_LABEL: Record<string, string> = { cn: "国内站", international: "国际站" };

export function planText(plan: PreparedMusicCandidate["plan"]): string {
  return [`计划${PLAN_STATUS[plan.status] ?? plan.status}`,
    ...plan.stages.map((stage) => `${STAGE_LABEL[stage.definition.stage_id] ?? stage.definition.stage_id}${STAGE_STATUS[stage.status] ?? stage.status}`)].join(" · ");
}
/** The render stage's GraphJob, once the plan submitted it (only after source review and the paid gate). */
export function renderJobId(plan: PreparedMusicCandidate["plan"]): string | null {
  return plan.stages.find((stage) => stage.definition.kind === "node")?.job_id ?? null;
}
export const songDetailHref = (songId: string) => `/music?view=pipeline&song=${encodeURIComponent(songId)}`;
export const projectTasksHref = (projectId: string) => `/tasks?project_id=${encodeURIComponent(projectId)}`;
