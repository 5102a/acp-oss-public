import { randomUUID } from "node:crypto";
import type { RuntimeService } from "../../store.ts";
import { MaterialLibraryService } from "../../assets/material-library.ts";
import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import {
  AUTOPILOT_ERROR_CODES, AUTOPILOT_FINAL_PRODUCTION_STATES, AutopilotBrief, ConfirmAutopilotInput, CreateAutopilotProductionInput, MvPreparationDecision,
  type AutopilotCaps, type AutopilotEstimate, type AutopilotEventPage, type AutopilotEventsQuery, type AutopilotGrantView, type AutopilotKind, type AutopilotList, type AutopilotListQuery, type AutopilotProductionView,
  type AutopilotRevisionInput, type ConfirmAutopilotResult, type CreateAutopilotProductionResult, type DriveAutopilotResult, type EndAutopilotInput, type EstimateAutopilotInput,
} from "@acp/contract/autopilot";
import { snapshotHash } from "../../execution/json-snapshot.ts";
import type { SopBudgetCeilingPort } from "../../sop/synthesized-consent.ts";
import { briefSha256, capsOnlyGrow, computeEstimate, productionEstimate, type EstimateOptions } from "./estimate.ts";
import { buildView, defaultSteps, summaryOf } from "./view.ts";
import { iso, sameCaps } from "./driver-support.ts";
import { runEndHook } from "./end-hooks.ts";
import type { AutopilotDriver, AutopilotGrantRow, AutopilotKindModule, AutopilotProductionRow, AutopilotService, AutopilotStore } from "./types.ts";
import { requireMvPreflight } from "./mv/preflight.ts";
import { mvPersonAgeProblem } from "@acp/contract";
import { MV_SCRIPT_FIRST_STEPS } from "./mv/jobs.ts";
import { outlineDigest, outlineDraft, outlineSourceDigest } from "./mv/outline.ts";
import { confirmStructuredOutline, outlineAssetProblems } from "./mv/outline-confirm.ts";
import type { MvKindFacts } from "./mv/facts-types.ts";

/**
 * The operations behind the /autopilot routes (docs/plans/production-autopilot-20261111.md section 6). The confirmation is the one human-only route: the guard has checked the web credential
 * before `confirm` is called, and `confirm` records only the facts of that check. A repeated click returns the same grant (idempotent by production, kind and estimate digest); a click made
 * on a page that is out of date is refused with 409 and the page reloads.
 */
export interface AutopilotServiceOptions {
  store: AutopilotStore;
  runtime?: RuntimeService;
  kinds: ReadonlyMap<AutopilotKind, AutopilotKindModule>;
  driver: () => AutopilotDriver;
  /** The RunningHub budget ledger of the SOP: a raise of the coin ceiling moves the project's account in the same transaction as the raise grant (plan section 7.3, point 5). */
  budget?: SopBudgetCeilingPort;
  now?: () => number;
  newId?: () => string;
}

const err = (code: string, message: string, fix: string, status = 409): PlatformError => new PlatformError(code, message, fix, status);
const grantView = (grant: AutopilotGrantRow): AutopilotGrantView => ({ grant_id: grant.grant_id, kind: grant.kind, root_grant_id: grant.root_grant_id, estimate_digest: grant.estimate_digest,
  rate_card_sha256: grant.rate_card_sha256, caps: grant.caps, created_at: grant.created_at });
/** The newest 20 outline versions the page lists, and the one the storyboard on the page was planned from (the page compares an edit against it) even when it is older. */
export const shownOutlineVersions = <T extends { outline_version_id: string }>(versions: readonly T[], board: string | undefined): T[] =>
  [...versions.slice(0, 20), ...versions.slice(20).filter(version => version.outline_version_id === board)];

export class RuntimeAutopilotService implements AutopilotService {
  constructor(private readonly options: AutopilotServiceOptions) {}
  private get store(): AutopilotStore { return this.options.store; }
  private now(): number { return this.options.now?.() ?? Date.now(); }

  private require(id: string): AutopilotProductionRow {
    const production = this.store.getProduction(id);
    if (!production) throw err(AUTOPILOT_ERROR_CODES.NOT_FOUND, `制作 ${id} 不存在`, "acp autopilot list 查真实 id。", 404);
    return production;
  }

