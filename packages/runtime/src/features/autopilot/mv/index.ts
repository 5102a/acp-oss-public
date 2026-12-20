/**
 * The MV kind of the autopilot (docs/plans/production-autopilot-20261111.md section 8): its 8 steps, the read-only fact collector, the pure planner and the executor of its in-process jobs.
 * `createMvKind` is the one entry the Runtime assembly installs in `KIND_FACTORIES`; `createAutomaticMvHook` is what it attaches to the AutomaticMvExecution so that the run of a production the
 * autopilot drives gets the autopilot's arguments, ends at `delivered`, and wakes the driver on every marker change. The kind never writes a table of the autopilot: the driver does.
 */
import { PlatformError, mvAspectTag, type MVAspectRatio, type PipelineJob } from "@acp/contract";
import { AUTOPILOT_ERROR_CODES, AUTOPILOT_FINAL_PRODUCTION_STATES, type MvBrief } from "@acp/contract/autopilot";
import { basename, dirname, join } from "node:path";
import { SongService } from "../../../music/song-service.ts";
import { mvBoardStages } from "../../../tasks/board-pipeline.ts";
import type { AutomaticMvAutopilotHook } from "../../video/execution/automatic-mv.ts";
import { paidGateFor, type AutopilotKeyframeGrants } from "../../../execution/paid-submission-gate.ts";
import { GraphService } from "../../../graph-service.ts";
import { WorkflowService } from "../../../workflows/workflow-service.ts";
import { ImageWorkspaceService } from "../../image/workspace-service.ts";
import type { AutopilotKindContext } from "../kinds.ts";
import type { AutopilotKindModule, AutopilotStore, Facts } from "../types.ts";
import { mvEndHook } from "./end.ts";
import { createMvFactsCollector, mvPageHref } from "./facts.ts";
import type { MvKindFacts } from "./facts-types.ts";
import { MV_STEPS, mvRunDirName } from "./jobs.ts";
import { planMv } from "./planner.ts";
import { createMvRuntimeExecutor } from "./runtime-executor.ts";
import { samePath } from "./facts-run.ts";
import { foreignRunOf } from "./run-guard.ts";
import type { KeyframePorts } from "./keyframes.ts";

/** What the MV kind needs beyond `AutopilotKindContext` (the Runtime assembly passes them; a test passes fakes). */
export interface MvKindExtras {
  /** The image workspace service of this Runtime (key frames). */
  imageWorkspaces?: ImageWorkspaceService | (() => ImageWorkspaceService | undefined);
  /** I1's `PaidSubmissionGate.authorizeForAutopilotGrant` behind a function. */
  authorizeKeyframe?: KeyframePorts["authorize"];
  capabilities?: KeyframePorts["capabilities"];
  /** Replaces the ffmpeg measurement of the sung runs (tests). */
  measure?: (vocalFile: string) => Promise<Array<{ start_frame: number; end_frame: number }>>;
  /** The folder the run directories are made in (default `<data dir>/../mv`, the production layout; a test keeps them inside its own data directory). */
  mvRoot?: string | (() => string);
  /** The driver's `wake(productionId, reason)`, called on every change of the automatic run's marker. The assembly binds it to its driver (createAutopilot); `onResult` still wakes it when a drive ends. */
  wake?: (productionId: string, reason: string) => void;
}

/** The image workspace service: the one given, else the default the Runtime assembly builds itself (same graph, workflows and job service). */
function imagesOf(context: AutopilotKindContext & MvKindExtras): () => ImageWorkspaceService | undefined {
  let made: ImageWorkspaceService | undefined;
  return () => {
    const given = typeof context.imageWorkspaces === "function" ? context.imageWorkspaces() : context.imageWorkspaces;
    if (given) return given;
    if (!context.graphJobs) return undefined;
    const store = context.runtime.getStore();
    return made ??= new ImageWorkspaceService(context.runtime, context.graph ?? new GraphService(store), new WorkflowService(store), context.graphJobs);
  };
}

/**
 * One key frame slot of the start confirmation, as the paid gate wants it. The key frames live in an image work of their own, but the grant belongs to the MV project the production works on, so
 * the gate is given a view of the grants that answers for the image work with the MV project's grant (and counts the key frame there, once per key).
 */
