/**
 * Key frames of the MV autopilot (docs/plans/production-autopilot-20261111.md sections 7.3 and 8.1, `cast.keyframe.Sxx`): one image per shot, made before the storyboard is pushed.
 * t2i shots go through Krea 2 text-to-image, singer_edit shots through the Qwen Image 2.1 edit of the confirmed portrait; both at the 1080p preview size. Every step is keyed by the job row's
 * idempotency key, so a restart or a repeated `start` finds the same image work, the same prepared node and the same GraphJob instead of making a second one. Whatever is paid goes
 * through the paid gate (`authorize` = `PaidSubmissionGate.authorizeForAutopilotGrant`: one slot of the start confirmation, counted once per key and capped), never around it. Without that
 * port the grants count the submission themselves.
 */
import { createHash } from "node:crypto";
import { SINGER_CANDIDATE_SIZES, type MvShotAssets } from "@acp/contract";
import type { MvPreparation } from "@acp/contract/autopilot";
import type { InlineCapabilityService } from "../../../workflows/inline-capability-service.ts";
import type { RuntimeService } from "../../../store.ts";
import type { GraphJobService, GraphJobView } from "../../../graph-job-service.ts";
import type { ImageWorkspaceService } from "../../image/workspace-service.ts";
import { MONEY_OUTCOME_CODES } from "../job-rules.ts";
import type { AutopilotGrants, AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import type { KeyframeResult } from "./director-types.ts";
import { prepareAssetFrame } from "./asset-frame.ts";
import { probeImageDimensions } from "../../../media/image-dimensions.ts";

export interface KeyframePorts {
  runtime: RuntimeService;
  images: () => ImageWorkspaceService | undefined;
  jobs: () => GraphJobService | undefined;
  grants: Pick<AutopilotGrants, "admit">;
  /** The paid gate's `authorizeForAutopilotGrant` behind a function: called after the paid quote and before the submit; throws a PlatformError (a cap code, or a refusal) when the gate says no. */
  authorize?: (input: { production_id: string; project_id: string; node_id: string; idempotency_key: string }) => void | Promise<void>;
  /** The portrait of a ready singer (the source of a singer_edit key frame). */
  portraitOf: (subjectId: string) => { material_id: string; sha256: string } | null;
  preparationOf?: (productionId: string) => MvPreparation | null;
  capabilities?: Pick<InlineCapabilityService, "status">;
  /** How often the open GraphJob is read while `start` waits for it (default 1.5 s) and how long one `start` waits before it hands the row back as running (default 20 minutes). */
  pollMs?: number;
  waitMs?: number;
}

const OPEN_JOB_STATUSES: readonly string[] = ["queued", "running", "reconciling"];
const UNKNOWN_RESULT_CODES = ["PROVIDER_OBSERVATION_EXHAUSTED", "PROVIDER_SUBMISSION_UNKNOWN"];
const RECHECK_MS = 15_000;
const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise(done => {
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const failed = (code: string, message: string, fix: string, retryable = true): JobObservation => ({ state: "failed", outcome: { code, message: message.slice(0, 900), fix, retryable, recoverable: true, issues: [] } });
const held = (code: string, message: string): JobObservation => ({ state: "queued", outcome: { code, message, fix: "在页面上加预算后继续。", retryable: true, recoverable: true, issues: [] } });
const asText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Binding { binding_id: string; mode: string; region?: string; logical_workflow_id?: string; seed_port?: string; saved_api_graph?: Record<string, { class_type: string; inputs: Record<string, unknown> }>; qualification?: { external_task_id: string | null } }
const qualified = (items: readonly Binding[]): Binding[] => items.filter(item => item.qualification?.external_task_id !== null);

/** The Krea 2 text-to-image binding (international site first) or the Qwen Image 2.1 edit binding, by the same rule the singer candidates use. */
export function pickBinding(all: readonly Binding[], route: "t2i" | "singer_edit"): Binding | null {
  const list = qualified(all).filter(item => item.region !== "local").sort((a, b) => Number(b.region === "international") - Number(a.region === "international"));
  if (route === "singer_edit") return list.find(item => item.mode === "edit" && item.logical_workflow_id === "qwen_edit_basic") ?? null;
  return list.find(item => item.mode === "generate" && item.seed_port && item.logical_workflow_id === "krea2_turbo_t2i_i2i"
    && Object.values(item.saved_api_graph ?? {}).some(node => /UNETLoader|CheckpointLoader/u.test(node.class_type) && Object.values(node.inputs).some(value => typeof value === "string" && /krea2.*turbo/iu.test(value)))) ?? null;
}

/**
 * The image work a key frame goes into. A work holds at most IMAGE_WORK_CAP (12) pictures, a hard product cap, so the key frames of one production cannot all share one: each round has its own
 * work (round 1 keeps the first key, so a production already in flight keeps its work), and inside a round the planner rolls over to the next group every IMAGE_WORK_CAP key frame jobs (the
 * precedent is the singer candidates, assets/candidate-generation.ts). The key and the name are fixed by (production, round, group), so a restart finds the same work.
 */
export const keyframeWorkKey = (productionId: string, round: number, group: number): string => `ap-keyframes:${productionId}${round > 1 ? `:r${round}` : ""}${group > 0 ? `:g${group}` : ""}`;
export const keyframeWorkName = (title: string, round: number, group: number, scriptFirst = false): string => `${title} · ${scriptFirst ? "MV图片" : "首帧"}${round > 1 ? ` 第${round}轮` : ""}${group > 0 ? ` 第${group + 1}组` : ""}`.slice(0, 160);

/** A seed in 0..2^32-1 derived from the job's idempotency key: a new attempt (a new key) draws a new seed, the same attempt always the same one. */
export const keyframeSeed = (idempotencyKey: string): number => Number.parseInt(sha(idempotencyKey).slice(0, 8), 16);

export class KeyframeExecutor {
  constructor(private readonly ports: KeyframePorts) {}

  async start(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as { shot_id?: string; route?: "t2i" | "singer_edit"; prompt?: string; singer_subject_id?: string | null; aspect?: "9:16" | "16:9"; work_group?: number; assets?: MvShotAssets; assets_digest?: string };
    const images = this.ports.images(), jobs = this.ports.jobs();
    if (!payload.shot_id || !payload.prompt || (payload.route !== "t2i" && payload.route !== "singer_edit") || (payload.aspect !== "9:16" && payload.aspect !== "16:9") || !production.project_id)
      return failed("KEYFRAME_INTENT_INVALID", "首帧作业缺少镜头、画面描述、路线、画幅或 MV 项目", "平台缺陷：规划器给出的作业不合法。", false);
    if (!images || !jobs) return failed("KEYFRAME_NO_IMAGE_SERVICE", "这个 Runtime 没有图片作品或图任务服务，无法生成首帧", "使用完整装配的 Runtime。", false);
    // Started before (a re-launch after the wait below ran out): the GraphJob exists, nothing is made or paid again; only wait for it.
    const known = job.external_ref?.graph_job_id;
    if (known && payload.shot_id && (payload.aspect === "9:16" || payload.aspect === "16:9")) return this.settled(jobs.get(known), job, payload.shot_id, SINGER_CANDIDATE_SIZES[payload.aspect], context);
    if (!context.acceptingNewWork()) return { state: "queued", not_before_ms: context.now_ms + 30_000, outcome: { code: "RUNTIME_DRAINING", message: "Runtime 正在排空，稍后继续", fix: "不用处理。", retryable: true, recoverable: true, issues: [] }, transport_failure: true };
    let source: { material_id: string; sha256: string } | null = null;
    if (payload.route === "singer_edit" && !payload.assets) {
      source = payload.singer_subject_id ? this.ports.portraitOf(payload.singer_subject_id) : null;
      if (!source) return failed("KEYFRAME_NO_PORTRAIT", "歌手的肖像读不到：它的形象或人物卡不完整", "去歌手库补好形象和人物卡。", false);
    }
    try {
      const ready = payload.assets ? null : new Set((await images.catalog()).bindings.filter(binding => binding.ready).map(binding => binding.binding_id));
      const binding = ready ? pickBinding(images.configuredBindings().filter(binding => ready.has(binding.binding_id)) as unknown as Binding[], payload.route) : null;
      if (!payload.assets && !binding) return failed("KEYFRAME_NO_BINDING", payload.route === "t2i" ? "Krea 2 文生图尚未配置并核验" : "千问图片编辑尚未配置并核验", "检查对应图片工作流；不会自动改用其他模型。", false);
      const round = Math.max(1, job.round);
      let group = Math.max(0, Math.trunc(payload.work_group ?? 0));
      const createWork = () => images.create({ name: keyframeWorkName(production.title, round, group, production.brief.kind === "mv" && production.brief.flow_version === "script_first"), idempotency_key: keyframeWorkKey(production.production_id, round, group) });
      let work = job.external_ref?.image_work_project_id ? { project_id: job.external_ref.image_work_project_id } : createWork();
      const key = job.idempotency_key, size = SINGER_CANDIDATE_SIZES[payload.aspect];
      const submittedBefore = jobs.findSubmission(work.project_id, `${key}:submit`);
      if (submittedBefore) {
        context.record({ graph_job_id: submittedBefore.job_id });
        return await this.settled(submittedBefore, job, payload.shot_id, size, context);
      }
      if (!job.external_ref?.image_work_project_id) {
        while (images.usage(work.project_id).remaining === 0) {
          group += 1;
          work = createWork();
        }
        // 提交前固定作品，重启不能因作品已满而另开作品重复付费。
        context.record({ image_work_project_id: work.project_id });
      }
      const prepared = payload.assets ? await prepareAssetFrame({ runtime: this.ports.runtime, images, jobs, projectId: work.project_id, key, prompt: payload.prompt, seed: keyframeSeed(key), aspect: payload.aspect,
        assets: payload.assets, assets_digest: payload.assets_digest ?? "", preparation: this.ports.preparationOf?.(production.production_id) ?? null, context, ...(this.ports.capabilities ? { capabilities: this.ports.capabilities } : {}) })
        : await images.prepare(work.project_id, { binding_id: binding!.binding_id, prompt: payload.prompt, seed: keyframeSeed(key), aspect: payload.aspect, size, idempotency_key: `${key}:prepare`,
        ...(source ? { source_material_id: source.material_id } : {}) });
      const quote = jobs.paidQuote(work.project_id, prepared.node_id, `${key}:submit`);
      if (quote.paid) {
        if (this.ports.authorize) await this.ports.authorize({ production_id: production.production_id, project_id: work.project_id, node_id: prepared.node_id, idempotency_key: `${key}:submit` });
        else {
          const admission = this.ports.grants.admit(production.project_id, "keyframe", `kf-${sha(job.idempotency_key).slice(0, 16)}`);
          if (!admission.admitted) return held(admission.code, admission.message);
        }
      }
      const submitted = await jobs.submit(work.project_id, prepared.node_id, `${key}:submit`);
      context.record({ graph_job_id: submitted.job_id });
      return await this.settled(submitted, job, payload.shot_id, size, context);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code ?? "KEYFRAME_SUBMIT_FAILED";
      if (MONEY_OUTCOME_CODES.includes(code)) return held(code, asText(error));
      if (code === "RUNTIME_DRAINING") return { state: "queued", not_before_ms: context.now_ms + 30_000, transport_failure: true, outcome: { code, message: asText(error), fix: "不用处理。", retryable: true, recoverable: true, issues: [] } };
      return failed(code, `首帧提交没成功：${asText(error)}`, (error as { fix?: string } | null)?.fix ?? "按提示处理；下一次尝试会换一个种子。");
    }
  }

  /**
   * Waits for the GraphJob (the driver runs `start` in the background, like an OMP call): reads it every `pollMs`, keeps the row's heartbeat alive, and returns the settled observation at once so the
   * driver plans the next key frame without waiting for a sweep. A job still open after `waitMs` (or a Runtime that is stopping) hands the row back as running with a recheck time: the next `start`
   * finds the GraphJob by its reference and waits again.
   */
  private async settled(first: GraphJobView, job: AutopilotJobRow, shotId: string, size: { width: number; height: number }, context: ExecutorContext): Promise<JobObservation> {
    const jobs = this.ports.jobs()!, poll = this.ports.pollMs ?? 1_500, end = Date.now() + (this.ports.waitMs ?? 20 * 60_000);
    let current = first;
    while (OPEN_JOB_STATUSES.includes(current.status) && !UNKNOWN_RESULT_CODES.includes(current.error?.code ?? "") && !context.signal.aborted && Date.now() < end) {
      await pause(poll, context.signal);
      if (context.signal.aborted) break;
      context.heartbeat();
      current = jobs.get(first.job_id);
    }
    const observation = this.read(current, job, shotId, size);
    return observation.state === "running" && !context.signal.aborted ? { ...observation, not_before_ms: Date.now() + RECHECK_MS } : observation;
  }

  /** Read only: the GraphJob this row started, as a settled or still running observation. A row that never reached its submit is started again (the keys are stable). */
  async observe(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const id = job.external_ref?.graph_job_id, jobs = this.ports.jobs();
    if (!id || !jobs) return { state: "queued", not_before_ms: context.now_ms };
    const payload = job.intent as { shot_id?: string; aspect?: "9:16" | "16:9" };
    const observation = this.read(jobs.get(id), job, payload.shot_id ?? "", SINGER_CANDIDATE_SIZES[payload.aspect ?? production.aspect ?? "9:16"]);
    // Still open: the driver starts this row again at the recheck time, and `start` waits for the GraphJob by its reference.
    return observation.state === "running" ? { ...observation, not_before_ms: Date.now() + RECHECK_MS } : observation;
  }

  private read(graphJob: GraphJobView, job: AutopilotJobRow, shotId: string, size: { width: number; height: number }): JobObservation {
    const ref = { graph_job_id: graphJob.job_id };
    if (UNKNOWN_RESULT_CODES.includes(graphJob.error?.code ?? ""))
      return { state: "unknown", external_ref: ref, not_before_ms: Date.now() + RECHECK_MS, outcome: { code: graphJob.error!.code!, message: graphJob.error!.message, fix: "核对原图任务后只读恢复，不会重新提交。", retryable: false, recoverable: true, issues: [] } };
    if (graphJob.status === "queued" || graphJob.status === "running" || graphJob.status === "reconciling") return { state: "running", external_ref: ref, heartbeat: true };
    if (graphJob.status === "succeeded") {
      const materialId = graphJob.outputs.image;
      const material = typeof materialId === "string" ? this.ports.runtime.getStore().getMaterialV2(materialId) : null;
      if (!materialId || !material) return failed("KEYFRAME_NO_OUTPUT", "生成任务成功了，但没有图片产物", "下一次尝试会换一个种子。");
      const measured = job.intent.assets ? this.ports.runtime.readMaterialV2Bytes(materialId) : null;
      const dimensions = measured ? probeImageDimensions(measured.bytes, measured.mime, material.sha256) : size;
      const result: KeyframeResult = { schema: "mv-keyframe-v1", shot_id: shotId, material_id: materialId, sha256: material.sha256, width: dimensions.width, height: dimensions.height, seed: keyframeSeed(job.idempotency_key) };
      return { state: "passed", external_ref: ref, result };
    }
    return { ...failed(graphJob.error?.code ?? "KEYFRAME_JOB_FAILED", graphJob.error?.message ?? `生成任务${graphJob.status === "canceled" ? "被取消" : "失败"}`, graphJob.error?.fix ?? "下一次尝试会换一个种子。"), external_ref: ref };
  }
}
