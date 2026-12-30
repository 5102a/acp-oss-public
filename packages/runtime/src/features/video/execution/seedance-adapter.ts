import { mkdirSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import {
  AvsSafeId, MVShotLedger, PlatformError, SEEDANCE_MODEL, SEEDANCE_TOOL,
  SeedanceClip, SeedanceFault, SeedanceRequest, SeedanceTask, mvSubmissionKey,
} from "@acp/contract";
import type { Store } from "../../../db.ts";
import type { RuntimeService } from "../../../store.ts";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import { PaidSubmissionGate, seedanceRunId } from "../../../execution/paid-submission-gate.ts";
import { ProviderTaskReceipts } from "../../../execution/provider-task-receipts.ts";
import { probeMedia, runTool } from "../media/mv-verify.ts";
import { loadAvsShotLedgers } from "./avs-receipt-ingest.ts";
import { assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";

interface Options {
  runtime: RuntimeService;
  projectId: string;
  workspaceDir: string;
  runTag: string;
  dataDir: string;
  /** Test-only fault injection. Never taken from a graph parameter. */
  fault?: SeedanceFault;
}

interface StoredTask {
  request: SeedanceRequest;
  runTag: string;
  state: SeedanceTask["state"];
  failure: SeedanceFault | null;
  clip?: SeedanceClip;
  sha256?: string;
}

function conflict(message: string): never {
  throw new PlatformError("GRAPH_CONFLICT", message, "核对原任务回执和工作区，禁止自动重提。", 409);
}

const relpathFor = (id: string) => `clips/${id}.mp4`;
const frameCount = (r: SeedanceRequest) => Math.max(1, Math.round(r.fps * r.duration_ms / 1000));

/** This adapter contains no HTTP implementation. The provider intent and the generation
 * claim are durable before FFmpeg starts. A crash with an ambiguous claim never regenerates. */
export class SeedanceAdapter {
  private readonly store: Store;
  private readonly receipts;
  private readonly gate;
  private readonly root;
  private readonly fault;
  constructor(private readonly options: Options) {
    this.store = options.runtime.getStore();
    this.receipts = new ProviderTaskReceipts(this.store);
    this.gate = new PaidSubmissionGate(this.store, { dataDir: options.dataDir });
    this.root = assertSafeAvsWorkspaceRoot(options.workspaceDir);
    this.fault = SeedanceFault.optional().parse(options.fault);
    AvsSafeId.parse(options.runTag);
    if (!this.store.getProject(options.projectId)) conflict("项目不存在");
  }

  private read(id: string): StoredTask {
    const row = this.receipts.get(id);
    if (!row || row.provider !== "seedance_mock" || row.workflow_id !== SEEDANCE_MODEL) conflict("不存在离线镜头任务");
    const task: StoredTask = JSON.parse(row.receipt_json);
    const request = SeedanceRequest.parse(task.request);
    if (task.runTag !== this.options.runTag || id !== seedanceRunId(this.options.projectId, request.idempotency_key) ||
        row.request_hash !== snapshotHash({ request, runTag: task.runTag }) ||
        request.execution_backend !== "seedance_mock" || request.transport !== "offline_mock" || request.paid !== false) {
      conflict("任务快照不匹配");
    }
    return { ...task, request };
  }

  private status(id: string, replayed = false): SeedanceTask {
    const { state, failure } = this.read(id);
    return SeedanceTask.parse({ task_id: id, state, failure, replayed });
  }

  async submit(raw: unknown): Promise<SeedanceTask> {
    const { projectId, runTag } = this.options;
    const params: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const node = { id: "seedance", kind: "tool", params: { ...params, type_id: SEEDANCE_TOOL } };
    const id = seedanceRunId(projectId, String(params.idempotency_key ?? ""));
    return this.store.transaction(() => {
      this.gate.admit({ project_id: projectId, node, node_run_id: id });
      const request = SeedanceRequest.parse(raw);
      if (request.execution_backend !== "seedance_mock" || request.paid !== false || request.transport !== "offline_mock") conflict("仅支持本地模拟");
      const requestHash = snapshotHash({ request, runTag });
      const prior = this.receipts.get(id);
      if (prior) {
        if (prior.request_hash !== requestHash) conflict("幂等键已绑定其他请求");
        return this.status(id, true);
      }
      this.options.runtime.assertProjectWritable(projectId);
      for (const ref of [request.first_frame, ...(request.reference_images ?? [])]) {
        if (!ref) continue;
        const path = resolveInsideAvsWorkspace(this.root, ref.relpath);
        if (!statSync(path).isFile() || sha256Hex(readFileSync(path)) !== ref.sha256) conflict("参考图摘要不符");
      }
      this.store.db.prepare(`INSERT INTO graph_node_runs
        (node_run_id, project_id, node_id, graph_revision, node_hash, status, inputs_json, outputs_json, created_at)
        VALUES (?,?,?,1,?,'running','{}','{}',?)`)
        .run(id, projectId, request.shot_id, requestHash, new Date().toISOString());
      const intent = {
        node_run_id: id, provider: "seedance_mock", workflow_id: SEEDANCE_MODEL, workflow_revision: 1,
        request_hash: requestHash, receipt_json: JSON.stringify({ request, runTag, state: "submitted", failure: null }),
      };
      this.receipts.begin(intent);
      if (this.fault === "network_timeout" || this.fault === "rate_limit_429") {
        throw new PlatformError("ADAPTER_UNAVAILABLE", this.fault, "离线提交故障，未创建任务。", this.fault === "rate_limit_429" ? 429 : 504);
      }
      this.receipts.record(id, "submitted", {}, id);
      if (this.fault === "duplicate_submission_replay") this.receipts.begin(intent);
      return this.status(id, this.fault === "duplicate_submission_replay");
    });
  }

  private finish(id: string, state: "succeeded" | "failed", details: Record<string, unknown>) {
    this.receipts.record(id, state, { ...details, state });
    this.store.db.prepare("UPDATE graph_node_runs SET status=?, outputs_json=?, finished_at=? WHERE node_run_id=?")
      .run(state, JSON.stringify(details), new Date().toISOString(), id);
  }

  async poll(id: string): Promise<SeedanceTask> {
    const request = this.store.transaction(() => {
      const task = this.read(id);
      if (task.state !== "submitted") return null;
      if (this.fault === "async_task_failed") {
        this.finish(id, "failed", { failure: this.fault });
        return null;
      }
      this.receipts.record(id, "submitted", { state: "generating" });
      return task.request;
    });
    if (!request) return this.status(id);
    try {
      const path = resolveInsideAvsWorkspace(this.root, relpathFor(id));
      mkdirSync(dirname(path), { recursive: true });
      const { width, height, fps, seed } = request;
      await runTool("ffmpeg", [
        "-nostdin", "-v", "error", "-n", "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${fps}`,
        "-vf", `hue=h=${seed % 360}`, "-frames:v", String(frameCount(request)), "-an",
        "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p",
        "-metadata", `comment=${snapshotHash(request)}`, path,
      ]);
      if (this.fault === "truncated_corrupt_file") truncateSync(path, 16);
      this.receipts.record(id, "submitted", { state: "ready", sha256: sha256Hex(readFileSync(path)) });
    } catch (error) {
      this.store.transaction(() => this.finish(id, "failed", { failure: "async_task_failed" }));
      throw error;
    }
    return this.status(id);
  }

  async fetch(id: string): Promise<SeedanceClip> {
    const relpath = relpathFor(id);
    const path = resolveInsideAvsWorkspace(this.root, relpath);
    const task = this.store.transaction(() => {
      const current = this.read(id);
      if (current.state === "succeeded") return current;
      if (current.state !== "ready") conflict("镜头尚未生成、已失败或正在核验");
      this.receipts.record(id, "submitted", { state: "verifying" });
      return current;
    });
    if (task.state === "succeeded") {
      const clip = SeedanceClip.parse(task.clip);
      if (clip.relpath !== relpath || sha256Hex(readFileSync(path)) !== clip.sha256) conflict("已核验镜头被改写");
      return clip;
    }
    const r = task.request;
    let clip: SeedanceClip, bytes: Buffer;
    try {
      bytes = readFileSync(path);
      const sha256 = sha256Hex(bytes);
      if (task.sha256 !== sha256) conflict("片段在核验前被改写");
      const probe = await probeMedia(path, { countFrames: true, localMp4: true });
      const v = probe.video[0];
      if (!v || v.width !== r.width || v.height !== r.height || v.fps !== r.fps ||
          v.frames !== frameCount(r) || v.codec !== "h264" || probe.format_comment !== snapshotHash(r) ||
          Math.abs(probe.duration_ms - r.duration_ms) > Math.ceil(1000 / r.fps)) conflict("模拟片段核验失败");
      clip = SeedanceClip.parse({
        shot_id: r.shot_id, asset_id: "clip_" + sha256.slice(0, 32), relpath, sha256, width: v.width, height: v.height,
        fps: v.fps, frames: v.frames, duration_ms: probe.duration_ms,
      });
    } catch (error) {
      this.store.transaction(() => this.finish(id, "failed", { failure: "truncated_corrupt_file" }));
      if (this.fault === "truncated_corrupt_file") rmSync(path, { force: true });
      throw error;
    }
    try {
      this.store.transaction(() => this.register(id, r, clip, bytes));
      return clip;
    } catch (error) {
      // Storage failure is retriable with the same verified bytes. No encoder retry.
      this.receipts.record(id, "submitted", { state: "ready" });
      throw error;
    }
  }

  private register(id: string, request: SeedanceRequest, clip: SeedanceClip, bytes: Buffer) {
    const { projectId, runTag, runtime } = this.options;
    const { shot_id, sha256 } = clip;
    const now = new Date().toISOString();
    const prior = loadAvsShotLedgers(this.store, projectId, runTag).find(item => item.shot_id === shot_id);
    const ledger = prior?.ledger ?? MVShotLedger.parse({
      schema: "mv-shot-ledger-v1", shot_id, performance: "act", state: "planned", input_hash: null,
      keyframe: { status: "ready", paid: false }, attempts: [], versions: [], selected: null, blocked: null,
    });
    const attempt = (ledger.attempts.at(-1)?.attempt ?? 0) + 1;
    const version = (ledger.versions.at(-1)?.version ?? 0) + 1;
    ledger.render_strategy = "ai_video";
    ledger.input_hash = snapshotHash(request);
    ledger.attempts.push({ attempt, idempotency_key: mvSubmissionKey(runTag, shot_id, attempt), status: "succeeded",
      job_id: id, seed: request.seed, fetch: "usable", version, failure: null, started_at: now, finished_at: now });
    ledger.versions.push({ attempt, version, raw_sha256: sha256, deliver_sha256: sha256, syncnet: "not_applicable",
      review: { status: "pending", verdict: null, final_fail_checks: null, consensus_score: null, technical_failures: 0, report_sha256: null } });
    ledger.selected = null;
    ledger.state = "fetched";
    const metadata = {
      model_id: SEEDANCE_MODEL,
      transport: "offline_mock",
      clip_source_kind: "synthetic_mock_clip",
      paid: false,
      render_strategy: "ai_video",
      shot_id,
      task_id: id,
    };
    const material = runtime.registerMaterial({ type_id: "video", mime_type: "video/mp4", project_id: projectId,
      retention_class: "durable", metadata_json: metadata, bytes_base64: bytes.toString("base64") });
    const sources = [request.first_frame, ...(request.reference_images ?? [])].flatMap(i => i ? [i.sha256] : []);
    this.store.insertLineage({ lineage_id: "lin_" + id, material_id: material.material_id, derived_from: JSON.stringify(sources),
      produced_by: "seedance_mock:" + id, input_bindings: JSON.stringify({ ...metadata, input_hash: ledger.input_hash, clip }) });
    this.store.db.prepare(`INSERT INTO mv_shot_ledgers
      (project_id,run_tag,shot_id,state,latest_idempotency_key,ledger_json,rework_shots_json,receipt_sha256,updated_at)
      VALUES (?,?,?,?,?,?,'[]',?,?) ON CONFLICT(project_id,run_tag,shot_id) DO UPDATE SET
      state=excluded.state,latest_idempotency_key=excluded.latest_idempotency_key,ledger_json=excluded.ledger_json,
      receipt_sha256=excluded.receipt_sha256,updated_at=excluded.updated_at`)
      .run(projectId, runTag, shot_id, ledger.state, request.idempotency_key, JSON.stringify(MVShotLedger.parse(ledger)), snapshotHash(clip), now);
    this.finish(id, "succeeded", { clip, material_id: material.material_id, clip_source_kind: "synthetic_mock_clip" });
  }
}
