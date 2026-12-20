import type { FastifyInstance } from "fastify";
import { PaidCapsQuery, PaidCapsResponse, PaidReleaseInput, PaidReleaseResult, PaidSubmissionListQuery, PaidSubmissionListResponse, PaidSubmissionPolicyView, PlatformError } from "@acp/contract";
import type { Store } from "../../db.ts";
import { paidGateFor } from "../../execution/paid-submission-gate.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { isRuntimeDraining } from "../../runtime-maintenance.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * The Runtime health a paid release depends on (docs/product-spec.md 5.3). Local facts only, no provider call: the database answers, the Runtime is not draining for a
 * restart, the single-host lease (when this store has one) is still held by a live host, and the paid ledger is installed.
 */
export function releaseHealth(store: Store, now = Date.now()): { ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> } {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  try { store.db.prepare("SELECT 1").get(); checks.push({ name: "database", ok: true, detail: "数据库可读" }); }
  catch (error) { checks.push({ name: "database", ok: false, detail: error instanceof Error ? error.message.slice(0, 120) : "数据库不可读" }); }
  const draining = isRuntimeDraining(store);
  checks.push({ name: "maintenance", ok: !draining, detail: draining ? "Runtime 正在维护排空，先 acp service resume 或等重启完成" : "Runtime 处于正常状态" });
  try {
    const table = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_host_leases'").get();
    const lease = table ? store.db.prepare("SELECT owner_id,expires_at_ms FROM runtime_host_leases WHERE resource='primary'").get() as { owner_id: string; expires_at_ms: number } | undefined : undefined;
    checks.push(!lease ? { name: "host_lease", ok: true, detail: "此库没有宿主租约（单进程运行）" }
      : { name: "host_lease", ok: lease.expires_at_ms > now, detail: lease.expires_at_ms > now ? "宿主租约有效" : "宿主租约已过期：Runtime 宿主没有心跳" });
  } catch (error) { checks.push({ name: "host_lease", ok: false, detail: error instanceof Error ? error.message.slice(0, 120) : "宿主租约不可读" }); }
  const gate = paidGateFor(store);
  checks.push({ name: "paid_gate", ok: gate !== null, detail: gate ? "付费闸门已安装" : "付费闸门未安装" });
  return { ok: checks.every(check => check.ok), checks };
}

/**
 * Read-only views of the server-side paid submission gate (docs/acp-cli/P2-paid-gate-spec.md section 5). Authorizations are created by
 * POST /paid-authorizations and POST /projects/:id/graph/nodes/:nodeId/paid-quote (graph-jobs.ts) and by production plan reviews.
 */
export function registerPaidSubmissionRoutes(app: FastifyInstance, store: Store): void {
  const gate = () => {
    const found = paidGateFor(store);
    if (!found) throw new PlatformError("ADAPTER_UNAVAILABLE", "付费提交闸门未安装", "使用已安装闸门的版本化 Runtime。", 503);
    return found;
  };
  app.get("/paid-submissions", async (req) => {
    const query = coerce(PaidSubmissionListQuery, (req.query ?? {}) as Record<string, unknown>);
    return responseContract(PaidSubmissionListResponse, { submissions: gate().listSubmissions(query.project_id, query.target_key) });
  });
  app.get("/paid-caps", async (req) => {
    const query = coerce(PaidCapsQuery, (req.query ?? {}) as Record<string, unknown>);
    return responseContract(PaidCapsResponse, { project_id: query.project_id, caps: gate().caps(query.project_id, query.target_key) });
  });
  app.get("/paid-submission-policy", async () => responseContract(PaidSubmissionPolicyView, gate().policyView()));
  // docs/product-spec.md 5.3: an agent clears a stuck safety stop of one target. Allowed only while the Runtime is healthy and every blocking submission is a definite
  // failure; an unknown outcome needs the agent's RunningHub task-list statement (verified_no_charge), kept in the audit row. The target is URL-encoded in the path.
  app.post("/paid-submissions/:target/release", async (req) => {
    const input = coerce(PaidReleaseInput, parseBody(req.body));
    const result = gate().releaseStop({ project_id: input.project_id, target_key: (req.params as { target: string }).target, reason: input.reason, verified_no_charge: input.verified_no_charge,
      health: releaseHealth(store), actor: { kind: "agent", surface: "paid_release_route" } });
    return responseContract(PaidReleaseResult, result);
  });
}