  /** The production as the page sees it. The kind's own run rows are read best-effort: a file that is gone must not make the whole view fail. */
  async view(id: string): Promise<AutopilotProductionView> {
    const production = this.require(id), jobs = this.store.jobs(id), kind = this.options.kinds.get(production.kind);
    const scriptFirst = production.brief.kind === "mv" && production.brief.flow_version === "script_first";
    const preparation = scriptFirst ? this.store.mvPreparation?.(id) ?? null : null;
    const rootGrant = this.store.rootGrant(id), caps = this.store.currentCaps(id), spend = this.store.spendCounts(id);
    let runJobs: ReturnType<AutopilotKindModule["runJobs"]> = {};
    let mvFacts: MvKindFacts | null = null;
    if (kind && production.state !== "draft") {
      try { const facts = await kind.collectFacts(production, jobs); if (scriptFirst) mvFacts = facts as MvKindFacts; runJobs = kind.runJobs({ production, jobs, root_grant: rootGrant, caps, spend, now_ms: this.now(), kind_facts: facts }); }
      catch { runJobs = {}; }
    }
    // The cloud coins are counted by the SOP ledger, not on the job rows (review2 finding 5): the page reads what the account has spent.
    const rh_spent = production.kind === "drama" && production.project_id ? this.options.budget?.budgetOf?.(production.project_id)?.spent_rh_coins ?? null : null;
    const view = buildView({ production, jobs, steps: scriptFirst ? MV_SCRIPT_FIRST_STEPS : kind?.steps ?? defaultSteps(production.kind), runJobs, rootGrant, caps, spend, now_ms: this.now(), rh_spent });
    if (scriptFirst && !preparation) return { ...view, state: "blocked", waiting: { kind: "environment", label: "本次制作的准备记录不存在，不能继续", href: null, command: null, estimate: null } };
    if (!preparation) return view;
    const draft = outlineDraft(jobs, production.round, preparation.outline_floor_round === production.round ? preparation.outline_floor_attempt : 0);
    const assets = preparation.assets?.map(asset => ({ ...asset, candidates: jobs.filter(job => job.job_key.startsWith(`cast.asset.${asset.asset_id}.`) && job.state === "passed" && job.intent.description === asset.description)
      .flatMap(job => { const result = job.result as { material_id?: unknown; sha256?: unknown } | null; return typeof result?.material_id === "string" && typeof result.sha256 === "string" ? [{ job_id: job.job_id, material_id: result.material_id, sha256: result.sha256 }] : []; }) }));
    const shown = draft ? { outline: draft.outline, source_digest: draft.source_digest, outline_digest: draft.outline_digest } : null;
    const result = { ...preparation, ...(assets ? { assets } : {}), ...(preparation.confirmed || !shown ? {} : shown), ...(preparation.outline_versions ? { outline_versions: shownOutlineVersions(preparation.outline_versions, mvFacts?.storyboard?.preparation?.outline_version_id) } : {}),
      ...(mvFacts?.storyboard?.preparation?.outline_version_id ? { storyboard_outline_version_id: mvFacts.storyboard.preparation.outline_version_id } : {}),
      ...(mvFacts?.director ? { song_context: mvFacts.director.song, window: mvFacts.director.window, vocal_envelope: mvFacts.director.vocal_envelope, limits: mvFacts.director.limits } : {}) };
    const board = mvFacts?.storyboard, currentBoard = preparation.confirmed && preparation.assets_confirmed && board?.preparation?.outline_version_id === preparation.outline_version_id && board?.preparation?.assets_digest === preparation.assets_digest;
    const steps = view.steps.map(step => {
      if (step.id === "song") return { ...step, state: "done" as const };
      if (step.id === "window" && !preparation.scope) return { ...step, state: "waiting_user" as const };
      if (step.id === "script" && preparation.confirmed) return { ...step, state: "done" as const };
      if (step.id === "script" && draft && production.state === "waiting_user") return { ...step, state: "waiting_user" as const };
      if (step.id === "script" && !preparation.confirmed) return { ...step, state: !mvFacts?.run.window_ready ? "not_started" as const : production.state === "running" ? "running" as const : "waiting_user" as const };
      if (step.id === "cast" && !preparation.confirmed) return { ...step, state: "not_started" as const };
      if (step.id === "cast" && preparation.confirmed) return { ...step, state: preparation.assets_confirmed ? "done" as const : production.state === "running" ? "running" as const : "waiting_user" as const };
      if (["storyboard", "shots", "samples", "review", "delivery"].includes(step.id) && (!currentBoard || board?.edits_pending)) return { ...step, state: step.id === "storyboard" && preparation.confirmed && preparation.assets_confirmed ? production.state === "waiting_user" ? "waiting_user" as const : "running" as const : "not_started" as const };
      if (step.id === "storyboard" && board?.confirmed) return { ...step, state: "done" as const };
      if (step.id === "shots" && mvFacts?.stages.some(stage => stage.key === "sample_generation" && stage.state === "done")) return { ...step, state: "done" as const };
      return step;
    });
    const estimate = rootGrant?.estimate ?? this.estimateFor(production);
    const repair = currentBoard && mvFacts?.aspect_view?.sample?.reworking_shot_ids?.length ? mvFacts.aspect_view.stages.find(stage => stage.key === 'sample_generation' && stage.state === 'running') : null;
    const waiting = repair && view.waiting?.kind === 'agent' ? { ...view.waiting, label: repair.detail } : view.waiting;
    return { ...view, estimate, steps, mv_preparation: result, ...(mvFacts?.aspect_view ? { mv_pipeline: mvFacts.aspect_view } : {}), waiting: !preparation.scope ? null : waiting?.kind === "confirm_start" ? { ...waiting, estimate } : waiting };
  }

