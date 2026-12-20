import { createHash } from "node:crypto";
import { setImmediate as yieldToIO } from 'node:timers/promises';
import {
  ASSET_CATEGORY_LABELS, MV_RUN_CLOSURE_LABELS, SingerCandidateSet, type AssetCategory, LYRICS_PRONUNCIATION_MIN_MATCH, MUSIC_PIPELINE_RUN_KEY_PREFIX, WORK_BOARD_SCHEMA, WORK_BOARD_SOURCES, WorkBoard, WorkbenchTaskListQuery,
  pipelineStageAwaitsUser, pipelineStageUserSteps,
  type MusicPipelineStageId, type MvAspectUsage, type MvAspectView, type MvStageView, type WorkbenchTaskSummary,
  type WorkBoardDecision, type WorkBoardRunning, type WorkBoardSource, type WorkBoardSourceName, type WorkBoardUsage, type WorkBoardWork, type Yue2LicenseCurrent,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { MusicBoardSong, MusicPipelineService } from "../music/music-pipeline-service.ts";
import type { MvPipelineService } from "../features/video/services/mv-pipeline-service.ts";
import type { SingerService } from "../assets/singer-service.ts";
import type { MusicLicenseService } from "../music/music-license-service.ts";
import type { VideoWorkspaceService } from "../features/video/workbench/video-workspace-service.ts";
import type { ImageWorkspaceService } from "../features/image/workspace-service.ts";
import type { WorkbenchTaskObservationService } from "./task-observation-service.ts";
import { SongService } from "../music/song-service.ts";
import { importedHistory } from "../music/song-import-history.ts";
import { platformsReviewing } from "../music/music-release-status.ts";
import { boardJob, boardStage, graphBoardJobs, mvBoardStages, taskBoardStage } from './board-pipeline.ts';

/**
 * The work board (docs/product-spec.md 7.1, 7.2): what waits for the user, what the agent is doing, and the works, in one read. It composes the services the pages
 * already use (song pipeline, MV pipeline, singer library, YuE2 license, video and image works, production plans, task observation) and decides nothing itself.
 * Each source is read on its own: one that fails shows up in `sources` and leaves only its own part out.
 */
export interface WorkBoardDeps {
  runtime: RuntimeService;
  music: Pick<MusicPipelineService, "boardSongs">;
  mv: Pick<MvPipelineService, "pipeline" | "hasTables">;
  singers: Pick<SingerService, "list"> | null;
  license: Pick<MusicLicenseService, "current">;
  videos: Pick<VideoWorkspaceService, "views">;
  images: Pick<ImageWorkspaceService, "views">;
  tasks: Pick<WorkbenchTaskObservationService, "list"> & Partial<Pick<WorkbenchTaskObservationService, "detail">>;
}
export interface WorkBoardOptions {
  /** Clock in ms (tests inject it); default Date.now. The song and MV services stall-mark with their own clock: give them the same one. */
  now?: () => number;
  /** How long a read is reused; default 5 s (concurrent reads always share one). */
  ttlMs?: number;
}

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** A song or MV with no run record and no activity for this long is a historical import, not something the agent is doing. */
const HISTORY_DAYS = 7;
const STALL_MINUTES = 15;
const WORKS_LIMIT = 100;
const enc = encodeURIComponent;
const ASPECT_NAME: Record<string, string> = { "9:16": "抖音竖屏", "16:9": "B 站横屏" };

const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max - 1) + "…" : text;
const digest = (...parts: Array<string | number | null>): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 10);
const timeOf = (value: string | null | undefined): number | null => { if (!value) return null; const time = Date.parse(value); return Number.isFinite(time) ? time : null; };
const iso = (value: string | null | undefined): string | null => { const time = timeOf(value); return time === null ? null : new Date(time).toISOString(); };
const newest = (...values: Array<string | null | undefined>): string | null => {
  const times = values.map(timeOf).filter((time): time is number => time !== null);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
};
const oldest = (...values: Array<string | null | undefined>): string | null => {
  const times = values.map(timeOf).filter((time): time is number => time !== null);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
};
const settled = (state: string): boolean => state === "done" || state === "skipped";
const messageOf = (error: unknown): string => clip(error instanceof Error ? error.message : String(error), 300);
const coins = (value: number | null | undefined): string => value === null || value === undefined ? "暂无历史估算" : `约 ${value} 币`;
const stalledMinutes = (since: string | null, nowMs: number): number | null => {
  const at = timeOf(since), minutes = at === null ? null : Math.floor((nowMs - at) / MINUTE);
  return minutes !== null && minutes >= STALL_MINUTES ? minutes : null;
};

/** A platform state the agent has to look into (the user has nothing to click). */
const BAD_PLATFORM = new Set(["rejected", "submission_unknown", "readback_blocked"]);
/**
 * Delivered (docs/product-spec.md 7.2): every target platform has the song (submitted, under review, approved or live) and nothing else is open, so what is left is the
 * platforms' own review and go-live, no step of the agent's or the user's. A rejection, an unconfirmed submission or a platform step of the user's is not delivered.
 */
