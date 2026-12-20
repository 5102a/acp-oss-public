import React from "react";
import type { Project } from "../../api.ts";
import { Button, Dialog } from "../../design-system/index.ts";

export function ProjectDeleteDialog({ project, busy, onCancel, onConfirm }: {
  project: Project | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (project: Project) => void;
}): JSX.Element | null {
  if (!project) return null;
  return <Dialog open title="删除画布和项目？" closeOnOverlay={!busy} onClose={() => { if (!busy) onCancel(); }}
    footer={<>
      <Button onClick={onCancel} disabled={busy}>取消</Button>
      <Button variant="danger" busy={busy} onClick={() => onConfirm(project)}>{busy ? "删除中…" : "移入回收站"}</Button>
    </>}>
    <p>「{project.name}」将移入回收站，不再显示在画布和项目列表中。默认保留 30 天，期间可恢复；保留期结束后自动清理，具体时间见回收站。已发行作品及其素材受到保护，不会自动清理。</p>
    <p className="ds-hint ds-mono">{project.project_id}</p>
  </Dialog>;
}