  private estimateFor(production: AutopilotProductionRow, options: EstimateOptions = {}): AutopilotEstimate {
    return productionEstimate(production, this.store, options);
  }

  estimate(input: EstimateAutopilotInput): AutopilotEstimate { return computeEstimate(AutopilotBrief.parse(input.brief)); }

  async create(raw: CreateAutopilotProductionInput): Promise<CreateAutopilotProductionResult> {
    const input = CreateAutopilotProductionInput.parse(raw), brief = input.brief;
    const request_sha256 = snapshotHash({ brief, created_via: input.created_via });
    const known = this.store.findProductionByKey(input.idempotency_key);
    let production: AutopilotProductionRow, reused: boolean;
    if (known) {
      // The same key again: the existing production, or a conflict when the request differs. The kind's checks are not run a second time.
      ({ production, reused } = this.store.createProduction({ production_id: known.production_id, kind: known.kind, title: known.title, brief, brief_sha256: briefSha256(brief), idempotency_key: input.idempotency_key,
        request_sha256, created_via: input.created_via, song_id: known.song_id, aspect: known.aspect, run_root: known.run_root }));
    } else {
      const kind = this.options.kinds.get(brief.kind);
      if (!kind) throw err(AUTOPILOT_ERROR_CODES.KIND_UNAVAILABLE, `${brief.kind === "mv" ? "MV" : "漫剧"}自动制作还没有上线`, "沿用现有流程：在「制作」页用「新建」给出的那句话交给 Agent，或直接用 acp mv、acp sop 命令。", 503);
      const productionId = this.options.newId?.() ?? `ap_${randomUUID()}`;
      const prepared = (await kind.prepareCreate?.(brief, productionId)) ?? {};
      const storedBrief = brief.kind === "mv" && brief.flow_version === "script_first" ? { ...brief, preflight_policy: "v1" as const } : brief;
      ({ production, reused } = this.store.createProduction({ production_id: productionId, kind: brief.kind, title: (prepared.title ?? (brief.kind === "drama" ? brief.title : `MV ${brief.song_id}`)).slice(0, 120), brief: storedBrief,
        brief_sha256: briefSha256(storedBrief), idempotency_key: input.idempotency_key, request_sha256, created_via: input.created_via,
        song_id: brief.kind === "mv" ? brief.song_id : null, aspect: brief.kind === "mv" ? brief.aspect : null, run_root: prepared.run_root ?? null, ...(prepared.version_id ? { version_id: prepared.version_id } : {}) }));
      if (!reused && brief.kind === "drama" && production.state === "draft") {
        const estimate = this.estimateFor(production);
        this.store.transaction(() => {
          this.store.insertGrant({ production_id: production.production_id, kind: "start", root_grant_id: null, estimate, caps: estimate.caps, human_auth: { mode: "drama_full_auto" } });
          this.store.updateProduction(production.production_id, production.revision, { state: "queued", state_detail: {} });
        });
        this.options.driver().wake(production.production_id, "drama:auto_start");
      }
    }
    return { production: await this.view(production.production_id), reused };
  }

