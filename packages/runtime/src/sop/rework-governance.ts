import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DramaSopRun, SopStageExecution, SopReworkPolicy, SopReworkPolicySetRequest, SopReworkState, authorizationExpired, type DramaSopStage } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { SopAcceptanceStandard, SopAcceptanceStandardSetRequest } from '@acp/contract/sop';
type Operator = {
    operator_id: string;
    authorization_id: string;
    expires_at?: string | null;
};
export type SopCandidateSnapshot = {
    snapshot_id: string;
    source_revision: number;
    created_at: string;
    stage: DramaSopRun['stages'][number];
    parent_seals: string[];
};
const deny = (s: string): never => { throw Error('SOP_REWORK_' + s); };
/** Counter/event storage deliberately does not mutate SOP aggregate revision. */
export class SopReworkGovernance {
    constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) { }
    private table(name: string) { return Boolean(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
    private ready() { return this.table('drama_sop_rework_policies') && this.table('drama_sop_content_rounds') && this.table('drama_sop_governance_events'); }
    private tx<T>(fn: () => T): T { if (this.db.isTransaction)
        return fn(); this.db.exec('BEGIN IMMEDIATE'); try {
        const v = fn();
        this.db.exec('COMMIT');
        return v;
    }
    catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
    } }
    private run(project: string, id: string) { const row = this.db.prepare('SELECT * FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project, id); if (!row)
        deny('RUN_NOT_FOUND'); const run = DramaSopRun.parse(JSON.parse(String(row!.state_json))); if (run.project_id !== project || run.run_id !== id || run.revision !== row!.revision)
        deny('RUN_IDENTITY'); return run; }
    private executions(project: string, run: string, stage: string) { if (!this.table('drama_sop_stage_executions'))
        return []; return this.db.prepare('SELECT * FROM drama_sop_stage_executions WHERE project_id=? AND sop_run_id=? AND stage=? ORDER BY attempt,created_at,execution_id').all(project, run, stage).map(row => { const v = SopStageExecution.parse(JSON.parse(String(row.state_json))); if (v.project_id !== project || v.sop_run_id !== run || v.stage !== stage || v.execution_id !== row.execution_id || v.request_sha256 !== row.request_sha256 || snapshotHash(v.profile) !== v.profile_sha256)
        deny('EXECUTION_IDENTITY'); return v; }); }
    private intent(v: ReturnType<typeof SopStageExecution.parse>) { const clouds = this.table('drama_sop_cloud_tasks') ? this.db.prepare('SELECT child_run_id FROM drama_sop_cloud_tasks WHERE project_id=? AND execution_id=?').all(v.project_id, v.execution_id) : []; if (this.table('graph_provider_tasks') && clouds.some(c => this.db.prepare('SELECT node_run_id FROM graph_provider_tasks WHERE node_run_id=?').get(String(c.child_run_id))))
        return true; if (this.table('drama_sop_producer_jobs') && this.db.prepare("SELECT graph_job_id FROM drama_sop_producer_jobs WHERE project_id=? AND execution_id=? AND state IN ('succeeded','submission_unknown')").get(v.project_id, v.execution_id))
        return true; return this.table('drama_sop_producer_receipts') && Boolean(this.db.prepare('SELECT node_run_id FROM drama_sop_producer_receipts WHERE project_id=? AND execution_id=? AND materials_json IS NOT NULL').get(v.project_id, v.execution_id)); }
    private event(project: string, run: string, key: string, request: string, type: string, payload: unknown) { this.db.prepare('INSERT INTO drama_sop_governance_events VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(), project, run, key, request, type, JSON.stringify(payload), new Date().toISOString()); }
    getAcceptanceStandard(project:string,runId:string,sha?:string):SopAcceptanceStandard|null {
        if(!this.ready())return null;
        const rows=this.db.prepare("SELECT * FROM drama_sop_governance_events WHERE project_id=? AND run_id=? AND event_type='acceptance_standard_set' ORDER BY rowid DESC").all(project,runId);
        for(const row of rows){const event=JSON.parse(String(row.event_json)),record=SopAcceptanceStandard.parse(event.standard),input=SopAcceptanceStandardSetRequest.parse(event.input),{standard_sha256,...body}=record;if(record.project_id!==project||record.run_id!==runId||snapshotHash(body)!==standard_sha256||row.request_sha256!==snapshotHash({project,runId,input})||record.source_revision!==input.expected_revision||record.user_authorization_id!==input.authorization_id||record.standard!==input.standard||record.operator_id!==event.operator?.operator_id||record.operator_authorization_id!==event.operator?.authorization_id)deny('ACCEPTANCE_STANDARD_INTEGRITY');if(!sha||standard_sha256===sha)return record;}return null;
    }
    setAcceptanceStandard(project:string,runId:string,raw:SopAcceptanceStandardSetRequest,actor:Operator):SopAcceptanceStandard {
        if(!this.ready())deny('MIGRATION_37_REQUIRED');const input=SopAcceptanceStandardSetRequest.parse(raw),request=snapshotHash({project,runId,input});
        if(!actor.operator_id||!actor.authorization_id||authorizationExpired(actor.expires_at,this.now()))deny('ACCEPTANCE_OPERATOR');
        return this.tx(()=>{const prior=this.db.prepare('SELECT * FROM drama_sop_governance_events WHERE project_id=? AND run_id=? AND idempotency_key=?').get(project,runId,'acceptance-standard:'+input.idempotency_key);if(prior){if(prior.request_sha256!==request)deny('ACCEPTANCE_KEY_CONFLICT');const result=SopAcceptanceStandard.parse(JSON.parse(String(prior.event_json)).standard);if(this.getAcceptanceStandard(project,runId,result.standard_sha256)?.standard_sha256!==result.standard_sha256)deny('ACCEPTANCE_STANDARD_INTEGRITY');return result;}
            const run=this.run(project,runId);if(run.revision!==input.expected_revision||['canceled','completed'].includes(run.status)||!['V1','C1','E1'].includes(run.current_stage))deny('ACCEPTANCE_RUN_SCOPE');
            for(const stage of run.stages){for(const execution of this.executions(project,runId,stage.stage)){if(['prepared','submitted','submission_unknown'].includes(execution.status)||execution.status!=='validated'&&this.roundState(execution)!=='confirmed')deny('ACCEPTANCE_EXECUTION_ACTIVE');if(this.table('graph_jobs')&&execution.jobs.some(j=>j.job_id&&!['succeeded','failed','canceled'].includes(String(this.db.prepare('SELECT status FROM graph_jobs WHERE job_id=?').get(j.job_id)?.status))))deny('ACCEPTANCE_EXECUTION_ACTIVE');}
                if(this.table('drama_sop_review_jobs'))for(const job of this.db.prepare("SELECT * FROM drama_sop_review_jobs WHERE project_id=? AND run_id=? AND stage=? AND (status='pending' OR status='unknown' AND stage IN ('V1','C1','E1') AND closure_sha256=?)").all(project,runId,stage.stage,stage.closure_sha256))if(job.status==='pending'||!this.replacedUnknownReview(job,stage))deny('ACCEPTANCE_REVIEW_ACTIVE');
            }
            if(this.table('drama_sop_checkpoint_jobs')&&this.db.prepare("SELECT job_id FROM drama_sop_checkpoint_jobs WHERE project_id=? AND run_id=? AND status IN ('pending','unknown')").get(project,runId))deny('ACCEPTANCE_REVIEW_ACTIVE');
            const body={schema:'sop-acceptance-standard-v1' as const,project_id:project,run_id:runId,standard:input.standard,stages:['V1','C1','E1'] as ['V1','C1','E1'],source_revision:run.revision,operator_id:actor.operator_id,operator_authorization_id:actor.authorization_id,user_authorization_id:input.authorization_id,created_at:new Date(this.now()).toISOString()},record=SopAcceptanceStandard.parse({...body,standard_sha256:snapshotHash(body)});
            this.event(project,runId,'acceptance-standard:'+input.idempotency_key,request,'acceptance_standard_set',{standard:record,input,operator:actor});return record;
        });
    }
    private addRound(v: ReturnType<typeof SopStageExecution.parse>, source: 'historical' | 'admission') { const old = this.db.prepare('SELECT * FROM drama_sop_content_rounds WHERE project_id=? AND run_id=? AND stage=? AND execution_id=?').get(v.project_id, v.sop_run_id, v.stage, v.execution_id); if (old) {
        if (old.request_sha256 !== snapshotHash({ request: v.request_sha256, profile: v.profile_sha256 }))
            deny('ROUND_EXECUTION_CHANGED');
        return Number(old.round);
    } const n = Number(this.db.prepare('SELECT COALESCE(MAX(round),-1)+1 AS n FROM drama_sop_content_rounds WHERE project_id=? AND run_id=? AND stage=?').get(v.project_id, v.sop_run_id, v.stage)!.n), sha = snapshotHash({ request: v.request_sha256, profile: v.profile_sha256 }); this.db.prepare('INSERT INTO drama_sop_content_rounds VALUES(?,?,?,?,?,?,?,?)').run(v.project_id, v.sop_run_id, v.stage, v.execution_id, n, sha, source, new Date().toISOString()); this.event(v.project_id, v.sop_run_id, 'content-round:' + v.execution_id, sha, 'content_round_claimed', { execution_id: v.execution_id, stage: v.stage, round: n, profile_sha256: v.profile_sha256, source, unknown_not_released: true }); return n; }
    private backfill(project: string, run: string, stage: string) { for (const v of this.executions(project, run, stage))
        if (this.intent(v))
            this.addRound(v, 'historical'); }
    setPolicy(project: string, runId: string, raw: SopReworkPolicySetRequest, actor: Operator): SopReworkPolicy { if (!this.ready())
        deny('MIGRATION_37_REQUIRED'); const input = SopReworkPolicySetRequest.parse(raw), sha = snapshotHash({ project, runId, input }); if (!actor?.operator_id || !actor.authorization_id || authorizationExpired(actor.expires_at,this.now()) || authorizationExpired(input.expires_at,this.now()) || (actor.expires_at != null && (input.expires_at == null || Date.parse(input.expires_at) > Date.parse(actor.expires_at))) || new Set(input.stages).size !== input.stages.length)
        deny('OPERATOR_OR_POLICY_EXPIRY'); return this.tx(() => { const prior = this.db.prepare('SELECT * FROM drama_sop_governance_events WHERE project_id=? AND run_id=? AND idempotency_key=?').get(project, runId, 'policy:' + input.idempotency_key); if (prior) {
        if (prior.request_sha256 !== sha)
            deny('POLICY_IDEMPOTENCY_CONFLICT');
        return SopReworkPolicy.parse(JSON.parse(String(prior.event_json)).policy);
    } const run = this.run(project, runId); if (run.revision !== input.expected_revision)
        deny('POLICY_STALE_REVISION'); if (run.stages.some(s => input.stages.includes(s.stage) && s.status === 'accepted' && (s.selection || s.lineage_proof || s.acceptance_basis === 'policy_best_available' || s.acceptance_basis === 'policy_frozen_derivation')))
        deny('POLICY_CHANGE_REQUIRES_QUALIFIED_STAGE_INVALIDATION'); const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM drama_sop_rework_policies WHERE project_id=? AND run_id=?').get(project, runId)!.n); const body = { sequence, schema: 'sop-rework-policy-v1' as const, policy_id: 'sop_rework_policy_' + randomUUID(), project_id: project, run_id: runId, authorization_id: input.authorization_id, expires_at: input.expires_at, stages: input.stages, max_content_reworks: 3 as const, max_repairs: 3 as const, selection_basis: input.selection_basis, source_revision: run.revision, operator_id: actor.operator_id, operator_authorization_id: actor.authorization_id, created_at: new Date().toISOString() }, policy = SopReworkPolicy.parse({ ...body, policy_sha256: snapshotHash(body) }); this.db.prepare('INSERT INTO drama_sop_rework_policies VALUES(?,?,?,?,?)').run(project, runId, policy.policy_sha256, JSON.stringify(policy), sequence); for (const stage of policy.stages)
        this.backfill(project, runId, stage); this.event(project, runId, 'policy:' + input.idempotency_key, sha, 'policy_activated', { policy, input, operator: actor }); return policy; }); }
    getEffectivePolicy(project: string, runId: string, stage?: DramaSopStage): SopReworkPolicy | null { if (!this.ready())
        return null; const rows = this.db.prepare('SELECT * FROM drama_sop_rework_policies WHERE project_id=? AND run_id=? ORDER BY seq DESC').all(project, runId); for (const row of rows) {
        const policy = SopReworkPolicy.parse(JSON.parse(String(row.policy_json))), { policy_sha256, ...body } = policy;
        if (policy.project_id !== project || policy.run_id !== runId || policy.sequence !== row.seq || policy_sha256 !== row.policy_sha256 || snapshotHash(body) !== policy_sha256)
            deny('POLICY_INTEGRITY');
        if (stage && !policy.stages.includes(stage))
            continue;
        if (authorizationExpired(policy.expires_at,this.now()))
            deny('POLICY_EXPIRED');
        return policy;
    } return null; }
    private roundState(v: ReturnType<typeof SopStageExecution.parse>) {
        let unknown = false, pending = ['submitted'].includes(v.status);
        if (this.table('drama_sop_cloud_tasks') && this.table('graph_provider_tasks')) {
            for (const row of this.db.prepare('SELECT c.state AS child_state,p.state AS provider_state FROM drama_sop_cloud_tasks c LEFT JOIN graph_provider_tasks p ON p.node_run_id=c.child_run_id WHERE c.project_id=? AND c.execution_id=?').all(v.project_id, v.execution_id)) {
                if (row.provider_state === 'unknown' || row.child_state === 'submission_unknown' && row.provider_state !== 'succeeded')
                    unknown = true;
                if (['submitted', 'submitting'].includes(String(row.provider_state)) || row.child_state === 'running' || row.child_state === 'prepared' && pending)
                    pending = true;
            }
        }
        if (this.table('drama_sop_producer_jobs') && this.db.prepare("SELECT graph_job_id FROM drama_sop_producer_jobs WHERE project_id=? AND execution_id=? AND state='submission_unknown'").get(v.project_id, v.execution_id))
            unknown = true;
        return unknown ? 'unknown' as const : pending ? 'pending' as const : 'confirmed' as const;
    }
    /** Counting only: source/CAS verification remains the review authority's job. */
    private replacedUnknownReview(job: Record<string, unknown>, current: DramaSopRun['stages'][number]): boolean {
        if (current.stage !== 'V1' || !this.table('drama_sop_review_abandon_permits') || !String(job.phase).startsWith('cross:') || current.reviews.length < 2 || !['primary', 'cross'].every(role => current.reviews.some(r => r.role === role)) || current.reviews.some(r => !r.source_verified || r.closure_sha256 !== current.closure_sha256 || r.decision === 'cannot_judge')) return false;
        const member = (refs: unknown[], ref: unknown) => refs.some(r => snapshotHash(r) === snapshotHash(ref));
        try {
            if (current.reviews.some(r => !member(current.review_receipts, r.receipt))) return false;
            let cursor = job; const seen = new Set<string>();
            for (let hop = 0; hop < 2; hop++) {
                const id = String(cursor.job_id); if (seen.has(id) || cursor.status !== 'unknown') return false; seen.add(id);
                const oldRefs = JSON.parse(String(cursor.receipt_json));
                if (!Array.isArray(oldRefs) || oldRefs.length !== 1 || member(current.review_receipts, oldRefs[0]) || current.reviews.some(r => snapshotHash(r.receipt) === snapshotHash(oldRefs[0]))) return false;
                const permit = this.db.prepare("SELECT * FROM drama_sop_review_abandon_permits WHERE original_job_id=? AND project_id=? AND run_id=? AND stage=? AND closure_sha256=? AND phase='cross' AND status='consumed'").get(id, String(job.project_id), String(job.run_id), String(job.stage), String(job.closure_sha256));
                if (!permit?.replacement_job_id) return false;
                const request = JSON.parse(String(permit.request_json)).input;
                if (snapshotHash(request) !== permit.request_sha256 || request.job_id !== id || request.session_id !== cursor.session_id || request.stage !== 'V1' || request.role !== 'cross' || request.closure_sha256 !== job.closure_sha256) return false;
                const next = this.db.prepare('SELECT * FROM drama_sop_review_jobs WHERE job_id=?').get(String(permit.replacement_job_id));
                if (!next || next.project_id !== job.project_id || next.run_id !== job.run_id || next.stage !== job.stage || next.closure_sha256 !== job.closure_sha256 || !String(next.phase).startsWith('cross:') || seen.has(String(next.job_id))) return false;
                if (next.status === 'succeeded') {
                    const refs = JSON.parse(String(next.receipt_json));
                    return Array.isArray(refs) && refs.length === 1 && member(current.review_receipts, refs[0]) && current.reviews.some(r => r.role === 'cross' && r.source_verified && r.closure_sha256 === job.closure_sha256 && r.decision !== 'cannot_judge' && snapshotHash(r.receipt) === snapshotHash(refs[0]));
                }
                cursor = next;
            }
        } catch { return false; }
        return false;
    }
    getReworkState(project: string, runId: string, stage: DramaSopStage, options?: { readOnly: boolean }): SopReworkState { const policy = this.getEffectivePolicy(project, runId, stage); if (policy && !options?.readOnly)
        this.tx(() => this.backfill(project, runId, stage)); const vs = policy ? this.executions(project, runId, stage) : [], rows = policy ? this.db.prepare('SELECT * FROM drama_sop_content_rounds WHERE project_id=? AND run_id=? AND stage=? ORDER BY round').all(project, runId, stage) : [];
        if (options?.readOnly) for (const v of vs) if (this.intent(v)) {
            const request = snapshotHash({ request: v.request_sha256, profile: v.profile_sha256 }), existing = rows.find(row => row.execution_id === v.execution_id);
            if (existing) { if (existing.request_sha256 !== request) deny('ROUND_EXECUTION_CHANGED'); continue; }
            // Unpersisted historical rounds use their execution time; only the explicit writer records a backfill event time.
            rows.push({ execution_id: v.execution_id, round: Math.max(-1, ...rows.map(row => Number(row.round))) + 1, request_sha256: request, source: 'historical', created_at: v.created_at });
        }
        const rounds = rows.map(row => { const v = vs.find(v => v.execution_id === row.execution_id); if (!v)
        deny('ROUND_ORIGIN_MISSING'); return { execution_id: String(row.execution_id), round: Number(row.round), request_sha256: String(row.request_sha256), source: row.source as 'historical' | 'admission', created_at: String(row.created_at), state: this.roundState(v!) }; }), repair_count = Math.max(0, rounds.length - 1), active_execution_ids = rounds.filter(r => r.state === 'pending').map(r => r.execution_id), unresolved_execution_ids = rounds.filter(r => r.state === 'unknown').map(r => r.execution_id); const current = this.run(project, runId).stages.find(s => s.stage === stage); if (policy && current?.closure_sha256 && this.table('drama_sop_review_jobs'))
        for (const job of this.db.prepare("SELECT * FROM drama_sop_review_jobs WHERE project_id=? AND run_id=? AND stage=? AND closure_sha256=? AND status IN ('pending','unknown')").all(project, runId, stage, current.closure_sha256)) {
            const id = 'review:' + String(job.job_id);
            if (job.status === 'pending')
                active_execution_ids.push(id);
            else if (!this.replacedUnknownReview(job, current))
                unresolved_execution_ids.push(id);
        } return SopReworkState.parse({ schema: 'sop-rework-state-v1', project_id: project, run_id: runId, stage, policy_sha256: policy?.policy_sha256 ?? null, max_content_reworks: 3, repair_count, limit_reached: repair_count >= 3, selection_ready: Boolean(policy && repair_count >= 3 && !active_execution_ids.length && !unresolved_execution_ids.length), active_execution_ids, unresolved_execution_ids, rounds }); }
    assertAdmission(project: string, runId: string, stage: DramaSopStage, executionId: string, options: {
        claim: boolean;
    }): void { if (!this.getEffectivePolicy(project, runId, stage))
        return; this.tx(() => { this.backfill(project, runId, stage); const run = this.run(project, runId), v = this.executions(project, runId, stage).find(v => v.execution_id === executionId); if (!v)
        deny('ADMISSION_EXECUTION_MISSING'); if (v!.expected_revision !== run.revision || run.current_stage !== stage || ['canceled', 'completed'].includes(run.status) || v!.cancellation_receipts?.length)
        deny('ADMISSION_IDENTITY'); const existing = this.db.prepare('SELECT * FROM drama_sop_content_rounds WHERE project_id=? AND run_id=? AND stage=? AND execution_id=?').get(project, runId, stage, executionId); if (existing) {
        if (existing.request_sha256 !== snapshotHash({ request: v!.request_sha256, profile: v!.profile_sha256 }))
            deny('ROUND_EXECUTION_CHANGED');
        return;
    } const count = Number(this.db.prepare('SELECT COUNT(*) AS n FROM drama_sop_content_rounds WHERE project_id=? AND run_id=? AND stage=?').get(project, runId, stage)!.n); if (count >= 4)
        deny('CONTENT_REWORK_LIMIT_3'); if (options.claim)
        this.addRound(v!, 'admission'); }); }
    getCandidateSnapshots(project: string, runId: string, stage: DramaSopStage): SopCandidateSnapshot[] { const run = this.run(project, runId), index = run.stages.findIndex(s => s.stage === stage), parents = run.stages.slice(0, index); if (index < 0 || parents.some(s => s.status !== 'accepted' || !s.seal_sha256))
        return []; const seals = parents.map(s => s.seal_sha256!), seen = new Set<string>(), out: SopCandidateSnapshot[] = []; for (const row of this.db.prepare('SELECT * FROM drama_sop_commands WHERE project_id=? AND run_id=? ORDER BY created_at,command_key').all(project, runId)) {
        const snapshot = DramaSopRun.parse(JSON.parse(String(row.result_json)));
        if (snapshot.project_id !== project || snapshot.run_id !== runId)
            deny('CANDIDATE_COMMAND_IDENTITY');
        const s = snapshot.stages.find(s => s.stage === stage);
        if (!s || s.selection || s.lineage_proof || s.acceptance_basis === 'policy_best_available' || s.acceptance_basis === 'policy_frozen_derivation' || s.validation?.status !== 'passed' || !s.outputs.length || !s.closure_sha256 || s.reviews.length < 2 || s.reviews.some(r => !r.source_verified) || new Set(s.reviews.map(r => r.role)).size < 2 || snapshotHash(s.parent_seals) !== snapshotHash(seals))
            continue;
        const signature = snapshotHash({ outputs: s.outputs, closure: s.closure_sha256, validation: s.validation, reviews: s.reviews, review_receipts: s.review_receipts, approved_requirement_ids: s.approved_requirement_ids, parents: seals });
        if (seen.has(signature))
            continue;
        seen.add(signature);
        out.push({ snapshot_id: snapshotHash({ command_key: row.command_key, stage: s, source_revision: snapshot.revision }), source_revision: snapshot.revision, created_at: String(row.created_at), stage: s, parent_seals: seals });
    } return out; }
}
