import type { AutopilotAdmission, AutopilotGrantRow, AutopilotGrants, AutopilotOwnership, AutopilotProductionRow, AutopilotSpendKind, AutopilotStore } from "./types.ts";
import type { AutopilotCaps } from "@acp/contract/autopilot";
import type { SopConsentFallback, SopConsentRecord } from "../../sop/synthesized-consent.ts";
import { isVerifiedRateCard } from "./estimate.ts";
import { PlatformError } from '@acp/contract';
import type { DatabaseSync } from 'node:sqlite';

/** A preparation's image workspace belongs to the same confirmed production as its persisted parent job. */
function admitOwnedProduction(db: DatabaseSync, grants: Pick<AutopilotGrants, 'admit'>, projectId: string, kind: AutopilotSpendKind, key: string) {
  const owners = db.prepare(`SELECT DISTINCT p.project_id FROM autopilot_productions p LEFT JOIN autopilot_jobs j ON j.production_id=p.production_id
    WHERE p.state NOT IN ('completed','failed') AND (p.project_id=? OR json_extract(j.external_ref_json,'$.image_work_project_id')=?)`).all(projectId, projectId);
  if (owners.length > 1) throw new PlatformError('GRAPH_CONFLICT', '生成调用无法唯一关联制作', '核对制作与图片工作区的原回执，未调用生成模型。', 409);
  if (owners.length) {
    const admission = grants.admit(String(owners[0]!.project_id), kind, key);
    if (!admission.admitted) throw new PlatformError(admission.code, admission.message, '在制作页调整对应额度后，沿原输入继续。', 409);
  }
}

export function createPromptEnhancementAdmission(db: DatabaseSync, grants: Pick<AutopilotGrants, 'admit'>) {
  return (projectId: string, enhancementId: string) => admitOwnedProduction(db, grants, projectId, 'model_call', `prompt-enhance:${enhancementId}`);
}

/** Same key as the automatic image authorizer: direct workspace jobs cannot evade or double-count the production cap. */
export function createWorkspaceImageAdmission(db: DatabaseSync, grants: Pick<AutopilotGrants, 'admit'>) {
  return (projectId: string, submissionKey: string) => admitOwnedProduction(db, grants, projectId, 'keyframe', `kf:${projectId}:${submissionKey}`);
}

/**
 * What the model and paid gates ask of the user's confirmations (docs/plans/production-autopilot-20261111.md section 7.3).
 * A project owned by an unfinished autopilot production that holds a start grant is admitted for model calls and key frames while the counts stay under the caps in force.
 * An admission records its spend once per key: the same key asked again is admitted without a second count. A grant never widens which provider or model is used; the operator's files win.
 */
export const MODEL_CAP_CODE = "AUTOPILOT_MODEL_CAP_REACHED";
export const KEYFRAME_CAP_CODE = "AUTOPILOT_KEYFRAME_CAP_REACHED";
export const NO_GRANT_CODE = "AUTOPILOT_NO_GRANT";

/** A grant counts only for a production that is running its work: not a draft (nothing is confirmed yet), not finished. */
const grantable = (production: AutopilotProductionRow): boolean => !["draft", "completed", "failed"].includes(production.state);
const capOf = (caps: AutopilotCaps, kind: AutopilotSpendKind): number => (kind === "model_call" ? caps.model_calls : caps.keyframes);

export class SqliteAutopilotGrants implements AutopilotGrants, AutopilotOwnership, SopConsentFallback {
  constructor(private readonly store: AutopilotStore) {}

  grantFor(projectId: string, sopRunId?: string): { production_id: string; grant: AutopilotGrantRow; caps: AutopilotCaps } | null {
    const production = this.store.productionOfProject(projectId);
    if (!production || !grantable(production)) return null;
    // The user confirmed one production's own run, not every run of its project: another run (or a production that has not bound its run yet) is not covered.
    if (sopRunId !== undefined && production.sop_run_id !== sopRunId) return null;
    const grant = this.store.rootGrant(production.production_id), caps = this.store.currentCaps(production.production_id);
    return grant && caps ? { production_id: production.production_id, grant, caps } : null;
  }

