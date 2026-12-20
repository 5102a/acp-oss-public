import type { ProjectPurgeReason } from "@acp/contract";
import type { Store } from "../db.ts";
import { projectWorkInFlight } from "./write-guard.ts";

export function getProjectRunningWork(store: Store, projectId: string): ProjectPurgeReason | null {
  const parts: string[] = [], evidence: string[] = [];
  let total = 0;
  const probe = (label: string, table: string, sql: string, ids: string): void => {
    if (!store.hasTable(table)) return;
    const n = Number((store.db.prepare(sql).get(projectId) as { n: number }).n);
    if (!n) return;
    total += n; parts.push(`${n} 个${label}`);
    for (const row of store.db.prepare(ids).all(projectId) as Array<{ id: string }>) evidence.push(row.id);
  };
  probe("排队或运行中的任务", "workitems",
    "SELECT COUNT(*) AS n FROM workitems WHERE project_id=? AND status IN ('queued','running','unknown','reconciling','inspecting')",
    "SELECT workitem_id AS id FROM workitems WHERE project_id=? AND status IN ('queued','running','unknown','reconciling','inspecting') LIMIT 3");
  probe("图任务", "graph_jobs",
    "SELECT COUNT(*) AS n FROM graph_jobs WHERE project_id=? AND status IN ('queued','running','reconciling')",
    "SELECT job_id AS id FROM graph_jobs WHERE project_id=? AND status IN ('queued','running','reconciling') LIMIT 3");
  if (store.hasTable("graph_provider_tasks") && store.hasTable("graph_node_runs")) {
    probe("云端任务", "graph_provider_tasks",
      "SELECT COUNT(*) AS n FROM graph_provider_tasks t JOIN graph_node_runs r ON r.node_run_id=t.node_run_id WHERE r.project_id=? AND t.state IN ('submitting','submitted','unknown')",
      "SELECT t.node_run_id AS id FROM graph_provider_tasks t JOIN graph_node_runs r ON r.node_run_id=t.node_run_id WHERE r.project_id=? AND t.state IN ('submitting','submitted','unknown') LIMIT 3");
  }
  // An autopilot production that has not ended (running, waiting for the user or an agent, blocked, paused, delivered) drives this project: archiving or deleting the project under it would end the
  // production as source_gone without the user having said so, and its recycle-bin countdown could remove the materials a paused production comes back to. The user ends the production first.
  // An MV production's own project is its MV project; the song it is made from lives in the song's project, which it needs just as much (review2 finding 9: the main audio and the
  // finalized version are there). Both count, and so does a production whose project_id is not written yet.
  const songProject = store.hasTable("songs") ? " OR song_id IN (SELECT song_id FROM songs WHERE project_id=?1)" : "";
  probe("未结束的自动制作（要删除项目，请先在制作页结束它）", "autopilot_productions",
    `SELECT COUNT(*) AS n FROM autopilot_productions WHERE (project_id=?1${songProject}) AND state NOT IN ('completed','failed')`,
    `SELECT production_id AS id FROM autopilot_productions WHERE (project_id=?1${songProject}) AND state NOT IN ('completed','failed') LIMIT 3`);
  probe("在推进的制作计划", "production_plans",
    "SELECT COUNT(*) AS n FROM production_plans WHERE project_id=? AND status IN ('running','canceling')",
    "SELECT plan_id AS id FROM production_plans WHERE project_id=? AND status IN ('running','canceling') LIMIT 3");
  for (const [table, id, label] of [
    ["native_audio_reviews", "review_id", "原音模型复核"],
    ["lyrics_arbitrations", "arbitration_id", "歌词模型仲裁"],
  ] as const) probe(label, table, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id=? AND status IN ('submitting','submission_unknown')`,
    `SELECT ${id} AS id FROM ${table} WHERE project_id=? AND status IN ('submitting','submission_unknown') LIMIT 3`);
  if (store.hasTable("lyrics_dispute_windows_v2") && store.hasTable("song_versions")) {
    // The v2 receipt owns a source version, not a project_id field.
    const source = "FROM lyrics_dispute_windows_v2 r JOIN song_versions v ON v.version_id=json_extract(r.receipt_json,'$.source_version_id') WHERE v.project_id=? AND r.status IN ('submitting','submission_unknown')";
    probe("歌词窗口模型复核", "lyrics_dispute_windows_v2", `SELECT COUNT(*) AS n ${source}`, `SELECT r.window_review_id AS id ${source} LIMIT 3`);
  }
  for (const [table, id, state, label] of [
    ["graph_node_runs", "node_run_id", "status", "节点运行"],
    ["song_pronunciation_checks", "version_id", "state", "发音检查"],
    ["asr_transcriptions", "transcription_id", "status", "语音转写"],
    ["agent_runs", "agent_run_id", "status", "Agent 运行"],
  ] as const) probe(label, table, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id=? AND ${state}='running'`,
    `SELECT ${id} AS id FROM ${table} WHERE project_id=? AND ${state}='running' LIMIT 3`);
  const local = projectWorkInFlight(store, projectId);
  if (local) { total += local; parts.push(`${local} 个正在响应的 Agent 步骤`); }
  if (!total) return null;
  return { code: "running_work", message: `项目还有进行中的工作（${parts.join("、")}）；请等它们结束后再归档、删除或清理`, count: total, evidence: evidence.slice(0, 10) };
}
