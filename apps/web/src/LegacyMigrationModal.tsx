import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { Alert, Button, Dialog, Loading, StatusChip, Table, Td, Th } from "./design-system/index.ts";
import "./legacy-migration.css";

type Preview = Awaited<ReturnType<typeof api.previewLegacyMigration>>;
type Status = Awaited<ReturnType<typeof api.migrationCloneStatus>>;

export function LegacyMigrationModal({ open, projectId, projectName, onClose, onCopyCreated, onRollback }: { open: boolean; projectId: string | null; projectName: string; onClose: () => void; onCopyCreated: (copyId: string) => Promise<void> | void; onRollback: () => Promise<void> | void }): JSX.Element | null {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || !projectId) return;
    let active = true;
    setPreview(null); setStatus(null); setError("");
    Promise.all([api.previewLegacyMigration(projectId), api.migrationCloneStatus(projectId)]).then(([nextPreview, nextStatus]) => {
      if (active) { setPreview(nextPreview); setStatus(nextStatus); }
    }).catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [open, projectId]);
  if (!open || !projectId) return null;
  const copy = async () => {
    if (!preview || busy) return;
    setBusy(true); setError("");
    try {
      const result = await api.applyLegacyMigrationCopy(projectId, { source_revision: preview.source_revision, preview_token: preview.preview_token, copy_name: `${projectName} · V2 迁移副本`, confirmed: true });
      await onCopyCreated(result.copy_project_id);
      onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const rollback = async () => {
    if (!preview || !status || busy || status.rolled_back_revision != null) return;
    setBusy(true); setError("");
    try {
      await api.rollbackLegacyMigrationCopy(projectId, { base_revision: preview.source_revision, confirmed: true });
      await onRollback();
      onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const footer = preview ? (
    <>
      <Button disabled={busy} onClick={onClose}>关闭</Button>
      {status && status.rolled_back_revision == null && (
        <Button disabled={busy || preview.source_revision !== status.converted_revision} onClick={() => void rollback()}>回退此迁移副本</Button>
      )}
      <Button variant="primary" busy={busy} disabled={preview.counts.source === 0 || preview.counts.converted === 0} onClick={() => void copy()}>{busy ? "处理中…" : "创建 V2 迁移副本"}</Button>
    </>
  ) : <Button onClick={onClose}>关闭</Button>;
  return (
    <Dialog open closeOnOverlay={!busy} size="wide" title="旧画布迁移预览" description={projectName} onClose={() => { if (!busy) onClose(); }} footer={footer}>
      <div className="lm-body">
        {error && <Alert tone="danger">{error}</Alert>}
        {!preview ? (!error && <Loading label="正在读取真实图修订与节点映射…" />) : <>
          <p className="lm-summary">当前修订 r{preview.source_revision} · {preview.counts.source} 节点 · {preview.counts.converted} 转换 · {preview.counts.preserved} 保留 · {preview.counts.compatibility} 兼容视图</p>
          <p className="ds-hint">将建立独立项目副本，并为原素材建立副本资产记录；原画布、素材和运行记录留在原项目。副本先保存旧图修订，再写入转换修订，可在未继续修改副本时回退。</p>
          <Table wrapperClassName="lm-table-wrap">
            <thead><tr><Th>节点</Th><Th>旧类型</Th><Th>新类型</Th><Th>处理</Th></tr></thead>
            <tbody>{preview.changes.map((item) => (
              <tr key={item.node_id}>
                <Td className="lm-node" title={item.node_id}>{item.node_id}</Td>
                <Td>{item.from_type_id}</Td>
                <Td>{item.to_type_id}</Td>
                <Td>
                  <StatusChip tone={item.status === "converted" ? "done" : "neutral"}>{item.status === "converted" ? "转换" : item.status === "compatibility" ? "兼容" : "保留"}</StatusChip>
                  <span className="lm-note">{item.note}</span>
                </Td>
              </tr>
            ))}</tbody>
          </Table>
          {preview.warnings.length > 0 && (
            <Alert tone="warn" title="需要人工补齐"><ul className="lm-warnings">{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></Alert>
          )}
          {status && <p className="ds-hint">当前项目是迁移副本，来源 {status.source_project_id}。{status.rolled_back_revision != null ? `已回退到 r${status.rolled_back_revision}` : `转换修订 r${status.converted_revision}，可回退旧图 r${status.legacy_revision}。`}</p>}
        </>}
      </div>
    </Dialog>
  );
}
