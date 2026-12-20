import { PlatformError } from "@acp/contract";
import type { Store } from "../db.ts";

const active = new WeakMap<Store, Map<string, number>>();
export const projectWorkInFlight = (store: Store, projectId: string): number => active.get(store)?.get(projectId) ?? 0;

/** Provider-backed session steps have no job row; keep archive/trash from discarding their paid result. */
export function beginProjectWork(store: Store, projectId: string): () => void {
  assertProjectWritable(store, projectId);
  let projects = active.get(store);
  if (!projects) { projects = new Map(); active.set(store, projects); }
  projects.set(projectId, (projects.get(projectId) ?? 0) + 1);
  return () => {
    const remaining = (projects.get(projectId) ?? 1) - 1;
    if (remaining) projects.set(projectId, remaining); else projects.delete(projectId);
  };
}

/** Read paths keep tombstones available; content writes require a live, active project. */
export function assertProjectWritable(store: Store, projectId: string) {
  const project = store.getProject(projectId);
  if (!project) throw new PlatformError("TASK_NOT_FOUND", `Project '${projectId}' not found`, "Create the project first, then reference it.", 404);
  if (store.isProjectPurged(projectId)) throw new PlatformError("TASK_NOT_RUNNABLE", "项目已经彻底删除，不能写入内容", "彻底删除不可恢复；请新建项目。", 409);
  if (project.status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", project.status === "archived" ? "项目已归档，内容只读" : "项目已移入回收站，不能写入内容", "先恢复项目，再修改内容或提交任务。", 409);
  return project;
}
