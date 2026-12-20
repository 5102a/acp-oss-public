import React from "react";
import { Alert } from "../../design-system/index.ts";
import { RECORDED_DECISION_LABEL, VERDICT_WORDS, type DecisionVerdict } from "./sop-wizard-copy.ts";

/** The planning page, where the existing stage-by-stage review (including the user's ruling on a disputed check) lives; the path is the page's own, not a Runtime route. */
export const planningReviewHref = (projectId: string): string => `/planning?project_id=${encodeURIComponent(projectId)}`;

/** The user's decision on this version is recorded and the Agent has not moved on: no form, no second decision on the same version. */
export function RecordedDecisionNote({ verdict, what }: { verdict: DecisionVerdict; what: string }): JSX.Element {
  return <Alert tone={verdict === "approved" ? "ok" : "warn"} title={RECORDED_DECISION_LABEL} role="status" className="sw-recorded">
    <p className="sw-agent-line">{verdict === "approved" ? `你已通过${what}。` : `你已退回${what}。`}
      {verdict === "approved" ? "Agent 接手后会继续下一步，这一版不用再做决定。" : "Agent 返工出新版本后，再请你检查；这一版不能再改判。"}</p>
  </Alert>;
}

/** The step waits for a ruling that is not the checkpoint form (the check could not decide, or a reviewer disputed): the ruling is made on the planning page's review screen. */
export function AdjudicationNote({ projectId, reason }: { projectId: string; reason?: string }): JSX.Element {
  return <Alert tone="warn" title="这一步在等你裁决" role="status" className="sw-adjudication">
    <p className="sw-agent-line">自动检查没能判定这一步的产物，需要你看过产物后给出认可或退回的裁决。{reason ? `原因：${reason}` : ""}</p>
    <p className="sw-agent-line"><a className="ds-btn is-sm" href={planningReviewHref(projectId)}>去人工审查裁决 ↗</a>（在「创作策划」里打开这个作品，展开「漫剧 / 短剧 · 已有制作的人工审查」；只供你本人）</p>
  </Alert>;
}

/** Whether the user has the decision at a gate recorded: the label used in the step bar's line. */
export const verdictWord = (verdict: DecisionVerdict): string => VERDICT_WORDS[verdict];