const delivered = (song: MusicBoardSong): boolean => {
  const stages = song.stages.filter(item => item.id !== "mv_confirm"), distribution = stages.find(item => item.id === "music_distribution");
  return !!distribution && platformsReviewing(distribution) && song.platforms.length > 0 && !song.platforms.some(platform => platform.needs_user || BAD_PLATFORM.has(platform.state))
    && stages.every(item => item === distribution || settled(item.state));
};
/** 「汽水音乐审核中、腾讯音乐人已上线」: where each platform is. */
const platformLine = (song: MusicBoardSong): string => song.platforms.map(platform => `${platform.name}${platform.label}`).join("、");
const SONG_ASKS: Partial<Record<MusicPipelineStageId, string>> = {
  model_listening: "试听后判断歌词（点「确认定稿」认可，或「不认可」）", user_final: "试听后点「确认定稿」或「不认可」", release_authorized: "核对发行摘要后点「授权发行」",
};
const PLAN_SCOPE_LABEL: Record<string, string> = { source: "来源审核", prompt: "提示词审核", shot: "镜头审核", pair: "镜头衔接审核", subtitle: "字幕审核", audio: "音频审核", final: "最终审核", delivery: "交付审核" };
const MV_DECISION_KIND: Partial<Record<MvStageView["key"], WorkBoardDecision["kind"]>> = { storyboard_confirm: "confirm_storyboard", sample_confirm: "confirm_sample", mv_confirm: "confirm_mv", clips_select: "select_clips" };
const ACTIVE_JOB = new Set(["queued", "running", "reconciling"]);
const ACTIVE_TASK = new Set(["queued", "running", "inspecting", "reconciling", "cancel_requested", "outcome_unknown", "failed"]);

/** `note`: the source read, but not all of it (some records were skipped); it is reported as `ok: false` with this text. */
type Part = { decisions: WorkBoardDecision[]; running: WorkBoardRunning[]; works: WorkBoardWork[]; note?: string };
const emptyPart = (): Part => ({ decisions: [], running: [], works: [] });

export class WorkBoardService {
  private readonly now: () => number;
  private readonly ttl: number;
  private epoch = 0;
  private cache: { at: number; epoch: number; board: WorkBoard } | null = null;
  private inflight: { epoch: number; promise: Promise<WorkBoard> } | null = null;

  constructor(private readonly deps: WorkBoardDeps, options: WorkBoardOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 5_000;
  }

  /** Drops what was read, so the next read sees a change that was just made (the route module calls this after every write the Runtime accepts). */
  invalidate(): void { this.epoch++; this.cache = null; }

  /** One read at a time (single flight); a read is reused for the ttl unless something was written since. */
  async get(): Promise<WorkBoard> {
    const age = this.cache ? this.now() - this.cache.at : -1;
    // A clock that went backwards never keeps an old read alive.
    if (this.cache && this.cache.epoch === this.epoch && age >= 0 && age < this.ttl) return this.cache.board;
    if (this.inflight && this.inflight.epoch === this.epoch) return this.inflight.promise;
    const epoch = this.epoch;
    const promise = this.build().then(board => {
      if (epoch === this.epoch) this.cache = { at: this.now(), epoch, board };
      return board;
    }).finally(() => { if (this.inflight?.promise === promise) this.inflight = null; });
    this.inflight = { epoch, promise };
    return promise;
  }

  private get db() { return this.deps.runtime.getStore().db; }