function gateAuthorizer(context: AutopilotKindContext): KeyframePorts["authorize"] | undefined {
  if (!context.nodeExecutor) return undefined;
  const executor = context.nodeExecutor, store = context.runtime.getStore();
  return input => {
    const gate = paidGateFor(store), production = context.autopilotStore.getProduction(input.production_id);
    if (!gate || !production?.project_id) return;
    const mvProject = production.project_id, found = context.grants.grantFor(mvProject);
    if (!found) throw new PlatformError("AUTOPILOT_NO_GRANT", "这个制作没有用户确认过的开工授权，不能提交关键帧", "在制作页确认费用并开工。", 409);
    if (production.brief.kind === "mv" && production.brief.flow_version === "script_first" && !found.grant.estimate.items.some(item => item.id === "keyframes" && item.label === "人物、场景与分镜图（确认分镜前生成）"))
      throw new PlatformError("AUTOPILOT_IMAGE_GRANT_CHANGED", "原开工授权没有涵盖人物和场景图片", "使用涵盖人物、场景与分镜图的新报价重新开工。", 409);
    gate.authorizeForAutopilotGrant({ project_id: input.project_id, node_id: input.node_id, idempotency_key: input.idempotency_key, grant_id: found.grant.grant_id }, executor.snapshotRunInput(input.project_id, input.node_id), {
      grantFor: projectId => (projectId === input.project_id ? context.grants.grantFor(mvProject) : null),
      admit: (_projectId, kind, spendKey) => context.grants.admit(mvProject, kind, spendKey) as ReturnType<AutopilotKeyframeGrants["admit"]>,
    });
  };
}

const STEP_OF_STAGE: Record<string, string> = { storyboard_confirm: "storyboard", sample_generation: "shots", sample_confirm: "samples", final_generation: "review", mv_confirm: "review", clips_select: "delivery", platform_drafts: "delivery" };

/** The CI rows of the run's own stages (samples, final cut, delivery), projected from the MV pipeline view the page already shows. */
export function mvRunJobs(facts: Facts<MvKindFacts>): Record<string, PipelineJob[]> {
  const view = facts.kind_facts.aspect_view, out: Record<string, PipelineJob[]> = {};
  const brief = facts.production.brief as MvBrief;
  // Step 1 is chosen when the production is created (the song, the type and the aspect are in the brief; the song is finalized, or the production would not exist).
  out.song = [{ id: "song.chosen", label: brief.flow_version === "script_first" ? "选歌" : "选歌与类型", state: "passed", owner: "system", started_at: null, finished_at: null, attempt: null, retryable: false, recoverable: false, evidence: [],
    detail: brief.flow_version === "script_first" ? `「${facts.kind_facts.song.title || brief.song_id}」· ${brief.aspect}` : `「${facts.kind_facts.song.title || brief.song_id}」· ${brief.type === "singing" ? "演唱 MV" : "故事 MV"} · ${brief.aspect}`, action: null }];
  if (!view) return out;
  if (view.storyboard && !view.storyboard.preparation && !view.storyboard.cast_confirmation && !view.storyboard.confirmation) {
    out.cast = [{ id: "cast.confirm", label: "确认人物与场景", state: "waiting_user", owner: "user", started_at: null, finished_at: null, attempt: null, retryable: false, recoverable: false, evidence: [], detail: "查看人物与场景后由你本人确认，纯场景 MV 也需确认场景", action: { kind: "user_button", label: "确认人物与场景", where: "人物与场景" } }];
    return out;
  }
  const boards = mvBoardStages(view);
  boards.forEach((stage, index) => {
    const step = STEP_OF_STAGE[stage.id], raw = view.stages[index];
    // A stage the run has not reached has no rows yet (its step is "not started", not "running"), and a stage this kind of run does not have (the clip selection of a short MV) adds none either.
    if (!step || !raw || raw.state === "pending" || raw.state === "skipped") return;
    // The cost estimate is a remark the user acknowledges when confirming (the pipeline marks it blocked while there is no spend history): while the user is the one to act, it is theirs, not a block;
    // once the user has confirmed the stage, the remark is acknowledged and the row is done (a finished production must not keep a blocked step).
    const remark = (job: PipelineJob): Partial<PipelineJob> => (job.id !== "estimate" || job.state !== "blocked" ? {} : raw.state === "waiting_user" ? { state: "waiting_user", owner: "user" } : raw.state === "done" ? { state: "passed" } : {});
    const rows = stage.jobs.map(job => ({ ...job, id: `${stage.id}.${job.id}`.slice(0, 120), ...remark(job) }));
    (out[step] ??= []).push(...rows);
  });
  const marker = facts.kind_facts.marker;
  if (marker?.state === "delivered" || view.stages.find(stage => stage.key === "platform_drafts")?.state === "done") {
    const done = view.stages.find(stage => stage.key === "platform_drafts")?.state === "done";
    (out.delivery ??= []).push({ id: "delivery.drafts", label: "存平台草稿", state: done ? "passed" : "queued", owner: "agent", started_at: null, finished_at: null, attempt: null, retryable: false, recoverable: false, evidence: [],
      detail: done ? view.stages.find(stage => stage.key === "platform_drafts")?.detail || "平台草稿已存" : "存平台草稿需要能操作浏览器的 Agent：在 Claude 里说「/做MV 继续」",
      action: done ? null : { kind: "agent_command", label: "存平台草稿", command: `acp mv drafts --run-root ${facts.production.run_root ?? ""}` } });
  }
  return out;
}

