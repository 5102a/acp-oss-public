import React, { useEffect, useState } from "react";
import type { ProjectPurgePlan } from "@acp/contract/projects";
import type { Project } from "../../api.ts";
import { formatApiError } from "../../runtime-api.ts";
import { Stack, ActionBar, Alert, Button, Dialog, Loading } from "../../design-system/index.ts";

export function ProjectPurgeDetails({ plan }: { plan: ProjectPurgePlan }): JSX.Element {
  return <Stack className="project-purge-details">
    <p className="ds-hint">{plan.protected ? "已发行作品受到保护，不会自动清理，也不能彻底删除。"
      : plan.state === "purged" ? "此项目已彻底删除。"
      : plan.state === "blocked" ? "项目仍有工作进行中，暂不能清理。"
      : plan.purge_at ? `保留期 ${plan.retention_days} 天，${plan.days_left === 0 ? "已到清理时间" : `还剩 ${plan.days_left} 天`}。`
      : "此项目没有自动清理计划。"}</p>
    {plan.purge_at && <p className="ds-hint">计划清理时间：<time dateTime={plan.purge_at}>{new Date(plan.purge_at).toLocaleString("zh-CN")}</time></p>}
    {plan.reasons.length > 0 && <ul className="ds-hint">{plan.reasons.map((reason) => <li key={reason.code}>{reason.message}</li>)}</ul>}
    <p className="ds-hint">将删除 {plan.will_remove.materials} 项素材、{plan.will_remove.documents} 份画布及工作流文档；保留 {plan.will_keep.materials} 项被作品记录引用的素材。</p>
  </Stack>;
}

/**
 * The lifecycle actions of one project card. A card in the recycle bin shows the plan its parent read for the whole bin in one request
 * (GET /projects/purge-plan): `listedPlan` undefined = still loading, null = the list has no plan for it. Only the 「彻底删除」 click reads this
 * project's plan again, right before the confirmation.
 */
export function ProjectLifecyclePanel({ project, onOpen, onChanged, listedPlan, listError, planVisible = true }: {
  project: Project;
  onOpen: (projectId: string) => void;
  onChanged: (projectId: string, message: string) => void | Promise<void>;
  listedPlan?: ProjectPurgePlan | null;
  listError?: string;
  planVisible?: boolean;
}): JSX.Element {
  const [fresh, setFresh] = useState<ProjectPurgePlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmPurge, setConfirmPurge] = useState(false);
  const plan = project.status === "trashed" ? fresh ?? listedPlan ?? null : null;

  useEffect(() => {
    setFresh(null);
    setError("");
    setConfirmPurge(false);
  }, [project.project_id, project.status, project.updated_at, listedPlan]);

  async function change(action: "archive" | "restore" | "purge") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { api } = await import("../../api.ts");
      if (action === "archive") await api.archiveProject(project.project_id);
      else if (action === "restore") await api.projects.restoreProject(project.project_id);
      else await api.projects.purgeProject(project.project_id);
      setConfirmPurge(false);
      await onChanged(project.project_id, `「${project.name}」${action === "archive" ? "已归档，可随时恢复" : action === "restore" ? "已恢复" : "已彻底删除"}`);
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function preparePurge() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { api } = await import("../../api.ts");
      const latest = await api.projects.getPurgePlan(project.project_id);
      setFresh(latest);
      setConfirmPurge(latest.can_purge_now);
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  return <Stack className="project-lifecycle" aria-busy={busy} onClick={(event) => event.stopPropagation()}>
    {project.status === "archived" && <p className="ds-hint">项目已归档，只读查看；恢复后可继续创作。</p>}
    {project.status === "trashed" && planVisible && (plan ? <ProjectPurgeDetails plan={plan} />
      : listError ? <Alert tone="danger">清理计划读取失败：{listError}</Alert>
      : listedPlan === null ? <p className="ds-hint">没有读到这个项目的清理计划。</p>
      : !error && <Loading label="正在读取清理计划…" />)}
    <ActionBar className="project-lifecycle-actions">
      {project.status !== "trashed" && <Button size="sm" variant="ivory" disabled={busy} onClick={() => onOpen(project.project_id)}>{project.status === "archived" ? "只读查看" : "进入项目"}</Button>}
      {project.status === "active" ? <Button size="sm" disabled={busy} onClick={() => void change("archive")}>归档</Button>
        : plan?.state !== "purged" && <Button size="sm" disabled={busy} onClick={() => void change("restore")}>{busy ? "处理中…" : project.status === "archived" ? "恢复归档项目" : "恢复项目"}</Button>}
      {project.status === "trashed" && planVisible && plan?.can_purge_now && <Button size="sm" variant="danger" disabled={busy} onClick={() => void preparePurge()}>彻底删除</Button>}
    </ActionBar>
    {error && !confirmPurge && <Alert tone="danger">{error}</Alert>}
    {confirmPurge && plan && <Dialog open role="alertdialog" onClose={() => { if (!busy) setConfirmPurge(false); }} title={`彻底删除「${project.name}」？`}
      description="清理后不能恢复项目画布与已删除素材。与发行或审查记录关联的证据仍会保留。"
      footer={<>
        <Button disabled={busy} onClick={() => setConfirmPurge(false)}>取消</Button>
        <Button variant="danger" busy={busy} disabled={!plan.can_purge_now} onClick={() => void change("purge")}>{busy ? "清理中…" : "确认彻底删除"}</Button>
      </>}>
      <ProjectPurgeDetails plan={plan} />
      {error && <Alert tone="danger">{error}</Alert>}
    </Dialog>}
  </Stack>;
}
