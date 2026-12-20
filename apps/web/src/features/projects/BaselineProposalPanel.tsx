import { useCallback, useEffect, useRef, useState } from "react";
import { api, formatApiError, type BaselineChangeProposal } from "../../api.ts";
import { time, StatusPill } from "../../production-presentation.tsx";
import { DrawerSection, Stack, Alert, Button, Card, EmptyState, HumanOnly } from "../../design-system/index.ts";

export function BaselineProposalPanel({ projectId, onBaselineChanged }: { projectId: string; onBaselineChanged: () => void }) {
  const [items, setItems] = useState<BaselineChangeProposal[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const token = generation.current;
    try {
      const next = await api.listBaselineProposals(projectId);
      if (token === generation.current) {
        setItems(next);
        setError("");
      }
    } catch (cause) {
      if (token === generation.current) setError(formatApiError(cause));
    }
  }, [projectId]);

  useEffect(() => {
    generation.current += 1;
    setItems([]);
    setNotice("");
    setError("");
    void refresh();
    return () => {
      generation.current += 1;
    };
  }, [refresh]);

  async function decide(proposal: BaselineChangeProposal, decision: "accepted" | "rejected") {
    const key = `${proposal.proposal_id}:${decision}`;
    setBusy(key);
    setNotice("");
    setError("");
    try {
      await api.decideBaselineProposal(proposal.proposal_id, decision);
      await refresh();
      if (decision === "accepted") {
        setNotice("提案已接受，已创建新的未锁定 Baseline。请检查配置并显式锁定后再启动 Production。");
        onBaselineChanged();
      } else {
        setNotice("提案已拒绝，当前 Baseline 保持不变。");
      }
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setBusy(null);
    }
  }

  const pendingCount = items.filter((item) => item.status === "proposed").length;

  return (
    <DrawerSection title={<span id="proposal-heading">Baseline 变更提案</span>} aside={`${pendingCount} 个待处理`} aria-labelledby="proposal-heading">
      {notice && <Alert tone="ok">{notice}</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
      {items.length === 0 ? (
        <EmptyState title="暂无变更提案。" />
      ) : (
        <Stack>
          {items.map((item) => (
            <Card as="article" variant="row" className="cv-item" key={item.proposal_id}>
              <div className="cv-row">
                <div className="cv-row-wrap">
                  <StatusPill status={item.status} />
                  <strong>v{item.from_version} → v{item.to_version}</strong>
                </div>
                <small className="cv-meta">{time(item.created_at)}</small>
              </div>
              <code className="cv-code">
                {Object.keys(item.changes).join("、") || "无变更字段"}
              </code>
              {item.status === "proposed" && (
                <div className="cv-row-wrap">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy !== null}
                    busy={busy === `${item.proposal_id}:accepted`}
                    onClick={() => void decide(item, "accepted")}
                  >
                    {busy === `${item.proposal_id}:accepted` ? "接受中…" : "接受"}
                  </Button>
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    busy={busy === `${item.proposal_id}:rejected`}
                    onClick={() => void decide(item, "rejected")}
                  >
                    {busy === `${item.proposal_id}:rejected` ? "拒绝中…" : "拒绝"}
                  </Button>
                  <HumanOnly />
                </div>
              )}
            </Card>
          ))}
        </Stack>
      )}
    </DrawerSection>
  );
}
