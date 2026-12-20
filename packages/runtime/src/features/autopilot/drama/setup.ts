import { DramaBibleDraft, compileDramaBible, dramaGridTrimFrames, solveSegmentGrid, type DramaBrief } from "@acp/contract";
import type { AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import { buildGenericDramaGraphPatch, dramaFrameOf, dramaNodeId, type DramaAspect } from "./graph-template.ts";
import { checkBibleReply } from "./bible-writer.ts";
import { dramaBriefOf, styleLinesOf, type DramaKindContext } from "./facts.ts";
import { failed, passed, passedWithIssues, errorCode, errorText } from "./observations.ts";
import { DRAMA_JOB, isPassed, resultOf, type ArtifactRef, type BaselineResult, type BibleCheckResult, type GraphResult, type GridResult, type PrepareResult, type ProjectResult, type RegisterResult, type RunResult } from "./model.ts";

/**
 * The setup jobs of the drama kind (plan section 9.1; every one has `capability: "runtime"` and belongs to step `brief`). Each is an in-process call into the services the Runtime
 * already has, and each is re-entrant: it first looks at what a previous try (a crash, a failed row) left behind and reuses it, so running it twice never makes a second project,
 * graph, baseline or run. The planner decides which one runs next; nothing here plans.
 */
type Payload = Record<string, unknown>;
export type DramaSetupDeps = Pick<DramaKindContext, "runtime" | "graph" | "dramaSop" | "dramaSopPreparation" | "autopilotStore" | "styles">;

const MARKDOWN = "text/markdown";
const BIBLE_MIME = "application/vnd.acp.production-bible+json";
const text = (value: string): string => Buffer.from(value, "utf8").toString("base64");

/** The text the script stage reads (the seed node of the graph): the user's own words, framed. */
export function dramaSeedText(brief: DramaBrief): string {
  const frame = dramaFrameOf(brief.aspect as DramaAspect);
  return [`# ${brief.title}`, "", `集长：${brief.episode_seconds} 秒，${brief.aspect === "16:9" ? "横屏" : "竖屏"} ${brief.aspect}（交付画面 ${frame.output_width}×${frame.output_height}），单集。`, "", "## 用户梗概", "", brief.idea, ""].join("\n");
}

const SETUP_KEYS: readonly string[] = [DRAMA_JOB.project, DRAMA_JOB.grid, DRAMA_JOB.bibleCheck, DRAMA_JOB.graph, DRAMA_JOB.register, DRAMA_JOB.baseline, DRAMA_JOB.prepare, DRAMA_JOB.run];

export class DramaSetup {
  constructor(private readonly deps: DramaSetupDeps) {}

  /** The job keys this class runs. */
  static handles(jobKey: string): boolean { return SETUP_KEYS.includes(jobKey); }

  async run(job: AutopilotJobRow, production: AutopilotProductionRow, _context: ExecutorContext): Promise<JobObservation> {
    try {
      const payload = job.intent as Payload, brief = dramaBriefOf(production.brief);
      switch (job.job_key) {
        case DRAMA_JOB.project: return this.project(production, brief);
        case DRAMA_JOB.grid: return this.grid(brief);
        case DRAMA_JOB.bibleCheck: return this.bibleCheck(job, production, brief, payload);
        case DRAMA_JOB.graph: return this.graph(payload, brief);
        case DRAMA_JOB.register: return this.register(job, production, brief, payload);
        case DRAMA_JOB.baseline: return this.baseline(payload, brief);
        case DRAMA_JOB.prepare: return this.prepare(payload);
        case DRAMA_JOB.run: return await this.createRun(production, payload);
        default: return failed("DRAMA_UNKNOWN_SETUP_JOB", `未知的设置作业 ${job.job_key}`, "平台缺陷。", undefined, false);
      }
    } catch (error) {
      return failed(errorCode(error), errorText(error), "按提示修正后，规划器会再试；仍不行就在页面选「再来一轮」或「结束」。");
    }
  }

  private project(production: AutopilotProductionRow, brief: DramaBrief): JobObservation {
    const { runtime } = this.deps;
    // A retried first job finds the project its crashed predecessor made: same name, and a seed material that names this production. Another project with the same title is not ours.
    const found = runtime.listProjects().find(p => p.name === brief.title && p.status === "active"
      && runtime.listMaterialsV2(p.project_id, "structured-data").some(m => m.metadata_json.purpose === "drama-seed" && m.metadata_json.production_id === production.production_id));
    const project = found ?? runtime.createProject({ name: brief.title } as never);
    const seed = runtime.registerMaterial({ type_id: "structured-data", mime_type: MARKDOWN, project_id: project.project_id, bytes_base64: text(dramaSeedText(brief)), retention_class: "project",
      metadata_json: { artifact_revision: 1, purpose: "drama-seed", production_id: production.production_id } } as never);
    const result: ProjectResult = { project_id: project.project_id, seed: { material_id: seed.material_id, revision: 1, sha256: seed.sha256 } };
    return passed(result);
  }

  private grid(brief: DramaBrief): JobObservation {
    const grid = solveSegmentGrid(brief.episode_seconds, undefined, brief.shot_pacing ?? "standard");
    const result: GridResult = { segment_ids: grid.segment_ids, segment_frames: grid.segment_frames, trim_frames: dramaGridTrimFrames(grid, brief.episode_seconds) };
    return passed(result);
  }

  /** The Bible reply of one attempt, checked and compiled with a pending lock: only a draft the lock step will accept is `usable`. */
  private bibleCheck(job: AutopilotJobRow, production: AutopilotProductionRow, brief: DramaBrief, payload: Payload): JobObservation {
    const attempt = Number(payload.bible_attempt);
    const writer = this.deps.autopilotStore.jobs(production.production_id).find(j => j.job_key === DRAMA_JOB.bible && j.round === job.round && j.attempt === attempt && isPassed(j));
    const reply = (writer?.result as { reply_text?: unknown } | null)?.reply_text;
    const check = checkBibleReply(reply, brief, styleLinesOf(this.deps, brief));
    const result: BibleCheckResult = { bible_attempt: attempt, usable: check.usable, issues: check.issues, errors: check.errors, draft: check.draft };
    if (!check.usable) return failed("BIBLE_DRAFT_REJECTED", check.errors.join("；") || "设定草稿不可用", "不用处理：规划器会让写作模型按这些问题重写。", result);
    return check.issues.length ? passedWithIssues(result, "BIBLE_DRAFT_ISSUES", `设定草稿可用，但有 ${check.issues.length} 处与梗概不完全相符`, check.issues) : passed(result);
  }

  /** Applies the generic graph, validates and compiles it. A graph that is already the autopilot's (a previous try got that far) is reused; any other graph is a defect. */
  private graph(payload: Payload, brief: DramaBrief): JobObservation {
    const graphs = this.deps.graph;
    if (!graphs) return failed("DRAMA_SERVICES_MISSING", "这个 Runtime 没有图服务", "平台缺陷。", undefined, false);
    const projectId = String(payload.project_id), seed = payload.seed as ArtifactRef, grid = payload.grid as { segment_ids: string[]; segment_frames: number[] };
    let current = graphs.getGraph(projectId);
    if (current.nodes.length === 0) current = graphs.applyGraphPatch(projectId, buildGenericDramaGraphPatch({ grid, episode_seconds: brief.episode_seconds, seed_material_id: seed.material_id, aspect: brief.aspect as DramaAspect }));
    else if (!current.nodes.some(n => n.id === dramaNodeId("T1"))) return failed("DRAMA_GRAPH_NOT_EMPTY", "项目里已经有别的创作图，不会覆盖", "平台缺陷：新建的项目不该有图。", undefined, false);
    const validation = graphs.validateGraphNow(projectId);
    if (!validation.ok) return failed("DRAMA_GRAPH_INVALID", `创作图没有通过校验：${validation.issues.slice(0, 3).map(i => i.message).join("；")}`, "平台缺陷：通用漫剧图模板不合法。", undefined, false);
    const snapshot = graphs.compileGraph(projectId, current.revision);
    const result: GraphResult = { graph_revision: current.revision, snapshot_id: snapshot.snapshot_id };
    return passed(result);
  }

  /** Compiles the chosen draft with the real lock and registers it as the project's Bible. The draft's soft issues stay on the job (decision 4). */
  private register(job: AutopilotJobRow, production: AutopilotProductionRow, brief: DramaBrief, payload: Payload): JobObservation {
    const projectId = String(payload.project_id), fromAttempt = Number(payload.from_attempt), graph = payload.graph as GraphResult;
    const check = this.deps.autopilotStore.jobs(production.production_id).find(j => j.job_key === DRAMA_JOB.bibleCheck && j.round === job.round && isPassed(j) && resultOf<BibleCheckResult>(j)?.bible_attempt === fromAttempt);
    const draft = DramaBibleDraft.safeParse(resultOf<BibleCheckResult>(check)?.draft);
    if (!draft.success) return failed("BIBLE_CHECKED_DRAFT_MISSING", "找不到通过检查的设定草稿", "平台缺陷：登记设定时没有找到选中的草稿。", undefined, false);
    const compiled = compileDramaBible(draft.data, brief, styleLinesOf(this.deps, brief), { project_id: projectId, locked_graph_revision: graph.graph_revision, locked_snapshot_id: graph.snapshot_id });
    if (!compiled.bible) return failed("BIBLE_COMPILE_FAILED", compiled.findings.filter(f => f.severity === "error").map(f => f.message).join("；"), "平台缺陷：检查通过的草稿在登记时编译失败。", undefined, false);
    const material = this.deps.runtime.registerMaterial({ type_id: "structured-data", mime_type: BIBLE_MIME, project_id: projectId, bytes_base64: text(JSON.stringify(compiled.bible)), retention_class: "project",
      metadata_json: { artifact_revision: 1, purpose: "drama-bible", production_id: production.production_id } } as never);
    const issues = (payload.issues as string[] | undefined) ?? [];
    const result: RegisterResult = { bible: { material_id: material.material_id, revision: 1, sha256: material.sha256 }, issues, from_attempt: fromAttempt };
    return issues.length ? passedWithIssues(result, "BIBLE_ISSUES", `带 ${issues.length} 处设定问题继续：${issues.join("；")}`, issues) : passed(result);
  }

  /**
   * The project baseline: the locked size preset of the brief's aspect (portrait 576x1024 or landscape 1024x576, the same frame the graph freezes) and the human-review policy. A
   * baseline that already exists — including one a previous try locked — is kept as it is: the aspect is the user's choice made when the production started, never re-frozen here.
   */
  private baseline(payload: Payload, brief: DramaBrief): JobObservation {
    const { runtime } = this.deps, projectId = String(payload.project_id), frame = dramaFrameOf(brief.aspect as DramaAspect);
    let current: ReturnType<typeof runtime.getCurrentBaseline> | null = null;
    try { current = runtime.getCurrentBaseline(projectId); } catch (error) { if (errorCode(error) !== "TASK_NOT_FOUND") throw error; }
    const baseline = current ?? runtime.createBaseline(projectId, { size_presets: [{ name: frame.name, width: frame.output_width, height: frame.output_height }],
      acceptance_policy: { require_human_review: false, notes: `漫剧全自动制作：${brief.aspect} 原生音画；免人工门禁；云端工作流与模型绑定写在阶段冻结 profile 里，不写进创作图。` } } as never);
    const locked = baseline.locked ? baseline : runtime.lockBaseline(baseline.baseline_id);
    const result: BaselineResult = { baseline_id: locked.baseline_id };
    return passed(result);
  }

  private prepare(payload: Payload): JobObservation {
    const service = this.deps.dramaSopPreparation;
    if (!service) return failed("DRAMA_SERVICES_MISSING", "这个 Runtime 没有 SOP 准备服务", "平台缺陷。", undefined, false);
    const prepared = service.prepare({ project_id: String(payload.project_id), bible: payload.bible as ArtifactRef } as never);
    const result: PrepareResult = { baseline: prepared.baseline as ArtifactRef, plan: prepared.plan as ArtifactRef };
    return passed(result);
  }

  /** The idempotency key is the production's own, so a repeated create returns the same run. */
  private async createRun(production: AutopilotProductionRow, payload: Payload): Promise<JobObservation> {
    const sop = this.deps.dramaSop;
    if (!sop) return failed("DRAMA_SERVICES_MISSING", "这个 Runtime 没有 SOP 服务", "平台缺陷。", undefined, false);
    const run = await sop.create({ project_id: String(payload.project_id), plan: payload.plan as ArtifactRef, idempotency_key: `autopilot-run:${production.production_id}` });
    const result: RunResult = { run_id: run.run_id };
    return passed(result);
  }
}