  async confirm(productionId: string, raw: Parameters<AutopilotService["confirm"]>[1], humanAuth: Record<string, unknown>): Promise<ConfirmAutopilotResult> {
    const input = ConfirmAutopilotInput.parse(raw), production = this.require(productionId);
    // A raise that asks for the totals already in force changes nothing. While the production waits for a raise it is refused out loud (a button that does nothing must not look like success);
    // after the production has moved on, the same click again is the repeated press below.
    if (input.kind === "raise") this.refuseUnchangedRaise(production, input.caps, false);
    const existing = this.store.grants(productionId).find(grant => grant.kind === input.kind && grant.estimate_digest === input.estimate_digest);
    // Pressing the same button twice: the same grant, whatever the production did in between.
    if (existing) return { production: await this.view(productionId), grant: grantView(existing), reused: true };
    if (input.kind === "start") await this.confirmStart(production, input, humanAuth);
    else if (input.kind === "raise") this.confirmRaise(production, input, humanAuth);
    else this.confirmRetryRound(production, input, humanAuth);
    const grant = this.store.grants(productionId).find(item => item.kind === input.kind && item.estimate_digest === input.estimate_digest)!;
    this.options.driver().wake(productionId, `confirmed:${input.kind}`);
    return { production: await this.view(productionId), grant: grantView(grant), reused: false };
  }