  private async build(): Promise<WorkBoard> {
    await yieldToIO();
    const nowMs = this.now(), nowIso = new Date(nowMs).toISOString();
    const results = new Map<WorkBoardSourceName, { part: Part; source: WorkBoardSource }>();
    const run = async (source: WorkBoardSourceName, read: () => Part | Promise<Part>): Promise<void> => {
      try {
        const part = await read();
        results.set(source, { part, source: part.note ? { source, ok: false, error: part.note } : { source, ok: true } });
      } catch (error) { results.set(source, { part: emptyPart(), source: { source, ok: false, error: messageOf(error) } }); }
      await yieldToIO();
    };

    // Songs and releases come from one pass over the songs: the song pipeline's own derivations, light.
    let board: ReturnType<MusicPipelineService["boardSongs"]> | null = null, boardError: string | null = null;
    try { board = this.deps.music.boardSongs(); } catch (error) { boardError = messageOf(error); }
    const skipped = board && board.failed.length ? `有 ${board.failed.length} 首歌无法读取，已跳过` : null;
    const songInfo = new Map((board?.songs ?? []).map(song => [song.song_id, song] as const));
    for (const name of ["songs", "releases"] as const) {
      await run(name, () => {
        if (!board) throw new Error(boardError ?? "歌曲来源不可用");
        const part = emptyPart();
        for (const song of board.songs) this.songPart(song, name, part, nowMs, nowIso);
        if (skipped) part.note = skipped;
        return part;
      });
    }
    await run("mv", () => this.mvPart(songInfo, nowMs, nowIso));
    await run("singers", () => this.singerPart(nowIso));
    await run("assets", () => this.assetPart());
    await run("license", () => this.licensePart(nowIso));
    const videoProjects = new Set<string>(), imageProjects = new Set<string>();
    await run("videos", () => this.videoPart(nowMs, nowIso, videoProjects));
    await run("images", () => this.imagePart(nowMs, nowIso, imageProjects));
    await run("plans", () => this.planPart(nowIso));
    const taskScope = new Set<string>([...(board?.songs ?? []).map(song => song.project_id), ...videoProjects, ...imageProjects, ...this.mvProjectIds()]);
    await run("tasks", () => this.taskPart(nowMs, nowIso, taskScope));

    const sources = WORK_BOARD_SOURCES.map(name => results.get(name)?.source ?? { source: name, ok: false, error: "没有读取" });
    const all = [...results.values()].map(entry => entry.part);
    const decisions = all.flatMap(part => part.decisions).sort((a, b) => a.since.localeCompare(b.since) || a.key.localeCompare(b.key));
    const running = all.flatMap(part => part.running).sort((a, b) => Number(a.stalled) - Number(b.stalled) || (b.last_progress_at ?? "").localeCompare(a.last_progress_at ?? "") || a.key.localeCompare(b.key));
    const works = all.flatMap(part => part.works).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.key.localeCompare(b.key));
    return WorkBoard.parse({ schema: WORK_BOARD_SCHEMA, generated_at: nowIso, sources,
      counts: { decide: decisions.length, running: running.filter(row => !row.stalled && !row.handoff && row.stage.state === "running").length, stalled: running.filter(row => row.stalled).length, works: works.length },
      decisions, running, works: works.slice(0, WORKS_LIMIT) });
  }

  // ---- songs and releases -------------------------------------------------------------------------------------------------------------
  /** `songs` carries the song itself up to its final listening; `releases` carries it from the finalization on (package, authorization, platforms). */
  private songPart(song: MusicBoardSong, source: "songs" | "releases", part: Part, nowMs: number, nowIso: string): void {
    const href = `/music?song=${enc(song.song_id)}`, usage = songUsage(song);
    const base = { title: song.title, project_id: song.project_id, cover_material_id: song.cover_material_id, href };
    const subject = { type: "song" as const, id: song.song_id };
    const fallbackSince = iso(song.updated_at) ?? nowIso;
    if (source === "songs") {
      // One question per song before its finalization: the listening (the lyrics check hands over to it).
      const stage = song.stages.find(item => item.state === "waiting_user" && (item.id === "model_listening" || item.id === "user_final"));
      if (stage) {
        const since = iso(stage.last_progress_at ?? stage.updated_at) ?? fallbackSince, facts: WorkBoardDecision["facts"] = [];
        if (song.pronunciation_match !== null) facts.push({ label: "发音匹配", value: `${Math.round(song.pronunciation_match * 1000) / 10}%（门槛 ${Math.round(LYRICS_PRONUNCIATION_MIN_MATCH * 100)}%）` });
        if (song.production?.freeze) facts.push({ label: "本轮渲染", value: `${song.production.renders_in_round}/${song.production.render_cap}` });
        if (stage.detail) facts.push({ label: "说明", value: clip(stage.detail, 160) });
        const ask = SONG_ASKS[stage.id]!;
        part.decisions.push({ key: `listen_finalize:${song.song_id}:${digest(since)}`, kind: "listen_finalize", ask, subject, since, facts, usage, ...base, href: `${href}&stage=user_final` });
      }
    } else {
      // The page steps only the user can do (YuE2 license), also while the agent fixes another finding of the same precheck.
      const preparation = song.stages.find(item => item.id === "release_package" && pipelineStageAwaitsUser(item));
      if (preparation && !song.stages.some(item => item.state === "waiting_user" && (item.id === "user_final" || item.id === "model_listening"))) {
        const since = iso(preparation.last_progress_at ?? preparation.updated_at) ?? fallbackSince;
        part.decisions.push({ key: `release_steps:${song.song_id}:${digest(since)}`, kind: "release_steps", subject, since, usage: null, ...base,
          ask: pipelineStageUserSteps(preparation) || "完成本人确认后，继续发行准备", facts: [], href: `${href}&stage=release_package` });
      }
      const stage = song.stages.find(item => item.id === "release_authorized");
      if (stage?.state === "waiting_user") {
        const since = iso(stage.last_progress_at ?? stage.updated_at) ?? fallbackSince, facts: WorkBoardDecision["facts"] = [];
        if (song.release_slug) facts.push({ label: "发行包", value: song.release_slug });
        if (stage.detail) facts.push({ label: "说明", value: clip(stage.detail, 160) });
        part.decisions.push({ key: `authorize_release:${song.song_id}:${digest(since)}`, kind: "authorize_release", ask: SONG_ASKS.release_authorized!, subject, since, facts, usage: null, ...base, href: `${href}&stage=release_authorized` });
      }
      for (const platform of song.platforms) {
        if (!platform.needs_user || !platform.user_action) continue;
        const since = iso(platform.updated_at) ?? fallbackSince;
        part.decisions.push({ key: `platform_submit:${song.song_id}:${digest(platform.platform, since)}`, kind: "platform_submit", subject, since, usage: null, ...base,
          title: `${song.title} · ${platform.name}`, ask: `在${platform.name}页面点${platform.user_action.button}（${platform.user_action.where}）`,
          facts: [{ label: "平台", value: platform.name }, { label: "状态", value: platform.label }] });
      }
    }
    const row = this.songRow(song, nowMs);
    if (row && (row.kind === "song") === (source === "songs")) part.running.push(row);
    if (source === "songs") part.works.push(this.songWork(song, row, nowIso));
  }

  private songRow(song: MusicBoardSong, nowMs: number): WorkBoardRunning | null {
    const stages = song.stages.filter(item => item.id !== "mv_confirm");
    // A decision waiting on the user is the user's, whatever else is open; a song that is live everywhere has nothing left to do.
    if (stages.some(item => item.state === "waiting_user") || song.platforms.some(platform => platform.needs_user)) return null;
    if (song.platforms.length > 0 && song.platforms.every(platform => platform.state === "published")) return null;
    // Submitted everywhere and only the platforms' review or go-live is left: delivered, a finished work and not something anybody is doing.
    if (delivered(song)) return null;
    const working = stages.find(item => item.state === "running"), blocked = stages.find(item => item.state === "blocked"), badPlatform = song.platforms.find(platform => BAD_PLATFORM.has(platform.state));
    // The agent's next stage is ready but has not started past the stall window (the song page marks it 「可能停滞」), also when no decision of the user came right
    // before it (no handoff): it is still the agent's open step, unless the next step is a page step of the user's (the YuE2 license, a full listening).
    const overdue = song.next_step?.owner === "user" ? undefined : stages.find(item => item.state === "pending" && item.stalled);
    if (!working && !blocked && !song.handoff && !badPlatform && !overdue) return null;
    const activity = newest(song.updated_at, song.authorized_at, ...stages.map(item => item.last_progress_at ?? item.updated_at), ...song.platforms.map(platform => platform.updated_at));
    if (!song.has_run_records && (activity === null || nowMs - timeOf(activity)! > HISTORY_DAYS * DAY)) return null;
    const current: { id: string; label: string; state: string; owner?: string; last_progress_at?: string | null } = working ?? blocked
      ?? (song.handoff ? stages.find(item => !settled(item.state)) : undefined) ?? overdue
      ?? (badPlatform ? { id: "platforms", label: "平台发布", state: "blocked", last_progress_at: badPlatform.updated_at } : stages.at(-1)!);
    const step = song.next_step, stalledStages = stages.filter(item => item.stalled);
    const stalled = stalledStages.length > 0 || step?.stalled === true;
    const stalledSince = oldest(...stalledStages.map(item => item.last_progress_at), step?.stalled ? step.since : null);
    const owner = (step?.owner ?? current.owner ?? "agent") as "agent" | "system" | "user";
    return {
      key: `${song.finalized ? "release" : "song"}:${song.song_id}`, kind: song.finalized ? "release" : "song", title: song.title, cover_material_id: song.cover_material_id,
      stage: { id: current.id, label: current.label, state: current.state },
      strip: song.stages.map(item => ({ id: item.id, label: item.label, state: item.state, stalled: item.stalled, detail: item.detail,
        ...(item.jobs && item.counts ? { jobs: item.jobs, counts: item.counts } : {}) })),
      owner, last_progress_at: iso(current.last_progress_at ?? step?.since) ?? iso(song.updated_at),
      stalled, stalled_minutes: stalled && stalledSince ? Math.max(STALL_MINUTES, Math.floor((nowMs - timeOf(stalledSince)!) / MINUTE)) : null,
      handoff: song.handoff, continue_line: step?.continue_line ?? null, usage: songUsage(song),
      ...(song.platforms.length ? { platforms: song.platforms.map(platform => ({ platform: platform.platform, name: platform.name, state: platform.state, label: platform.label, needs_user: platform.needs_user })) } : {}),
      href: `/music?song=${enc(song.song_id)}`,
    };
  }

  private songWork(song: MusicBoardSong, row: WorkBoardRunning | null, nowIso: string): WorkBoardWork {
    const live = song.platforms.length > 0 && song.platforms.every(platform => platform.state === "published");
    const blocked = song.stages.find(item => item.id !== "mv_confirm" && item.state === "blocked");
    let state: WorkBoardWork["state"], status: string;
    if (song.stages.some(item => item.id !== "mv_confirm" && pipelineStageAwaitsUser(item)) || song.platforms.some(platform => platform.needs_user)) { state = "decide"; status = "等你决定"; }
    else if (row) { state = row.stalled ? "stall" : row.stage.state === "blocked" ? "fail" : "run"; status = row.stalled ? `可能停滞：${row.stage.label}` : row.stage.state === "blocked" ? `受阻：${row.stage.label}` : song.handoff ? `等 Agent 接手：${row.stage.label}` : `进行中：${row.stage.label}`; }
    else if (live) { state = "done"; status = "已上线"; }
    else if (delivered(song)) { state = "done"; status = clip(`已交付 · ${platformLine(song)}`, 120); }
    else if (song.finalized) { state = "done"; status = song.authorized_at ? "已授权发行" : "已定稿"; }
    else if (blocked) { state = "fail"; status = `受阻：${blocked.label}`; }
    else { state = "idle"; status = "还没有进展"; }
    return { key: `song:${song.song_id}`, type: "song", title: song.title, cover_material_id: song.cover_material_id, state, status, updated_at: iso(song.updated_at) ?? nowIso, usage: songUsage(song), href: `/music?song=${enc(song.song_id)}` };
  }

  // ---- MV --------------------------------------------------------------------------------------------------------------------------------
  private mvProjectIds(): string[] {
    try { return (this.db.prepare("SELECT DISTINCT mv_project_id FROM mv_runs WHERE mv_project_id IS NOT NULL").all() as Array<{ mv_project_id: string }>).map(row => row.mv_project_id); } catch { return []; }
  }
  private mvSongIds(): string[] {
    const ids = new Set<string>();
    for (const row of this.db.prepare("SELECT song_id FROM mv_runs UNION SELECT song_id FROM mv_storyboards").all() as Array<{ song_id: string }>) ids.add(row.song_id);
    try {
      const prefix = MUSIC_PIPELINE_RUN_KEY_PREFIX.mv_candidate;
      for (const row of this.db.prepare("SELECT run_key FROM music_pipeline_runs WHERE kind='mv_candidate'").all() as Array<{ run_key: string }>) if (row.run_key.startsWith(prefix)) ids.add(row.run_key.slice(prefix.length));
    } catch { /* no legacy runs table */ }
    const active = new Set((this.db.prepare("SELECT s.song_id FROM songs s JOIN projects p ON p.project_id=s.project_id WHERE p.status='active'").all() as Array<{ song_id: string }>).map(row => row.song_id));
    return [...ids].filter(id => active.has(id)).sort();
  }

  private mvPart(songs: Map<string, MusicBoardSong>, nowMs: number, nowIso: string): Part {
    const part = emptyPart();
    if (!this.deps.mv.hasTables()) return part;
    let failed = 0;
    for (const songId of this.mvSongIds()) {
      try {
        const known = songs.get(songId), song = known ? null : new SongService(this.deps.runtime).get(songId);
        const title = known?.title ?? song!.brief.title, projectId = known?.project_id ?? song!.project_id, cover = known?.cover_material_id ?? null;
        for (const aspect of this.deps.mv.pipeline(songId).aspects) if (aspect.started) this.aspectPart({ songId, projectId, title, cover }, aspect, part, nowMs, nowIso);
      } catch { failed++; }
    }
    if (failed) part.note = `有 ${failed} 首歌的 MV 无法读取，已跳过`;
    return part;
  }

  private aspectPart(song: { songId: string; projectId: string; title: string; cover: string | null }, aspect: MvAspectView, part: Part, nowMs: number, nowIso: string): void {
    const { songId, projectId, cover } = song, title = `${song.title}（${ASPECT_NAME[aspect.aspect] ?? aspect.aspect}）`, tag = aspect.tag, href = `/music?song=${enc(songId)}`;
    const usage = mvUsage(aspect.usage), stages = aspect.stages;
    const fallback = iso(aspect.closure?.created_at) ?? iso(aspect.updated_at) ?? newest(...stages.map(stage => stage.updated_at)) ?? nowIso;
    const subject = { type: "mv" as const, id: songId, aspect: aspect.aspect };
    let waiting = false;
    for (const stage of stages) {
      if (stage.state !== "waiting_user") continue;
      const kind = MV_DECISION_KIND[stage.key];
      if (!kind) continue;
      waiting = true;
      const since = iso(stage.updated_at) ?? fallback, facts: WorkBoardDecision["facts"] = [];
      if (kind === "confirm_storyboard" && aspect.storyboard) {
        facts.push({ label: "镜头", value: `${aspect.storyboard.shots.length} 个` }, { label: "预计花费", value: `${coins(aspect.storyboard.estimate.total.expected_coins)}（最多 ${coins(aspect.storyboard.estimate.total.max_coins)}，估算）` });
        if (aspect.singer) facts.push({ label: "歌手", value: aspect.singer.name });
      } else if (kind === "confirm_sample" && aspect.sample) {
        facts.push({ label: "样片镜头", value: `${aspect.sample.shots.length} 个` }, { label: "成片估算", value: `${coins(aspect.sample.final_estimate.expected_coins)}（样片即成片，不额外付费）` });
      } else if (kind === "confirm_mv" && aspect.proposal) {
        if (aspect.proposal.best_of) facts.push({ label: "提示", value: "没有通过全部检查，这是最好的一版" });
      } else if (kind === "select_clips" && aspect.clip_set) facts.push({ label: "短视频", value: `${aspect.clip_set.clips.length} 条` });
      part.decisions.push({ key: `${kind}:${songId}.${tag}:${digest(since)}`, kind, title, ask: clip(stage.detail, 300), project_id: projectId, subject, cover_material_id: cover, since, facts, usage, href });
    }
    // The agent's side of the pipeline: a stage running, blocked, or waiting for the agent to pick up the user's decision.
    const index = stages.findIndex(stage => stage.state === "running" || stage.state === "blocked" || stage.waiting_agent);
    const active: MvStageView | undefined = stages[index];
    let row: WorkBoardRunning | null = null;
    if (active && !waiting) {
      const activity = newest(aspect.updated_at, ...stages.map(stage => stage.updated_at));
      const historical = aspect.updated_at === null && (activity === null || nowMs - timeOf(activity)! > HISTORY_DAYS * DAY);
      if (!historical) {
        const stalled = stages.some(stage => stage.stalled), handoff = stages.some(stage => stage.waiting_agent);
        const since = active.waiting_agent ? newest(...stages.slice(0, index).map(stage => stage.updated_at)) ?? iso(active.updated_at) : iso(active.updated_at);
        row = { key: `mv:${songId}:${tag}`, kind: "mv", title, cover_material_id: cover, stage: { id: active.key, label: active.label, state: active.state },
          strip: mvBoardStages(aspect), owner: active.owner === 'system' ? 'system' : 'agent',
          last_progress_at: since ?? iso(aspect.updated_at), stalled, stalled_minutes: stalled && since ? Math.max(STALL_MINUTES, Math.floor((nowMs - timeOf(since)!) / MINUTE)) : null,
          handoff, continue_line: aspect.resume_command, usage, href };
        const current = row.strip.find(stage => stage.id === active.key);
        if (current) row.stage = { id: current.id, label: current.label, state: current.state };
        part.running.push(row);
      }
    }
    const finished = stages.every(stage => settled(stage.state)), blocked = stages.find(stage => stage.state === "blocked");
    const open = stages.find(stage => !settled(stage.state));
    const [state, status]: [WorkBoardWork["state"], string] = waiting ? ["decide", "等你决定"] : row ? (row.stalled ? ["stall", `可能停滞：${row.stage.label}`] : blocked ? ["fail", `受阻：${blocked.label}`] : ["run", row.handoff ? `等 Agent 接手：${row.stage.label}` : `进行中：${row.stage.label}`])
      : aspect.closure ? ["done", clip(`已结束：${MV_RUN_CLOSURE_LABELS[aspect.closure.reason]}${aspect.closure.superseded_by ? `（${aspect.closure.superseded_by}）` : ""}`, 120)]
      : finished ? ["done", aspect.drafts_note ?? "MV 已完成"] : blocked ? ["fail", `受阻：${blocked.label}`] : ["idle", open ? `停在「${open.label}」` : "还没有进展"];
    part.works.push({ key: `mv:${songId}:${tag}`, type: "mv", title, cover_material_id: cover, state, status, updated_at: fallback, usage, href });
  }

  // ---- singers, license -----------------------------------------------------------------------------------------------------------------
  private assetPart(): Part {
    const part = emptyPart(), db = this.deps.runtime.getStore().db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='asset_generation_profiles'").get()) return part;
    const rows = db.prepare(`SELECT a.* FROM asset_generation_profiles a LEFT JOIN subject_soft_deletes d ON d.subject_id=a.subject_id
      WHERE a.picked_material_id IS NULL AND a.candidate_set_json IS NOT NULL AND a.deleted_at IS NULL AND a.output_purpose='user'
      AND (d.deleted_at IS NULL OR d.restored_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM asset_candidate_generations g WHERE g.subject_id=a.asset_id AND g.status IN ('preparing','running'))`).all();
    for (const row of rows) {
      const set = SingerCandidateSet.parse(JSON.parse(String(row.candidate_set_json))), category = row.category as AssetCategory;
      part.decisions.push({ key: `pick_asset:${row.asset_id}:${digest(set.set_id)}`, kind: 'pick_asset', title: String(row.name),
        ask: `从 ${set.candidates.length} 张候选里选定${ASSET_CATEGORY_LABELS[category]}资产`, project_id: null, subject: { type: 'asset', id: String(row.asset_id) },
        cover_material_id: set.candidates[0]?.material_id ?? null, since: set.created_at, facts: [{ label: '资产分类', value: ASSET_CATEGORY_LABELS[category] }], usage: null,
        href: `/library?category=${category}&asset=${encodeURIComponent(String(row.asset_id))}` });
    }
    return part;
  }

  private singerPart(nowIso: string): Part {
    const part = emptyPart();
    if (!this.deps.singers) throw new Error("歌手库不可用");
    for (const singer of this.deps.singers.list()) {
      if (!singer.roles.includes('singer')) continue;
      if (singer.state !== "awaiting_pick" || !singer.candidate_set || ['preparing','running'].includes(singer.generation?.status ?? '')) continue;
      const set = singer.candidate_set, since = iso(set.created_at) ?? nowIso;
      part.decisions.push({ key: `pick_singer:${singer.subject_id}:${digest(set.set_id)}`, kind: "pick_singer", title: singer.name, ask: `从 ${set.candidates.length} 张候选里选定人物形象`,
        project_id: null, subject: { type: "singer", id: singer.subject_id }, cover_material_id: singer.cover_material_id ?? set.candidates[0]?.material_id ?? null, since,
        facts: [{ label: "候选", value: `${set.candidates.length} 张` }, ...(singer.appearance_brief ? [{ label: "形象说明", value: clip(singer.appearance_brief, 120) }] : [])], usage: null, href: `/library?category=person&asset=${encodeURIComponent(singer.subject_id)}` });
    }
    return part;
  }

  private licensePart(nowIso: string): Part {
    const part = emptyPart(), current: Yue2LicenseCurrent = this.deps.license.current();
    if (current.state !== "pending_confirmation" || !current.license) return part;
    const license = current.license;
    part.decisions.push({ key: `confirm_license:${license.license_id}:${digest(license.text_sha256)}`, kind: "confirm_license", title: "YuE2 官方许可条款",
      ask: "核对 YuE2 官方许可条款后点「确认」（只需确认一次）", project_id: null, subject: { type: "license", id: license.license_id }, cover_material_id: null,
      since: iso(license.submitted_at) ?? nowIso, facts: [{ label: "版本", value: license.version }], usage: null, href: "/music" });
    return part;
  }

  // ---- videos, images ------------------------------------------------------------------------------------------------------------------
  private videoPart(nowMs: number, nowIso: string, projects: Set<string>): Part {
    const part = emptyPart(), mvProjects = new Set(this.mvProjectIds());
    // The MV pipeline owns these workspaces; skip their video details before reading them.
    for (const { project, view } of this.deps.videos.views(mvProjects)) {
      projects.add(project.project_id);
      const href = `/videos?video_project=${enc(project.project_id)}`;
      const usage: WorkBoardUsage | null = view.usage ? { used: view.usage.samples + view.usage.finals, cap: null, coins_total: view.usage.coins_total, estimate_coins: null } : null;
      const cover = view.candidates.find(candidate => candidate.source)?.source?.material_id ?? null;
      // Shots with a sample the user has not approved yet (and no final made some other way).
      const waiting = view.shots.filter(shot => shot.sample_count > 0 && shot.approved_sample === null && shot.final_count === 0 && !shot.final_in_flight);
      const active = view.jobs.filter(job => ACTIVE_JOB.has(job.status)), lastJob = [...view.jobs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      const updated = newest(project.updated_at, ...view.candidates.map(candidate => candidate.created_at), ...view.jobs.map(job => job.updated_at)) ?? nowIso;
      const awaitingFinal = view.shots.filter(shot => shot.approved_sample !== null && shot.final_count === 0 && !shot.final_in_flight);
      if (waiting.length) {
        const since = oldest(...waiting.map(shot => newest(...view.candidates.filter(candidate => candidate.shot_id === shot.shot_id && candidate.stage === "sample").map(candidate => candidate.created_at)))) ?? updated;
        const estimates = waiting.map(shot => shot.final_estimate?.expected_coins ?? null);
        const total = estimates.every(value => value !== null) ? Math.round(estimates.reduce((sum: number, value) => sum + (value ?? 0), 0) * 100) / 100 : null;
        part.decisions.push({ key: `approve_video_sample:${project.project_id}:${digest(...waiting.map(shot => shot.shot_id), since)}`, kind: "approve_video_sample", title: project.name,
          ask: `${waiting.length} 个镜头的样片等你批准，批准后样片直接定为成片（不再重新生成）`, project_id: project.project_id, subject: { type: "video", id: project.project_id }, cover_material_id: cover, since,
          facts: [{ label: "待批准镜头", value: clip(waiting.map(shot => shot.shot_title).join("、"), 160) }, { label: "成片估算", value: `${coins(total)}（样片即成片，不额外付费）` }],
          usage: usage ? { ...usage, estimate_coins: total } : null, href });
      }
      let running: WorkBoardRunning | null = null;
      if (active.length || awaitingFinal.length || lastJob?.status === 'failed' || view.pipeline?.some(stage => stage.state === 'blocked')) {
        const handoff = active.length === 0 && awaitingFinal.length > 0;
        const last = handoff ? newest(...(view.sample_approvals ?? []).filter(approval => awaitingFinal.some(shot => shot.approved_sample?.approval_id === approval.approval_id)).map(approval => approval.created_at), lastJob?.updated_at) ?? updated
          : newest(...active.map(job => job.updated_at), lastJob?.updated_at);
        const final = handoff || view.shots.some(shot => shot.final_in_flight), minutes = stalledMinutes(last, nowMs), stalled = minutes !== null;
        running = { key: `video:${project.project_id}`, kind: "video", title: project.name, cover_material_id: cover,
          stage: { id: final ? "final" : "sample", label: handoff ? '登记成片' : final ? "旧成片任务" : "生成样片", state: handoff ? "pending" : "running" },
          strip: view.pipeline?.map(stage => ({ ...stage, stalled })) ?? [boardStage('execution', '视频执行记录', graphBoardJobs(view.jobs), stalled)],
          owner: handoff ? "agent" : "system", last_progress_at: last, stalled, stalled_minutes: minutes, handoff,
          continue_line: handoff ? `继续视频成片：${project.name}（项目 ${project.project_id}），样片已批准` : null, usage, href };
        const current = running.strip.find(stage => stage.state === 'blocked') ?? running.strip.find(stage => stage.state === 'running') ?? running.strip.find(stage => stage.state === 'waiting_user') ?? running.strip.find(stage => stage.state === 'pending');
        if (current) running.stage = { id: current.id, label: current.label, state: current.state };
        running.handoff = awaitingFinal.length > 0 && active.length === 0;
        part.running.push(running);
      }
      const finals = view.candidates.filter(candidate => candidate.stage === "final").length;
      const [state, status]: [WorkBoardWork["state"], string] = waiting.length ? ["decide", "样片等你批准"] : running ? [running.stage.state === 'blocked' ? 'fail' : running.stalled ? "stall" : "run", running.stage.state === 'blocked' ? `受阻：${running.stage.label}` : running.stalled ? `可能停滞：${running.stage.label}` : running.handoff ? "等 Agent 接手：登记成片" : "生成中"] : lastJob?.status === "failed" ? ["fail", "最近一次生成失败"]
        : finals > 0 ? ["done", `已有 ${finals} 个成片`] : view.candidates.length ? ["idle", `${view.candidates.length} 个样片`] : ["idle", "还没有样片"];
      part.works.push({ key: `video:${project.project_id}`, type: "video", title: project.name, cover_material_id: cover, state, status, updated_at: updated, usage, href });
    }
    return part;
  }

  private imagePart(nowMs: number, nowIso: string, projects: Set<string>): Part {
    const part = emptyPart();
    for (const view of this.deps.images.views()) {
      projects.add(view.project_id);
      const href = `/images?image_project=${enc(view.project_id)}`;
      const usage: WorkBoardUsage = { used: view.generation.used, cap: view.generation.cap, coins_total: view.generation.coins_total, estimate_coins: view.generation.estimate?.per_image_coins ?? null };
      const cover = view.selected_material_id ?? view.candidates[0]?.material_id ?? null;
      const active = view.jobs.filter(job => ACTIVE_JOB.has(job.status)), lastJob = [...view.jobs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      const updated = newest(...view.candidates.map(candidate => candidate.created_at), ...view.jobs.map(job => job.updated_at)) ?? iso(this.deps.runtime.getProject(view.project_id).updated_at) ?? nowIso;
      const last = newest(...active.map(job => job.updated_at)), minutes = stalledMinutes(last, nowMs), stalled = minutes !== null;
      if (active.length || lastJob?.status === 'failed') {
        const strip = [boardStage('generate', '生成候选', graphBoardJobs(view.jobs), stalled),
          boardStage('select', '选定', [boardJob('selection', '本人选定候选图', view.selected_material_id ? 'passed' : view.candidates.length ? 'waiting_user' : 'queued', view.selected_material_id ? `已选定 ${view.selected_material_id}` : '等待候选就绪后本人选定', { owner: 'user', action: view.candidates.length && !view.selected_material_id ? { kind: 'open', label: '查看候选', where: href } : null })])];
        part.running.push({ key: `image:${view.project_id}`, kind: 'image', title: view.name, cover_material_id: cover, stage: { id: strip[0]!.id, label: strip[0]!.label, state: strip[0]!.state }, strip,
          owner: 'system', last_progress_at: last ?? lastJob?.updated_at ?? null, stalled, stalled_minutes: minutes, handoff: false, continue_line: null, usage, href });
      }
      const [state, status]: [WorkBoardWork["state"], string] = active.length ? [stalled ? "stall" : "run", stalled ? "可能停滞：生成候选图" : "生成中"] : lastJob?.status === "failed" ? ["fail", "最近一次生成失败"]
        : view.selected_material_id ? ["done", `已选定 · 共 ${view.candidates.length} 张候选`] : view.candidates.length ? ["idle", `${view.candidates.length} 张候选，还没选定`] : ["idle", "还没有候选"];
      part.works.push({ key: `image:${view.project_id}`, type: "image", title: view.name, cover_material_id: cover, state, status, updated_at: updated, usage, href });
    }
    return part;
  }

  // ---- production plans ----------------------------------------------------------------------------------------------------------------
  private planPart(nowIso: string): Part {
    const part = emptyPart();
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='production_plan_stages'").get()) return part;
    const rows = this.db.prepare(`SELECT p.plan_id,p.project_id,p.recipe_id,s.stage_id,s.definition_json,s.updated_at AS stage_at,pr.name AS project_name FROM production_plans p
      JOIN production_plan_stages s ON s.plan_id=p.plan_id JOIN projects pr ON pr.project_id=p.project_id
      WHERE p.status='waiting_review' AND s.status='waiting_review' AND pr.status='active' ORDER BY s.updated_at`).all() as
      Array<{ plan_id: string; project_id: string; recipe_id: string; stage_id: string; definition_json: string; stage_at: string; project_name: string }>;
    for (const row of rows) {
      let definition: { kind?: string; scope?: string } = {};
      try { definition = JSON.parse(row.definition_json); } catch { continue; }
      if (definition.kind !== "review") continue;
      // A plan that came in with an imported history package can be read but never reviewed (the review route refuses it).
      if (importedHistory(this.deps.runtime, "production_plans", row.plan_id)) continue;
      const since = iso(row.stage_at) ?? nowIso, scope = PLAN_SCOPE_LABEL[definition.scope ?? ""] ?? definition.scope ?? "审核";
      part.decisions.push({ key: `review_plan:${row.plan_id}.${row.stage_id}:${digest(since)}`, kind: "review_plan", title: row.project_name, ask: `审核制作计划的「${scope}」，通过或退回`,
        project_id: row.project_id, subject: { type: "plan", id: row.plan_id }, cover_material_id: null, since,
        facts: [{ label: "配方", value: row.recipe_id }, { label: "阶段", value: scope }], usage: null, href: `/planning?project_id=${enc(row.project_id)}` });
    }
    return part;
  }

  // ---- tasks ---------------------------------------------------------------------------------------------------------------------------
  private async taskPart(nowMs: number, nowIso: string, owned: Set<string>): Promise<Part> {
    const part = emptyPart();
    const first = await this.deps.tasks.list(WorkbenchTaskListQuery.parse({ limit: 200 }));
    let tasks: WorkbenchTaskSummary[] = first.tasks;
    const paused = (first.counts.by_observation.paused_for_human ?? 0);
    // The newest 200 may not hold every paused task: ask for those on their own.
    if (paused > tasks.filter(task => task.observation === "paused_for_human").length) {
      const only = await this.deps.tasks.list(WorkbenchTaskListQuery.parse({ limit: 200, observation: "paused_for_human" }));
      tasks = [...tasks.filter(task => task.observation !== "paused_for_human"), ...only.tasks];
    }
    for (const task of tasks) {
      const href = task.project_id ? `/tasks?project_id=${enc(task.project_id)}` : "/tasks";
      if (task.observation === "paused_for_human") {
        part.decisions.push({ key: `task_paused:${task.task_id}:${digest(task.updated_at)}`, kind: "task_paused", title: task.title || task.task_id,
          ask: clip(task.pause_reason ? `任务已暂停，等你处理：${task.pause_reason}` : "任务已暂停，等你处理", 300), project_id: task.project_id, subject: { type: "task", id: task.task_id }, cover_material_id: null,
          since: iso(task.updated_at) ?? nowIso, facts: [{ label: "状态", value: task.status_text }], usage: null, href });
        continue;
      }
      // A task that belongs to a song, an MV, an image or a video is shown with that work; a stalled live task must remain visible.
      if (!ACTIVE_TASK.has(task.observation) || task.related.song_versions.length > 0 || (task.project_id && owned.has(task.project_id))) continue;
      const updated = iso(task.updated_at);
      const minutes = stalledMinutes(updated, nowMs), stalled = minutes !== null;
      const detail = this.deps.tasks.detail ? await this.deps.tasks.detail(task.source_kind, task.source_id, task.project_id ?? undefined) : undefined;
      const stage = { ...taskBoardStage(task, detail), stalled };
      part.running.push({ key: `task:${task.task_id}`, kind: "task", title: task.title || task.task_id, cover_material_id: null,
        stage: { id: stage.id, label: stage.label, state: stage.state },
        strip: [stage],
        owner: "system", last_progress_at: updated, stalled, stalled_minutes: minutes, handoff: false, continue_line: null, usage: null, href });
    }
    return part;
  }
}

function songUsage(song: MusicBoardSong): WorkBoardUsage | null {
  const production = song.production;
  if (!production?.freeze) return null;
  return { used: production.renders_in_round, cap: production.render_cap, coins_total: production.coins_total, estimate_coins: production.estimate?.per_render_coins ?? null };
}
function mvUsage(usage: MvAspectUsage | null): WorkBoardUsage | null {
  return usage ? { used: usage.used, cap: usage.cap > 0 ? usage.cap : null, coins_total: usage.coins_total, estimate_coins: usage.estimate?.expected_coins ?? null } : null;
}