  check(projectId: string, kind: AutopilotSpendKind, sopRunId?: string): AutopilotAdmission {
    const found = this.grantFor(projectId, sopRunId);
    if (!found) return { admitted: false, code: NO_GRANT_CODE, message: "这个项目没有用户确认过的开工授权，不能调用模型或提交关键帧" };
    // A call that is already counted keeps its place, so the count may equal the cap here; only more than the cap is a breach.
    if (this.store.spendCounts(found.production_id)[kind === "model_call" ? "model_calls" : "keyframes"] > capOf(found.caps, kind)) return this.capReached(kind, found.caps);
    return { admitted: true, grant_id: found.grant.grant_id };
  }

  admit(projectId: string, kind: AutopilotSpendKind, spendKey: string, sopRunId?: string): AutopilotAdmission {
    const found = this.grantFor(projectId, sopRunId);
    if (!found) return { admitted: false, code: NO_GRANT_CODE, message: "这个项目没有用户确认过的开工授权，不能调用模型或提交关键帧" };
    if (this.store.hasSpend(found.production_id, kind, spendKey)) return { admitted: true, grant_id: found.grant.grant_id };
    const counts = this.store.spendCounts(found.production_id);
    if ((kind === "model_call" ? counts.model_calls : counts.keyframes) >= capOf(found.caps, kind)) return this.capReached(kind, found.caps, counts.model_calls, counts.keyframes);
    // A key that was counted and then refunded is void: it can never be counted again, so it is not admitted (nothing would count the call).
    if (!this.store.recordSpend(found.production_id, kind, spendKey, found.grant.grant_id) && !this.store.hasSpend(found.production_id, kind, spendKey))
      return { admitted: false, code: "AUTOPILOT_SPEND_VOID", message: "这次调用的计数已经退还，不能再用同一个标识提交；平台缺陷，请报告" };
    return { admitted: true, grant_id: found.grant.grant_id };
  }

  /**
   * The SOP paid consent that the user's start confirmation stands in for (plan section 7.3, point 4): execution only (the model calls are the grant's own count), the ceiling in force
   * (a raise moves it), and the root grant's id and quote digest, which a raise never changes. Only a drama production has SOP cloud tasks. The operator's file is consulted by the caller first.
   */
  consentFor(projectId: string, sopRunId?: string | null): SopConsentRecord | null {
    if (sopRunId === null) return null;
    const owner = this.store.productionOfProject(projectId);
    if (!owner || owner.kind !== "drama") return null;
    const found = this.grantFor(projectId, sopRunId);
    if (!found) return null;
    return { project_id: projectId, status: "authorized", quote_sha256: found.grant.estimate_digest, allowed_categories: ["execution"], authorization_id: found.grant.grant_id, expires_at: null,
      provider_rate_verified: isVerifiedRateCard(found.grant.rate_card_sha256), rh_coin_ceiling: found.caps.rh_coin_ceiling, model_usd_ceiling: null };
  }

  ownerOfRun(projectId: string, runId?: string): { production_id: string; state: AutopilotProductionRow["state"] } | null {
    const production = this.store.productionOfProject(projectId);
    if (!production || (runId !== undefined && production.sop_run_id !== null && production.sop_run_id !== runId)) return null;
    return { production_id: production.production_id, state: production.state };
  }

  private capReached(kind: AutopilotSpendKind, caps: AutopilotCaps, modelCalls?: number, keyframes?: number): AutopilotAdmission {
    return kind === "model_call"
      ? { admitted: false, code: MODEL_CAP_CODE, message: `模型调用次数用完：已用 ${modelCalls ?? caps.model_calls} / 上限 ${caps.model_calls}，等你加预算` }
      : { admitted: false, code: KEYFRAME_CAP_CODE, message: `关键帧张数用完：已用 ${keyframes ?? caps.keyframes} / 上限 ${caps.keyframes}，等你加预算` };
  }
}