export function createMvKind(context: AutopilotKindContext & MvKindExtras): AutopilotKindModule {
  const ports = { runtime: context.runtime, preparation: (id: string) => context.autopilotStore.mvPreparation?.(id) ?? null, ...(context.measure ? { measure: context.measure } : {}), ...(context.styles ? { styles: context.styles } : {}) };
  const mvRootOf = (): string => (typeof context.mvRoot === "function" ? context.mvRoot() : context.mvRoot ?? join(dirname(context.dataDir), "mv"));
  const module: AutopilotKindModule<MvKindFacts> = {
    kind: "mv", steps: MV_STEPS, plan: planMv, collectFacts: createMvFactsCollector(ports), runJobs: mvRunJobs,
    refs: facts => ({ ...(facts.kind_facts.run.project_id ? { project_id: facts.kind_facts.run.project_id } : {}), ...(facts.kind_facts.run.version_id ? { version_id: facts.kind_facts.run.version_id } : {}) }),
    prepareCreate: (brief, productionId) => {
      if (brief.kind !== "mv") throw new PlatformError("VALIDATION_FAILED", "不是 MV 的立项内容", "kind 必须是 mv。", 422);
      const song = (() => { try { return new SongService(context.runtime).get(brief.song_id); } catch { return null; } })();
      if (!song) throw new PlatformError("VALIDATION_FAILED", `歌曲 ${brief.song_id} 不存在`, "选一首已定稿的歌。", 422);
      if (!song.finalized_version_id) throw new PlatformError("VALIDATION_FAILED", `歌曲「${song.brief.title}」还没有定稿`, "先在歌曲页面确认定稿，再做 MV。", 422);
      const href = mvPageHref(song.song_id, brief.aspect as MVAspectRatio);
      const existing = context.autopilotStore.listProductions({ kind: "mv", limit: 500 }).find(item => item.song_id === brief.song_id && item.aspect === brief.aspect && !AUTOPILOT_FINAL_PRODUCTION_STATES.includes(item.state));
      if (existing) throw new PlatformError(AUTOPILOT_ERROR_CODES.MV_RUN_EXISTS, `「${song.brief.title}」的 ${brief.aspect} MV 已有一个未结束的自动制作（${existing.production_id}）`, `去原来的制作页继续：${href}`, 409);
      // A run an agent drives (or one started by hand) is just as unfinished: the pipeline has one row per song and aspect, so a second run would take it over.
      const ownRoots = context.autopilotStore.listProductions({ kind: "mv", limit: 500 }).filter(item => item.song_id === brief.song_id && item.aspect === brief.aspect).map(item => item.run_root);
      const foreign = foreignRunOf(context.runtime, song, brief.aspect as MVAspectRatio, ownRoots);
      if (foreign) throw new PlatformError(AUTOPILOT_ERROR_CODES.MV_RUN_EXISTS, `「${song.brief.title}」的 ${brief.aspect} MV 已有一个没做完的运行（现在在「${foreign.stage}」），新建的制作会把它顶掉`, `去原运行页继续它：${href}。要重做，先在那里结束这次运行。`, 409);
      return { title: `${song.brief.title} · MV`.slice(0, 80), version_id: song.finalized_version_id, run_root: join(mvRootOf(), mvRunDirName(brief.song_id, brief.aspect as MVAspectRatio, basename(productionId).replace(/^ap_/u, "").slice(0, 6))) };
    },
    onEnd: mvEndHook(context.runtime, context.automaticMv),
    runtimeExecutor: createMvRuntimeExecutor({ ...ports, keyframes: { images: imagesOf(context), jobs: () => context.graphJobs, grants: context.grants, authorize: context.authorizeKeyframe ?? gateAuthorizer(context), capabilities: context.capabilities },
      ...(context.automaticMv ? { resume: (songId: string, aspect: MVAspectRatio) => context.automaticMv!.schedule(songId, mvAspectTag(aspect), true) } : {}) }),
  };
  // The automatic run of a production this kind drives gets the autopilot's arguments and ends at `delivered` (without platform drafts); it is told which productions own which runs here.
  context.automaticMv?.attachAutopilot(createAutomaticMvHook(context.autopilotStore, context.wake ?? (() => undefined)));
  return module as unknown as AutopilotKindModule;
}

/**
 * The hook the AutomaticMvExecution is given: a run belongs to the unfinished MV production of its song and aspect whose run folder it is (the one whose storyboard the user confirmed; a run of
 * the same song and aspect in another folder, driven by an agent, is nobody's), and a change of the run's marker wakes the driver for that production. `wake` is the driver's `wake(productionId, reason)`.
 */
export function createAutomaticMvHook(store: Pick<AutopilotStore, "listProductions">, wake: (productionId: string, reason: string) => void): AutomaticMvAutopilotHook {
  const ownerOf = (songId: string, aspect: MVAspectRatio, runRoot: string | null): { production_id: string } | null => {
    const found = store.listProductions({ kind: "mv", limit: 500 }).find(item => item.song_id === songId && item.aspect === aspect && !AUTOPILOT_FINAL_PRODUCTION_STATES.includes(item.state) && item.state !== "draft"
      && samePath(item.run_root, runRoot));
    return found ? { production_id: found.production_id } : null;
  };
  return { ownerOf, changed: event => wake(event.production_id, `mv_run_${event.state}`) };
}

