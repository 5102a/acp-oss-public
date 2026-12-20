import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { PlatformError } from "@acp/contract";
import {
  DRAMA_SOP_STAGES, DRAMA_SOP_REQUIRED_SLOTS, DramaSopPlan, DramaSopRun, SopStageExecution,
  type DramaSopArtifactRef, type DramaSopOutput, type DramaSopStage, type DramaSopStageRecord,
} from "@acp/contract/sop";
import { DramaSopService, type DramaSopDependencies, type LoadedArtifact } from "../src/sop/service.ts";
import { snapshotHash } from "../src/execution/json-snapshot.ts";
import { SqliteDramaSopRepository } from "../src/sop/repo.ts";
import { DramaSopWizardService } from "../src/sop/wizard-service.ts";
import { registerDramaSopRoutes } from "../src/sop/routes/drama-sop.ts";
import { registerRequestBoundary } from "../src/api/request-boundary.ts";
import { registerHumanOnlyGuard } from "../src/api/human-only.ts";
import { TEST_HUMAN_TOKEN } from "../../../tests/helpers/human-token.ts";

export const START_MS = Date.parse("2026-11-11T08:00:00.000Z");
export const PROJECT = "project";

/** A run built by hand (no state machine): every stage pending unless `stages` says otherwise. */
export function plainRun(options: { current_stage?: DramaSopStage; status?: DramaSopRun["status"]; stages?: Partial<Record<DramaSopStage, Partial<DramaSopStageRecord>>>; created_at?: string; updated_at?: string; revision?: number; project_id?: string; run_id?: string } = {}): DramaSopRun {
  const ref = { material_id: "material", revision: 1, sha256: "a".repeat(64) }, created = options.created_at ?? new Date(START_MS).toISOString();
  return DramaSopRun.parse({ schema: "drama-sop-run-v1", run_id: options.run_id ?? "run", project_id: options.project_id ?? PROJECT, revision: options.revision ?? 0, plan_ref: ref, baseline_ref: ref,
    plan: { schema: "drama-sop-plan-v1", project_id: options.project_id ?? PROJECT, baseline: ref, baseline_id: "baseline", baseline_sha256: ref.sha256, policy_version: "test",
      stages: DRAMA_SOP_STAGES.map(stage => ({ stage, required_output_slots: DRAMA_SOP_REQUIRED_SLOTS[stage], required_reviewer_roles: [], required_approval_ids: [] })) },
    current_stage: options.current_stage ?? "B0", status: options.status ?? "ready", created_at: created, updated_at: options.updated_at ?? created,
    stages: DRAMA_SOP_STAGES.map(stage => ({ stage, status: "pending", started: false, attempt: 0, parent_seals: [], outputs: [], validation: null, review_receipts: [], reviews: [],
      approved_requirement_ids: [], closure_sha256: null, seal_sha256: null, reason: "", human_exception: null, ...options.stages?.[stage] })) });
}
export const accepted = (stage: DramaSopStage, extra: Partial<DramaSopStageRecord> = {}): Partial<DramaSopStageRecord> => ({ status: "accepted", started: true, attempt: 1,
  outputs: DRAMA_SOP_REQUIRED_SLOTS[stage].map(slot => ({ slot, artifact: { material_id: `${stage}-${slot}`, revision: 1, sha256: createHash("sha256").update(`${stage}-${slot}`).digest("hex") } })), ...extra });

/**
 * The real drama SOP state machine over an in-memory store with the product's migration, controlled dependencies (no models, no providers) and the wizard
 * reads on top. `blockCheckpoint(true)` makes A1/E1 wait for the user's page decision; `tick()` moves the clock one minute.
 */