  private async confirmStart(production: AutopilotProductionRow, input: Extract<ReturnType<typeof ConfirmAutopilotInput.parse>, { kind: "start" }>, humanAuth: Record<string, unknown>): Promise<void> {
    if (production.state !== "draft") throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "这个制作已经确认过开工了", "用 acp autopilot get 看现在的进展。");
    if (production.brief.kind === "mv" && production.brief.flow_version === "script_first") {
      const prep = this.store.mvPreparation?.(production.production_id), kind = this.options.kinds.get("mv");
      if (!prep?.scope) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "请先选择 MV 范围", "在页面选择推荐片段或整首歌后再确认费用。");
      const facts = kind ? await kind.collectFacts(production, this.store.jobs(production.production_id)) as MvKindFacts : null;
      if (facts?.song.finalized_version_id !== prep.version_id) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "歌曲定稿版本已变化", "新建制作。");
    }
    const estimate = this.estimateFor(production);
    if (input.estimate_digest !== estimate.digest) throw err(AUTOPILOT_ERROR_CODES.ESTIMATE_CHANGED, "你确认的估算已经变了（内容或 RunningHub 费率有更新）", "刷新后看新的估算，再确认一次。");
    this.store.transaction(() => {
      this.store.insertGrant({ production_id: production.production_id, kind: "start", root_grant_id: null, estimate, caps: estimate.caps, human_auth: humanAuth });
      this.store.updateProduction(production.production_id, input.expected_revision, { state: "queued", state_detail: {} });
    });
  }

  private confirmRaise(production: AutopilotProductionRow, input: Extract<ReturnType<typeof ConfirmAutopilotInput.parse>, { kind: "raise" }>, humanAuth: Record<string, unknown>): void {
    const current = this.store.currentCaps(production.production_id);
    if (!current) throw err(AUTOPILOT_ERROR_CODES.NO_START_GRANT, "这个制作还没有确认开工，没有可以加的预算", "先在页面确认费用并开工。");
    if (!capsOnlyGrow(current, input.caps)) throw err(AUTOPILOT_ERROR_CODES.CAPS_CANNOT_SHRINK, "新的上限不能比现在的低", "加预算只能往上加。", 422);
    this.refuseUnchangedRaise(production, input.caps, true);
    const estimate = this.estimateFor(production, { caps: input.caps });
    if (input.estimate_digest !== estimate.digest) throw err(AUTOPILOT_ERROR_CODES.ESTIMATE_CHANGED, "你确认的估算已经变了", "刷新后看新的估算，再确认一次。");
    const waitingForIt = production.state === "waiting_user" && production.state_detail.waiting?.kind === "raise_budget";
    this.store.transaction(() => {
      this.store.insertGrant({ production_id: production.production_id, kind: "raise", root_grant_id: null, estimate, caps: input.caps, human_auth: humanAuth });
      this.store.updateProduction(production.production_id, input.expected_revision, waitingForIt ? { state: "running", state_detail: { resumed_at: iso(this.now()) } } : { bump: true });
      // Only the ceiling of the ledger account moves (the grant ids it holds are the root's, and a raise keeps them): both or neither, so the ledger never disagrees with the caps in force.
      if (production.project_id) this.options.budget?.raiseAutopilotCeiling(production.project_id);
    });
  }

  private refuseUnchangedRaise(production: AutopilotProductionRow, caps: AutopilotCaps, always: boolean): void {
    const current = this.store.currentCaps(production.production_id);
    if (!current || !sameCaps(current, caps)) return;
    if (!always && !(production.state === "waiting_user" && production.state_detail.waiting?.kind === "raise_budget")) return;
    throw err(AUTOPILOT_ERROR_CODES.CAPS_UNCHANGED, "这次加预算没有改变任何上限，什么也不会发生", "到页面上看现在等的是什么；上限已到系统最大值时只能结束这次制作。");
  }

  private confirmRetryRound(production: AutopilotProductionRow, input: Extract<ReturnType<typeof ConfirmAutopilotInput.parse>, { kind: "retry_round" }>, humanAuth: Record<string, unknown>): void {
    const caps = this.store.currentCaps(production.production_id);
    if (!caps) throw err(AUTOPILOT_ERROR_CODES.NO_START_GRANT, "这个制作还没有确认开工", "先在页面确认费用并开工。");
    if (production.state !== "waiting_user" || production.state_detail.waiting?.kind !== "retry_round" || production.state_detail.retry_step !== input.step)
      throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "这个制作现在没有在等「再来一轮」", "刷新页面，看现在等的是什么。");
    const estimate = this.estimateFor(production, { caps, retry: { round: production.round, step: input.step } });
    if (input.estimate_digest !== estimate.digest) throw err(AUTOPILOT_ERROR_CODES.ESTIMATE_CHANGED, "你确认的估算已经变了", "刷新后再确认一次。");
    this.store.transaction(() => {
      this.store.insertGrant({ production_id: production.production_id, kind: "retry_round", root_grant_id: null, estimate, caps, human_auth: humanAuth });
      this.store.updateProduction(production.production_id, input.expected_revision, { state: "running", round: production.round + 1, state_detail: { resumed_at: iso(this.now()) } });
    });
  }

  list(query: AutopilotListQuery): AutopilotList {
    return { productions: this.store.listProductions({ ...(query.state ? { state: query.state } : {}), ...(query.kind ? { kind: query.kind } : {}), ...(query.limit ? { limit: Number(query.limit) } : {}) }).map(row => summaryOf(row, this.store)) };
  }

  async decideMvPreparation(id: string, raw: MvPreparationDecision, humanAuth: Record<string, unknown>): Promise<AutopilotProductionView> {
    const input = MvPreparationDecision.parse(raw), production = this.require(id), preparation = this.store.mvPreparation?.(id);
    if (!preparation || production.brief.kind !== "mv" || production.brief.flow_version !== "script_first" || preparation.song_id !== production.song_id) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "这个制作没有匹配的准备记录", "刷新制作页面。");
    if (input.expected_revision !== production.revision || input.version_id !== preparation.version_id) throw err(AUTOPILOT_ERROR_CODES.REVISION_CONFLICT, "页面内容或歌曲版本已变化", "刷新后重新查看。");
    const kind = this.options.kinds.get("mv");
    if (!kind) throw err(AUTOPILOT_ERROR_CODES.KIND_UNAVAILABLE, "MV 制作不可用", "检查 Runtime。", 503);
    const jobs = this.store.jobs(id), facts = await kind.collectFacts(production, jobs) as MvKindFacts;
    const inFlight = jobs.some(job => ["queued", "running", "unknown"].includes(job.state)) || ["queued", "running"].includes(facts.marker?.state ?? "") || Boolean(facts.storyboard?.edits_pending);
    if (facts.song.finalized_version_id !== preparation.version_id) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "歌曲定稿版本已变化", "新建制作。");
    if (input.kind === "scope") {
      if (production.state !== "draft" || preparation.scope) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "范围已经选择或制作已开工", "刷新制作页面。");
      const digest = snapshotHash({ production_id: id, song_id: preparation.song_id, version_id: preparation.version_id, scope: input.scope });
      this.store.transaction(() => { this.store.updateProduction(id, input.expected_revision, { bump: true }); this.store.setMvScope!(id, input.scope, digest, humanAuth); });
    } else if (input.kind === "outline" || input.kind === "regenerate_outline") {
      const draft = preparation.confirmed ? preparation : outlineDraft(jobs, production.round, preparation.outline_floor_round === production.round ? preparation.outline_floor_attempt : 0);
      if (!["waiting_user", "delivered"].includes(production.state) || inFlight || !preparation.scope || !preparation.scope_digest || !facts.director || facts.director.window.scope !== preparation.scope || !draft ||
          input.source_digest !== outlineSourceDigest(facts.director, preparation.scope_digest) || input.source_digest !== draft.source_digest || input.outline_digest !== draft.outline_digest)
        throw err(AUTOPILOT_ERROR_CODES.REVISION_CONFLICT, "大纲或歌曲窗口已变化", "刷新后重新查看并确认。");
      // A structured outline (mv-outline-v2) is normalized and checked again here; its preflight items are the music-section groups. An older outline keeps one item per section.
      let outline = input.kind === "outline" ? input.outline : null, items = outline ? outline.sections.map((_, index) => ({ id: `section_${index + 1}` })) : [];
      if (input.kind === "outline" && (draft.outline?.structure || input.outline.structure)) ({ outline, items } = confirmStructuredOutline(input.outline, facts.director, production.brief));
      if (input.kind === "outline" && production.brief.preflight_policy) {
        const review = requireMvPreflight(input.review, "outline", items);
        const age = outline!.characters.map(mvPersonAgeProblem).find(Boolean);
        if (age) throw err("MV_CAST_AGE", age, "修改人物描述后重新验收大纲。只改文字不能代替实际选角。");
        humanAuth = { ...humanAuth, preflight_review: review };
      }
      this.store.transaction(() => {
        this.store.updateProduction(id, input.expected_revision, { state: "running", state_detail: {}, bump: true });
        // The assets were synced from the outline confirmed before (none after 「重新生成大纲」): a person or scene the edit described anew keeps its asset.
        if (input.kind === "outline") { this.store.confirmMvOutline!(id, input.source_digest, outline!, outlineDigest(input.source_digest, outline!), humanAuth); this.store.syncMvAssets!(id, outline!, preparation.confirmed ? preparation.outline : null); }
        else {
          const attempts = jobs.filter(job => job.round === production.round).map(job => Number(/^script\.outline\.(\d+)$/u.exec(job.job_key)?.[1] ?? 0));
          this.store.regenerateMvOutline!(id, production.round, Math.max(0, ...attempts));
        }
      });
      this.options.driver().wake(id, input.kind === "outline" ? "mv_outline_confirmed" : "mv_outline_regenerate");
    } else {
      if (!["waiting_user", "delivered"].includes(production.state) || inFlight || !preparation.confirmed || !preparation.outline_digest || !preparation.scope_digest || !facts.director ||
          outlineSourceDigest(facts.director, preparation.scope_digest) !== preparation.source_digest)
        throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "请先确认当前大纲，并等待在途任务结束或完成对账", "刷新制作页面。");
      const asset = "asset_id" in input ? preparation.assets?.find(item => item.asset_id === input.asset_id) : null;
      if ("asset_id" in input && !asset) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "人物或场景已变化", "刷新后重新选择。");
      if (jobs.some(job => job.job_key.startsWith("cast.asset.") && ["queued", "running", "unknown"].includes(job.state)))
        throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "资产图片任务尚未结束", "等待任务完成；结果未知时先对账。");
      if (input.kind === "asset_add" && (preparation.assets ?? []).filter(item => item.kind === input.asset_kind).length >= 20)
        throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "人物或场景已达到数量上限", "先移除不需要的项目。");
      if (input.kind === "asset_remove" && asset?.kind === "scene" && preparation.assets?.filter(item => item.kind === "scene").length === 1)
        throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "至少保留一个场景", "先添加其他场景。");
      if (input.kind === "asset_generate" && !this.store.rootGrant(id)?.estimate.items.some(item => item.id === "keyframes" && item.label === "人物、场景与分镜图（确认分镜前生成）"))
        throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "原开工授权没有涵盖人物和场景图片", "使用涵盖人物、场景与分镜图的新报价重新开工。");
      if (input.kind === "asset_select") this.validateMvAssetSelection(id, asset!, input, jobs);
      if (input.kind === "asset_select_version") {
        const version = asset!.versions.find(item => item.asset_version_id === input.asset_version_id && item.description === asset!.description);
        if (!version) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "图片版本不属于当前资产描述", "选择当前描述对应的图片版本。");
        this.validateMvMaterial(version.material_id, version.sha256);
      }
      if (production.brief.preflight_policy) {
        const personDescription = input.kind === "asset_add" && input.asset_kind === "person" || input.kind === "asset_change" && asset?.kind === "person" ? input.description : input.kind === "asset_generate" && asset?.kind === "person" ? asset.description : null;
        const age = personDescription !== null ? mvPersonAgeProblem(personDescription) : null;
        if (age) throw err("MV_CAST_AGE", age, "修改人物描述后再生成或选择。");
      }
      if (input.kind === "assets_confirm") {
        // A structured outline's segments name their people and scenes: each needs its asset with a picture, and every lead singer still has the song's voice (plan section 7.2).
        const problems = outlineAssetProblems(preparation.outline, preparation.assets ?? [], facts.director.song.style);
        if (problems.length) throw err("MV_OUTLINE_ASSETS_INCOMPLETE", `人物与场景还不能确认：${problems.slice(0, 4).join("；")}`.slice(0, 900), "生成或选择图片；把主唱的描述改回写明女性或男性；或回到大纲修改这些段，重新确认大纲会补回缺的人物和场景。");
        if (production.brief.preflight_policy) humanAuth = { ...humanAuth, preflight_review: requireMvPreflight(input.review, "assets", (preparation.assets ?? []).map(a => ({ id: a.asset_id, person: a.kind === "person" }))) };
        if (!preparation.assets_digest || input.assets_digest !== preparation.assets_digest) throw err(AUTOPILOT_ERROR_CODES.REVISION_CONFLICT, "人物或场景图片已变化", "刷新后重新确认。");
        for (const item of preparation.assets ?? []) {
          const version = item.versions.find(value => value.asset_version_id === item.current_version_id);
          if (!version) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "每项人物和场景都需要实际图片", "选择或生成图片后确认。");
          this.validateMvMaterial(version.material_id, version.sha256);
        }
      }
      this.store.transaction(() => {
        this.store.updateProduction(id, input.expected_revision, { state: input.kind === "asset_generate" || input.kind === "assets_confirm" ? "running" : "waiting_user", state_detail: production.state_detail, bump: true });
        if (input.kind === "assets_confirm") this.store.confirmMvAssets!(id, preparation.outline_digest!, input.assets_digest, humanAuth);
        else this.store.changeMvAsset!(id, input);
      });
      if (input.kind === "asset_generate" || input.kind === "assets_confirm") this.options.driver().wake(id, `mv_${input.kind}`);
    }
    return this.view(id);
  }

  private validateMvMaterial(materialId: string, sha256: string): void {
    const runtime = this.options.runtime;
    if (!runtime) throw err(AUTOPILOT_ERROR_CODES.KIND_UNAVAILABLE, "素材服务不可用", "使用完整 Runtime。", 503);
    const material = runtime.resolveMaterialFile(materialId), file = runtime.readMaterialV2Bytes(materialId);
    if (!file.mime.startsWith("image") || material.sha256 !== sha256 || createHash("sha256").update(file.bytes).digest("hex") !== sha256 || runtime.getStore().db.prepare("SELECT 1 FROM material_soft_deletes WHERE material_id=?").get(materialId))
      throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "图片已删除或内容与选择时不一致", "刷新素材并重新选择。");
  }

  private validateMvAssetSelection(id: string, asset: NonNullable<NonNullable<import("@acp/contract/autopilot").MvPreparation["assets"]>[number]>, input: Extract<MvPreparationDecision, { kind: "asset_select" }>, jobs: ReturnType<AutopilotStore["jobs"]>): void {
    this.validateMvMaterial(input.material_id, input.sha256);
    if (input.source === "generated") {
      const job = jobs.find(item => item.job_id === input.source_id && item.production_id === id && item.state === "passed" && item.job_key.startsWith(`cast.asset.${asset.asset_id}.`) && item.intent.description === asset.description);
      const result = job?.result as { material_id?: string; sha256?: string } | null;
      if (!job || result?.material_id !== input.material_id || result.sha256 !== input.sha256) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "候选图不属于本项资产", "选择当前资产的生成结果。");
    } else {
      const library = new MaterialLibraryService(this.options.runtime!);
      const matches = library.catalog({ category: asset.kind, kind: "image", search: input.source_id, limit: 200 }).items;
      if (!matches.some(item => item.asset_id === input.source_id && item.material_id === input.material_id)) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, "图片不是当前资产库中的对应人物或场景", "刷新资产库后重新选择。");
    }
  }

  get(productionId: string): Promise<AutopilotProductionView> { return this.view(productionId); }

  events(productionId: string, query: AutopilotEventsQuery): AutopilotEventPage {
    this.require(productionId);
    return this.store.eventsAfter(productionId, Number(query.after ?? 0), Number(query.limit ?? 100));
  }

  drive(productionId: string): Promise<DriveAutopilotResult> { this.require(productionId); return this.options.driver().drive(productionId); }

  async pause(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> {
    const production = this.require(productionId);
    if (["draft", "paused", ...AUTOPILOT_FINAL_PRODUCTION_STATES].includes(production.state)) throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, `制作现在是 ${production.state}，不能暂停`, "只有已开工、没结束的制作才能暂停。");
    this.store.updateProduction(productionId, input.expected_revision, { state: "paused", state_detail: { paused_from: production.state, ...(production.state_detail.waiting ? { waiting: production.state_detail.waiting } : {}) } });
    return this.view(productionId);
  }

  async resume(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> {
    const production = this.require(productionId);
    if (production.state !== "paused") throw err(AUTOPILOT_ERROR_CODES.BAD_STATE, `制作现在是 ${production.state}，不是暂停的`, "只有暂停的制作才能继续。");
    this.store.updateProduction(productionId, input.expected_revision, { state: "running", state_detail: { resumed_at: iso(this.now()) } });
    this.options.driver().wake(productionId, "resume");
    return this.view(productionId);
  }

  async end(productionId: string, input: EndAutopilotInput): Promise<AutopilotProductionView> {
    this.require(productionId);
    const ended = this.store.updateProduction(productionId, input.expected_revision, { state: "failed", state_detail: { reason: input.reason }, end_reason: "user_ended", end_user_words: input.user_words });
    // The production is final first; then the kind stops what it started (a drama cancels its SOP run), in the driver's background so this request returns at once (review2 finding 3).
    // A failure there is an alert on the journal, never a failed end.
    const driver = this.options.driver();
    if (driver.cleanUpEnded) driver.cleanUpEnded(ended);
    else await runEndHook(this.options.kinds.get(ended.kind), ended, this.store);
    return this.view(productionId);
  }
}
