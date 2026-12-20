import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DramaSopRun, SopCheckpointState } from "@acp/contract/sop";
import { sdk } from "../../api.ts";
import { Alert, Loading } from "../../design-system/index.ts";
import { reviewError } from "../planning/ProductionPlanReview.tsx";
import { CheckpointFields, useCheckpointForm, type CheckpointForm } from "../planning/SopCheckpointForm.tsx";
import { looksLikeCode, type DecisionVerdict } from "./sop-wizard-copy.ts";

/** What a gate step's body and footer share: the checkpoint is still being read, could not be read, or is ready with its one form (one state, one human-only call). */
export type GateState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; run: DramaSopRun; checkpoint: SopCheckpointState; form: CheckpointForm; notice: string };

/** The user's decision as the checkpoint itself records it for the current version (the wizard view may not have caught up yet), else null. */
export function gateVerdict(gate: GateState | null): DecisionVerdict | null {
  if (!gate || gate.status !== "ready") return null;
  return gate.checkpoint.status === "approved" ? "approved" : gate.checkpoint.status === "rejected" ? "rejected" : null;
}

export const NEW_VERSION_NOTICE = "这一步出现了新版本，之前填写的内容已清空，请对新版本重新检查。";

export interface CheckpointGateProps {
  projectId: string;
  runId: string;
  stage: "A1" | "E1";
  /** The wizard view's revision: a new revision re-reads the run and the checkpoint (never polled on its own, these reads carry whole documents). */
  revision: number;
  /** Called after the Runtime took the user's decision: the page re-reads the wizard view. */
  onChanged: () => Promise<void>;
  children: (gate: GateState) => React.ReactNode;
}

function GateReady({ run, checkpoint, notice, onChanged, onFailed, children }: { run: DramaSopRun; checkpoint: SopCheckpointState; notice: string; onChanged: () => Promise<void>; onFailed: () => Promise<void>; children: CheckpointGateProps["children"] }): JSX.Element {
  const form = useCheckpointForm(run, checkpoint, onChanged, onFailed);
  return <>{children({ status: "ready", run, checkpoint, form, notice })}</>;
}

/**
 * The human checkpoint of 角色与场景 (A1) and 成片审片 (E1), lifted so the body (the materials to observe and the scoring, the same fields the old review panel uses) and the
 * footer (the decision buttons, 「还差：…」) read ONE form. The call behind the buttons is the one the Runtime already accepts (`sdk.approveDramaSopCheckpoint`, human-only):
 * every material observed, every dimension scored from what was seen; nothing is prefilled. The form is kept while the run's revision moves (only a new bundle clears it,
 * and says so); a failed request re-reads the checkpoint instead of leaving a stale form.
 */
export function CheckpointGate({ projectId, runId, stage, revision, onChanged, children }: CheckpointGateProps): JSX.Element {
  const [state, setState] = useState<{ run: DramaSopRun; checkpoint: SopCheckpointState } | null>(null), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const sequence = useRef(0), lastBundle = useRef<string | null>(null);
  const load = useCallback(async () => {
    const mine = ++sequence.current;
    try {
      const [run, checkpoint] = await Promise.all([sdk.getDramaSop(projectId, runId), sdk.getDramaSopCheckpoint(projectId, runId, stage)]);
      if (mine !== sequence.current) return;
      setNotice(lastBundle.current !== null && lastBundle.current !== checkpoint.bundle_sha256 ? NEW_VERSION_NOTICE : "");
      lastBundle.current = checkpoint.bundle_sha256;
      setState({ run, checkpoint }); setError("");
    } catch (failure) { if (mine === sequence.current) setError(reviewError(failure)); }
  }, [projectId, runId, stage]);
  useEffect(() => { void load(); return () => { sequence.current++; }; }, [load, revision]);
  const reread = async () => { await onChanged(); await load(); };
  if (!state) return <>{children(error ? { status: "error", message: error } : { status: "loading" })}</>;
  return <GateReady key={`${state.checkpoint.stage}:${state.checkpoint.bundle_sha256}`} run={state.run} checkpoint={state.checkpoint} notice={notice} onChanged={reread} onFailed={reread}>{children}</GateReady>;
}

/** The checkpoint's materials and scoring fields inside a step body (or a note while it is read / cannot be read). */
export function GateFields({ gate }: { gate: GateState }): JSX.Element {
  if (gate.status === "loading") return <Loading label="正在读取待审素材…" />;
  if (gate.status === "error") return <Alert tone="danger">{gate.message}</Alert>;
  return <div id="sw-decision" className="sw-decision" tabIndex={-1} aria-label="人工检查">
    <section className="sw-gate" aria-label={gate.checkpoint.stage === "A1" ? "角色与场景人工检查" : "成片人工检查"}>
      {gate.notice && <Alert tone="warn" role="status">{gate.notice}</Alert>}
      {gate.checkpoint.reason.trim() && !looksLikeCode(gate.checkpoint.reason) && <p className="sw-gate-reason">{gate.checkpoint.reason}</p>}
      <p className="ds-hint">{gate.checkpoint.stage === "A1" ? "通过后，Agent 可继续准备分镜与后续镜头。" : "通过后，Agent 可继续整理交付。"}按钮在页面底部，只登记本次决定，不提交新的生成任务。</p>
      <CheckpointFields checkpoint={gate.checkpoint} form={gate.form} />
      {gate.form.error && <Alert tone="danger">{gate.form.error}</Alert>}
    </section>
  </div>;
}