export function wizardFixture() {
  const db = new DatabaseSync(":memory:"); db.exec(readFileSync("packages/runtime/migrations/0031-drama-sop.sql", "utf8"));
  const materials = new Map<string, LoadedArtifact>(); let serial = 0, blocked: boolean | "A1" | "E1" = false, clock = START_MS, projectStatus = "active"; const humanApprovals = new Set<string>();
  const put = (value: unknown, mime = "application/json"): DramaSopArtifactRef => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), ref = { material_id: `material-${++serial}`, revision: 1, sha256: createHash("sha256").update(bytes).digest("hex") };
    materials.set(ref.material_id, { ref, project_id: PROJECT, bytes, mime_type: mime, source_verified: true }); return ref;
  };
  const repo = new SqliteDramaSopRepository(db);
  const wizard = new DramaSopWizardService({ db, runs: repo, cas: { readMaterialV2Bytes: id => { const item = materials.get(id); if (!item) throw new Error("missing"); return { bytes: item.bytes, mime: item.mime_type }; } },
    projects: { getProject: () => ({ name: "示例短剧" }), listProjects: () => [{ project_id: PROJECT, name: "示例短剧", status: projectStatus }] }, now: () => clock });
  const deps: DramaSopDependencies = { wizard, artifactReader: { read: (_project, ref) => { const item = materials.get(ref.material_id); if (!item) throw new Error("source absent"); return item; } }, baselineAuthority: { requireCurrent: () => true },
    checkpoints: { fingerprint: () => "checkpoint-fixture", humanApproved: (_project: string, _run: string, stage: string) => humanApprovals.has(stage), require: async (context: { stage: string }) => { if (blocked && ["A1", "E1"].includes(context.stage) && (blocked === true || blocked === context.stage)) throw new Error(`SOP_CHECKPOINT_REQUIRED:${context.stage}:blocked`); } } as never,
    validator: { validate: context => ({ status: "passed", source_fingerprint: context.closure_sha256, checks: [{ check_id: "fixture-check", passed: true, evidence: [], reason: "controlled fixture" }] }) } };
  const service = new DramaSopService(repo, deps, () => new Date(clock).toISOString());
  const baseline = put({ production_bible: { characters: [] } });
  const plan = DramaSopPlan.parse({ schema: "drama-sop-plan-v1", project_id: PROJECT, baseline, baseline_id: "baseline", baseline_sha256: baseline.sha256, policy_version: "fixture",
    stages: DRAMA_SOP_STAGES.map(stage => ({ stage, required_output_slots: DRAMA_SOP_REQUIRED_SLOTS[stage], required_reviewer_roles: [], required_approval_ids: [], allow_soft_semantic_exception: false, allow_user_arbitration: !["B0", "D1"].includes(stage) })) });
  const planRef = put(plan);
  const tick = (minutes = 1) => { clock += minutes * 60_000; };
  const action = (run: DramaSopRun) => { tick(); return { expected_revision: run.revision, idempotency_key: `command-${++serial}` }; };
  const documents = (stage: DramaSopStage, slot: string): DramaSopArtifactRef => {
    if (slot === "baseline") return baseline;
    if (slot === "script") return put("# 示例短剧\n\n第一场：旧车站门外，冬夜。角色甲推门而入。\n", "text/markdown");
    if (slot === "segments") return put({ schema: "drama-sop-segments-v1", segments: [{ id: "S01", duration_sec: 44.8, action: "角色甲推门走入冬夜，回头张望旧车站" }, { id: "S02", duration_sec: 44.8, action: "角色乙接过信，指尖发抖" }] });
    // The shapes the Runtime really writes (cloud-stage-producer.ts, media-stage-producer.ts): the A1 manifest and the S1 storyboards are JSON documents whose bindings
    // reference real image and audio materials, F1 writes the SAME picture into first_frame and first_panel of every segment, V1/E1 write real video outputs.
    if (slot === "assets") return put({ schema: "drama-sop-assets-v1", bindings: [
      { kind: "character", logical_id: "角色甲", state_id: "default", artifact: picture("角色甲/default") }, { kind: "character", logical_id: "角色甲", state_id: "wounded", artifact: picture("角色甲/wounded") },
      { kind: "character", logical_id: "角色乙", state_id: "default", artifact: picture("角色乙/default") }, { kind: "scene", logical_id: "旧车站", artifact: picture("旧车站") }, { kind: "scene", logical_id: "冬日小路", artifact: picture("冬日小路") },
      { kind: "prop", logical_id: "密信", artifact: picture("密信") }, { kind: "voice", logical_id: "角色甲", artifact: put(Buffer.from("voice/角色甲"), "audio/wav"), synthesis_text: "信在这里。" }] });
    if (slot === "storyboard") return put({ schema: "drama-sop-storyboards-v1", scope: "single_panel_per_segment_only", storyboards: ["S01", "S02"].map(id => { const image = board(id); return { segment_id: id, image, panels: [{ index: 1, characters: [], character_states: {}, speakers: [], region: [0, 0, 576, 1024], artifact: image }] }; }) });
    const firstPanel = /^(first_frame|first_panel)(:(.+))?$/.exec(slot);
    if (firstPanel) return board(firstPanel[3] ?? "S01");
    return put(slot === "episode" ? Buffer.from("episode-mp4") : { stage, slot }, slot === "video" || slot.startsWith("video:") || slot === "episode" ? "video/mp4" : "application/json");
  };
  /** A picture material (PNG mime); the same name gives the same bytes in a NEW material, as F1's copy of an S1 board is. */
  const picture = (name: string): DramaSopArtifactRef => put(Buffer.from(`picture/${name}`), "image/png");
  const board = (segment: string): DramaSopArtifactRef => picture(`board/${segment}`);
  const outputs = (run: DramaSopRun): DramaSopOutput[] => {
    const stage = run.current_stage, slots = [...DRAMA_SOP_REQUIRED_SLOTS[stage], ...(stage === "V1" ? ["video:S02", "segment_contract:S02"] : []), ...(stage === "F1" ? ["first_frame:S02", "first_panel:S02"] : [])];
    return slots.map(slot => ({ slot, artifact: documents(stage, slot) }));
  };
  const create = () => service.create({ project_id: PROJECT, plan: planRef, idempotency_key: "create" });
  /** start + validate the current stage (technical-only acceptance); the run stays on that stage until advanced. */
  const complete = async (run: DramaSopRun) => { run = await service.start(PROJECT, run.run_id, action(run)); return service.validate(PROJECT, run.run_id, { ...action(run), outputs: outputs(run) }); };
  const advance = (run: DramaSopRun) => service.advance(PROJECT, run.run_id, action(run));
  /** Runs the stages before `target` to the end (each started, validated, advanced) and leaves the run ready on `target`. */
  const until = async (target: DramaSopStage) => { let run = await create(); while (run.current_stage !== target) { run = await complete(run); run = await advance(run); } return run; };
  const server = async () => {
    const app = Fastify(); registerRequestBoundary(app);
    app.setErrorHandler((error, _req, reply) => { if (error instanceof PlatformError) return reply.code(error.httpStatus).send(error.toEnvelope()); return reply.code(500).send({ code: "INTERNAL_ERROR", message: String((error as Error).message) }); });
    registerHumanOnlyGuard(app, TEST_HUMAN_TOKEN); registerDramaSopRoutes(app, service); return app;
  };
  const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  /** An execution row (and optionally its cloud tasks) as the executor leaves them. */
  const profile = (stage: DramaSopStage, tasks: unknown[] = []) => ({ schema: "drama-sop-execution-profile-v1", profile_id: `profile-${stage}`, project_id: PROJECT, stage, baseline_sha256: "b".repeat(64), graph_revision: 1, graph_sha256: "c".repeat(64),
    ...(tasks.length ? { cloud_plan: { schema: "drama-sop-cloud-plan-v1", tasks } } : {}), nodes: [{ node_id: "node", snapshot_sha256: "d".repeat(64) }], outputs: [{ slot: DRAMA_SOP_REQUIRED_SLOTS[stage][0]!, node_id: "node", port: "out" }] });
  const cloudTask = (key: string, region: "cn" | "international", role: string, logical: string, extra: Record<string, unknown> = {}) => ({ task_key: key, workflow_sha256: "e".repeat(64),
    workflow_node: { id: `wf-${key}`, kind: "workflow", title: key, params: { runninghub_region: region, runninghub_workflow_id: "123456789012345" }, ports: [] }, input_bindings: [],
    expected_outputs: [{ port: "out", mime: role === "video" ? "video/mp4" : "image/png", role, logical_id: logical, ...extra }] });
  const insertExecution = (run: DramaSopRun, stage: DramaSopStage, id: string, status: SopStageExecution["status"], options: { tasks?: unknown[]; expected_revision?: number; attempt?: number; job_id?: string; revoked?: boolean } = {}) => {
    const at = new Date(clock).toISOString(), value = SopStageExecution.parse({ schema: "drama-sop-stage-execution-v1", execution_id: id, project_id: PROJECT, sop_run_id: run.run_id, stage, attempt: options.attempt ?? 1,
      expected_revision: options.expected_revision ?? run.revision, profile: profile(stage, options.tasks), profile_sha256: "f".repeat(64), command_key: `exec-${id}`, request_sha256: "1".repeat(64), authorization_sha256: "2".repeat(64), parent_seals: [],
      jobs: [{ node_id: "node", idempotency_key: `sop:${id}:0`, snapshot: {}, job_id: options.job_id ?? null, submission_intent: Boolean(options.job_id) }], status,
      ...(options.revoked ? { cancellation_receipts: [{ node_id: "node", job_id: options.job_id ?? null, status: "canceled", graph_job_status: "canceled", backend_confirmation: "existing_graph_cancel_path", error: null, at }] } : {}), outputs: [], validation_revision: null, error: status === "failed" ? "云端报错" : null, created_at: at, updated_at: at });
    db.prepare("INSERT INTO drama_sop_stage_executions(execution_id,project_id,sop_run_id,stage,attempt,command_key,request_sha256,state_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(id, PROJECT, run.run_id, stage, value.attempt, value.command_key, value.request_sha256, JSON.stringify(value), at, at);
    return value;
  };
  const cloudTables = () => {
    db.exec(`CREATE TABLE drama_sop_cloud_tasks (child_run_id TEXT PRIMARY KEY, execution_id TEXT, project_id TEXT, sop_run_id TEXT, stage TEXT, task_key TEXT, state TEXT, error TEXT, created_at TEXT, updated_at TEXT, node_json TEXT);
      CREATE TABLE drama_sop_rh_budget_reservations (child_run_id TEXT PRIMARY KEY, project_id TEXT, actual_micros INTEGER);
      CREATE TABLE graph_jobs (job_id TEXT PRIMARY KEY, status TEXT);`);
    return {
      job: (jobId: string, status: string) => { db.prepare("INSERT INTO graph_jobs VALUES(?,?)").run(jobId, status); },
      task: (runId: string, child: string, executionId: string, stage: DramaSopStage, key: string, state: string, region: "cn" | "international", micros: number | null = null) => {
        const at = new Date(clock).toISOString();
        db.prepare("INSERT INTO drama_sop_cloud_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(child, executionId, PROJECT, runId, stage, key, state, null, at, at, JSON.stringify({ params: { runninghub_region: region } }));
        if (micros !== null) db.prepare("INSERT INTO drama_sop_rh_budget_reservations VALUES(?,?,?)").run(child, PROJECT, micros);
      },
    };
  };
  /**
   * What the checkpoint-approve route leaves behind (checkpoints.ts finish()): a job row with the decision and a receipt document that names the bundle the user decided
   * (its closure and parent seals) under the policy in force. By default the bundle is the one the run holds now at `stage`; `closure` and `policy` aim it elsewhere.
   */
  const recordCheckpointDecision = (runId: string, stage: "A1" | "E1", status: "approved" | "rejected", options: { actor?: "human" | "demo_agent_delegate"; closure?: string; policy?: string } = {}) => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drama_sop_checkpoint_jobs'").get()) db.exec(readFileSync("packages/runtime/migrations/0039-sop-checkpoints.sql", "utf8"));
    const record = repo.get(PROJECT, runId)!.stages[DRAMA_SOP_STAGES.indexOf(stage)]!, closure = options.closure ?? record.closure_sha256!;
    const policy = options.policy ?? snapshotHash({ schema: "sop-checkpoint-default-production-v1", project_id: PROJECT, run_id: runId });
    const bundleSha = createHash("sha256").update(`bundle:${closure}:${record.attempt}:${++serial}`).digest("hex");
    const receipt = put({ schema: "sop-checkpoint-approval-v1", bundle: { schema: "sop-checkpoint-bundle-v1", project_id: PROJECT, run_id: runId, stage, closure_sha256: closure, parent_seals: record.parent_seals }, bundle_sha256: bundleSha, policy_sha256: policy,
      report: { actor_kind: options.actor ?? "human", decision: status === "approved" ? "approve" : "reject" } }, "application/vnd.acp.sop-checkpoint+json");
    db.prepare("INSERT INTO drama_sop_checkpoint_jobs VALUES(?,?,?,?,?,?,?,?,?,?)").run(`job-${serial}`, PROJECT, runId, stage, bundleSha, policy, status, JSON.stringify({ actor_kind: options.actor ?? "human", artifact: receipt }), null, new Date(clock).toISOString());
    return { bundle_sha256: bundleSha, decided_at: new Date(clock).toISOString() };
  };
  return { db, repo, service, wizard, put, action, complete, advance, until, create, server, changes, tick, now: () => clock, blockCheckpoint: (value: boolean | "A1" | "E1") => { blocked = value; }, humanApprovals, setProjectStatus: (value: string) => { projectStatus = value; }, insertExecution, cloudTask, cloudTables, recordCheckpointDecision };
}
