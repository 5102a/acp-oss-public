import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { job, withJobs } from './music-pipeline-jobs.ts';
import {
  LYRICS_PRONUNCIATION_MIN_MATCH, MUSIC_PIPELINE_STALL_MINUTES, MUSIC_PLATFORM_STATE_LABELS, MusicReleaseCard, pipelineStageAwaitsUser, pipelineStageUserSteps,
  type MusicPipelineNextStep, type MusicPipelineOwner, type MusicPipelinePlatformStatus, type MusicPipelineStage, type MusicPipelineStageId, type MusicPlatformState,
} from "@acp/contract";

/**
 * The release side of the song detail (docs/product-spec.md sections 2.2, 2.5, 6, 7.2), derived from the release records the publisher writes
 * (metadata/platform-receipts, metadata/distribution-events) and from the release manifest whose sha256 the 「授权发行」 binds to.
 * Read only: nothing here writes a record or decides anything.
 */
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const strings = (value: unknown, max = 64): string[] => (Array.isArray(value) ? value : []).filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, max).map(item => item.trim().slice(0, 80));
const clip = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + "…" : value;
const stamp = (ms: number) => new Date(ms).toISOString();
const SHA = /^[a-f0-9]{64}$/;

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Owners and the stall mark
// ---------------------------------------------------------------------------------------------------------------------------------------------------
/** Who has to act for the stage to move: a decision waiting on the user is the user's; running cloud/automatic work is the system's; everything else is the agent's. */
export function stageOwner(id: MusicPipelineStageId, state: MusicPipelineStage["state"]): MusicPipelineOwner {
  if (state === "waiting_user") return "user";
  switch (id) {
    case "user_final": return state === "done" ? "user" : "agent";
    case "release_authorized": return state === "done" ? "user" : "agent";
    case "mv_confirm": return state === "done" ? "user" : "agent";
    case "creative_preflight": return "agent";
    case "generation": return state === "running" || state === "done" ? "system" : "agent";
    case "mastering": case "model_listening": return state === "blocked" ? "agent" : "system";
    case "release_package": return state === "running" ? "system" : "agent";
    case "music_distribution": return state === "running" || state === "done" ? "system" : "agent";
  }
}
const newest = (...values: Array<string | null | undefined>): string | null => {
  const times = values.filter((value): value is string => !!value).map(value => Date.parse(value)).filter(Number.isFinite);
  return times.length ? stamp(Math.max(...times)) : null;
};
const settled = (state: MusicPipelineStage["state"]) => state === "done" || state === "skipped";
/**
 * The music release runs only because the platforms are reviewing it: every platform not yet live is submitted, under review or approved (running jobs).
 * Nobody here has a step due (the readback runs when the user asks, product spec 2.5), so the platform's review time is never 「可能停滞」.
 */
export const platformsReviewing = (item: MusicPipelineStage) => item.id === "music_distribution" && item.state === "running"
  && (item.jobs ?? []).every(job => job.state === "passed" || job.state === "running");

/**
 * Owner, last progress and the 「可能停滞」 mark on every stage. A stage owned by the agent or the system that is running, blocked or ready to start
 * (every earlier stage settled) with no progress for MUSIC_PIPELINE_STALL_MINUTES is stalled, except a release that only waits for the platforms' review.
 * MV propagates its own flow's stall mark.
 * `runTimes`: the newest push of the CLI run that works on a stage, so a running stage whose run keeps reporting is not stalled.
 */
export function annotateStages(stages: MusicPipelineStage[], nowMs: number, runTimes: Partial<Record<MusicPipelineStageId, string | null>> = {}): MusicPipelineStage[] {
  return stages.map((item, index) => {
    let owner = stageOwner(item.id, item.state);
    if (item.id === 'mv_confirm' && ['pending', 'running', 'blocked'].includes(item.state)) {
      const active = item.jobs?.find(job => item.state === 'pending' ? job.state === 'queued'
        : item.state === 'running' ? job.state === 'running' : ['blocked', 'failed'].includes(job.state));
      if (active) owner = active.owner;
    }
    const earlier = stages.slice(0, index);
    const frontier = earlier.every(other => settled(other.state)) && item.id !== "mv_confirm";
    const ready = item.state === "pending" && frontier;
    const last_progress_at = item.state === "pending" ? (ready ? newest(...earlier.map(other => other.updated_at)) : null)
      : item.state === "running" ? newest(item.updated_at, runTimes[item.id]) : item.updated_at;
    const watched = (owner === "agent" || owner === "system") && item.id !== "mv_confirm" && (item.state === "running" || item.state === "blocked" || ready) && !platformsReviewing(item);
    const stalled = item.id === 'mv_confirm' ? item.stalled : watched && last_progress_at !== null && nowMs - Date.parse(last_progress_at) > MUSIC_PIPELINE_STALL_MINUTES * 60_000;
    return { ...item, owner, last_progress_at, stalled };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Per-platform release status
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export const RELEASE_PLATFORM_CODES = ["netease", "douyin", "tencent", "bilibili"] as const;
export const RELEASE_PLATFORM_NAMES: Readonly<Record<string, string>> = { douyin: "汽水", netease: "网易云", tencent: "腾讯音乐人", bilibili: "B站" };
/** Platform ids the ledger groups under one submission platform (distribution_ledger.PLATFORM_GROUPS). */
const GROUPS: Readonly<Record<string, readonly string[]>> = { tencent: ["tencent", "qq_music", "kugou", "kuwo"], douyin: ["douyin", "qishui", "bytedance_family"] };
export const platformCodeOf = (platform: string): string => Object.entries(GROUPS).find(([, members]) => members.includes(platform))?.[0] ?? platform;
const platformName = (code: string) => RELEASE_PLATFORM_NAMES[code] ?? code;
export function musicDistributionStage(platforms: readonly MusicPipelinePlatformStatus[], authorized: boolean, authorizedAt: string | null): MusicPipelineStage {
  const jobs = (platforms.length ? platforms : RELEASE_PLATFORM_CODES.map(platform => ({ platform, name: platformName(platform), state: 'not_started', label: '尚未核实', updated_at: null, note: null, user_action: null }))).map(platform => {
    const state = platform.state === 'published' ? 'passed' : platform.state === 'ready_for_user' ? 'waiting_user'
      : ['submitted', 'under_review', 'approved'].includes(platform.state) ? 'running'
      : ['rejected', 'withdrawn', 'readback_blocked', 'submission_unknown'].includes(platform.state) ? 'blocked' : 'queued';
    return job(`platform.${platform.platform}`, platform.name, state, `${platform.name}：${platform.label}${platform.note ? `；${platform.note}` : ''}`,
      platform.state === 'ready_for_user' ? 'user' : state === 'running' || state === 'passed' ? 'system' : 'agent', { at: platform.updated_at });
  });
  const published = jobs.filter(item => item.state === 'passed').length;
  return withJobs({ id: 'music_distribution', label: '音乐发行', state: 'pending', detail: authorized ? `已上线 ${published}/${jobs.length} 个平台，按平台回执核对进展` : '授权发行后，逐平台提交并核对上线结果',
    updated_at: newest(authorizedAt, ...platforms.map(platform => platform.updated_at)), owner: 'agent', last_progress_at: null, stalled: false }, jobs);
}
/** Outcomes that resolve an open handoff (distribution_ledger.HANDOFF_OUTCOMES). */
const HANDOFF_OUTCOMES = new Set(["submission_unknown", "submitted", "under_review", "approved", "rejected", "published", "withdrawn"]);
const REAL_STATES = new Set(["submission_unknown", "submitted", "under_review", "approved", "rejected", "published", "withdrawn"]);
const PROCESS_STATES = new Set(["prepared", "not_listed", "readback_blocked"]);
const TENCENT_ACTION = { button: "「提交审核」", where: "腾讯音乐人发布页填好的表单下方的「提交审核」按钮；提交由你本人点" };
const GENERIC_ACTION = { button: "平台页面最后的确认按钮", where: "由你本人点" };

/** `reviewing`: a submission_unknown record whose submission is confirmed and whose platform page shows it under review (only the work id is missing). */
type Rec = { platform: string; status: string; at: number; recordedAt: number; id: string; workId: string | null; url: string | null; evidence: Json; group: Set<string>; reviewing: boolean; note: string | null };
function readRecords(dir: string, group: "platform-receipts" | "distribution-events"): Rec[] {
  const folder = join(dir, "metadata", group);
  if (!existsSync(folder)) return [];
  const out: Rec[] = [];
  for (const name of readdirSync(folder).filter(file => file.endsWith(".json")).sort()) {
    let value: unknown;
    try { value = JSON.parse(readFileSync(join(folder, name), "utf8").replace(/^﻿/, "")); } catch { continue; }
    if (!isObject(value)) continue;
    const platform = str(value.platform), status = str(value.status), observed = str(value.observed_at);
    if (!platform || !status || !observed || !Number.isFinite(Date.parse(observed))) continue;
    const evidence = isObject(value.evidence) ? value.evidence : {};
    out.push({ platform, status, at: Date.parse(observed), recordedAt: Date.parse(str(value.recorded_at) ?? observed) || Date.parse(observed),
      id: str(value.record_id) ?? str(value.id) ?? name, workId: str(value.platform_work_id) ?? str(evidence.work_id), url: str(value.source_url),
      evidence, group: new Set([platform, ...strings(value.delivery_platforms)].map(platformCodeOf)),
      reviewing: status === "submission_unknown" && value.submission_confirmed === true && value.platform_observed_status === "under_review",
      note: value.confirmation_kind === 'human' ? str(value.note) : null });
  }
  return out;
}
/** Headed handoffs with no later outcome and no explicit closure (distribution_ledger.open_handoffs). */
function openHandoffs(receipts: Rec[], events: Rec[]): Rec[] {
  return receipts.filter(handoff => handoff.status === "handoff_open").filter(handoff => {
    const code = platformCodeOf(handoff.platform);
    const closed = receipts.some(other => other.status === "handoff_closed" && other.evidence.resolves_handoff_id === handoff.id)
      || receipts.some(other => platformCodeOf(other.platform) === code && HANDOFF_OUTCOMES.has(other.status) && other.at > handoff.at)
      || events.some(event => HANDOFF_OUTCOMES.has(event.status) && event.recordedAt > handoff.at && event.group.has(code));
    return !closed;
  });
}

/**
 * One row per platform the package plans (plus any platform that has a record): the latest real state (submitted / under review / published / rejected ...)
 * wins over the process notes around it; an open headed handoff newer than that is 「等你点按钮」 with the button the runner stopped before. No records and a
 * plan = 尚未开始; no plan and no records = no row.
 */
export function platformStatuses(releaseDir: string | null, planned: readonly string[], nowMs = Date.now()): MusicPipelinePlatformStatus[] {
  const receipts = releaseDir ? readRecords(releaseDir, "platform-receipts") : [], events = releaseDir ? readRecords(releaseDir, "distribution-events") : [];
  const all = [...events, ...receipts];
  const codes = [...new Set([...planned, ...all.map(record => platformCodeOf(record.platform))])];
  const ordered = [...RELEASE_PLATFORM_CODES.filter(code => codes.includes(code)), ...codes.filter(code => !(RELEASE_PLATFORM_CODES as readonly string[]).includes(code))];
  const handoffs = openHandoffs(receipts, events);
  return ordered.map((code): MusicPipelinePlatformStatus => {
    const mine = all.filter(record => platformCodeOf(record.platform) === code);
    const byTime = (a: Rec, b: Rec) => a.at - b.at || a.recordedAt - b.recordedAt;
    const real = mine.filter(record => REAL_STATES.has(record.status)).sort(byTime).at(-1) ?? null;
    const process = mine.filter(record => PROCESS_STATES.has(record.status)).sort(byTime).at(-1) ?? null;
    const handoff = handoffs.filter(item => platformCodeOf(item.platform) === code).sort(byTime).at(-1) ?? null;
    const make = (state: MusicPlatformState, at: number | null, extra: { label?: string; user_action?: { button: string; where: string } | null; note?: string | null; record?: Rec | null } = {}): MusicPipelinePlatformStatus => ({
      platform: code, name: platformName(code), state, label: extra.label ?? MUSIC_PLATFORM_STATE_LABELS[state], updated_at: at === null ? null : stamp(at),
      needs_user: state === "ready_for_user", user_action: state === "ready_for_user" ? (extra.user_action ?? GENERIC_ACTION) : null, note: extra.note ?? null,
      platform_work_id: extra.record?.workId ?? null, source_url: extra.record?.url ? clip(extra.record.url, 2000) : null });
    if (handoff && (!real || handoff.at > real.at)) {
      // The runner stops before the final click. The tencent runner prints only to its console, so its handoff is that stop; the others record a runner_return receipt.
      const returned = receipts.find(record => record.status === "prepared" && record.evidence.handoff_id === handoff.id);
      const result = isObject(returned?.evidence.result) ? returned!.evidence.result as Json : null;
      // A saved stop point is not proof that its browser page is still open or its final click is still owed.
      if (nowMs - Math.max(handoff.at, returned?.at ?? 0) > MUSIC_PIPELINE_STALL_MINUTES * 60_000)
        return make("submission_unknown", handoff.at, { label: "发行结果待核对", note: "原页面交接后尚未同步结果；先核对原作品或草稿，已提交则同步状态，未提交则从原草稿继续，不重新上传" });
      const action = isObject(result?.user_action) && str((result!.user_action as Json).button)
        ? { button: str((result!.user_action as Json).button)!, where: str((result!.user_action as Json).where) ?? GENERIC_ACTION.where } : code === "tencent" ? TENCENT_ACTION : GENERIC_ACTION;
      if (returned || code === "tencent") return make("ready_for_user", handoff.at, { label: `等你点${action.button}`, user_action: action, note: action.where });
      return make("prepared", handoff.at, { note: "Agent 正在填表，填好后会停在最后一步等你点" });
    }
    if (real) {
      const later = process && process.at > real.at && (process.status === "readback_blocked" || process.status === "not_listed") ? process : null;
      const readback = later ? `最近一次读回：${MUSIC_PLATFORM_STATE_LABELS[later.status as MusicPlatformState]}` : null;
      // Shown the way the ledger shows it (distribution_ledger.publication_label): the platform is reviewing a confirmed submission. The ledger's strict
      // state and its duplicate guard stay as they are; this only reads the record.
      if (real.reviewing) return make("under_review", real.at, { record: real, label: "审核中（作品ID待核实）",
        note: [readback, "提交已确认、平台显示审核中；作品 ID 还没读回，核实前不重复投稿"].filter(Boolean).join("；") });
      return make(real.status as MusicPlatformState, real.at, { record: real, note: [real.note, readback].filter(Boolean).join('；') || null });
    }
    if (process) return make(process.status as MusicPlatformState, process.at, { record: process });
    return make("not_started", null);
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// The 「授权发行」 summary card
// ---------------------------------------------------------------------------------------------------------------------------------------------------
const MANIFEST_FILES = [["metadata", "release_manifest.json"], ["manifest.json"]] as const;
const MODE_LABELS: Readonly<Record<string, string>> = { non_exclusive: "非独家", exclusive: "独家" };
function termText(code: string, plan: Json): string | null {
  const years = plan.term_years;
  if (typeof years === "number" && Number.isFinite(years)) return `${years} 年`;
  if (years === "perpetual") return "永久";
  if (code === "tencent") return "无固定期限";
  return str(plan.term) ?? null;
}
export type ReleaseCardInput = {
  releasesDir: string; slug: string; manifestSha256: string; platformCodes: readonly string[];
  /** The release_preflight run summary the page shows (checked values come from here, never from the manifest). */
  preflight: { release_ready: boolean | null; checked_at: string | null; findings: unknown[]; platforms: unknown; updated_at: string };
  pronunciation: { match_rate: number | null; source: "local_check" | "lyrics_report" | null };
  /** Looks up the image material of the song's project with this sha256 (the cover thumbnail). */
  coverMaterial(sha256: string): string | null;
};
/** The card of the package the authorization binds to. The manifest is re-read and must still be the bound bytes; otherwise the card carries no manifest values. */
export function buildReleaseCard(input: ReleaseCardInput): MusicReleaseCard {
  const empty = (blocker: string): MusicReleaseCard => MusicReleaseCard.parse({ release_slug: input.slug, manifest_sha256: input.manifestSha256, manifest_matches: false, blocker,
    title: null, artist: null, cover: { sha256: null, material_id: null, image_url: null }, platforms_to_submit: [], terms: [],
    pronunciation: { match_rate: input.pronunciation.match_rate, min: LYRICS_PRONUNCIATION_MIN_MATCH, source: input.pronunciation.source },
    preflight: { release_ready: input.preflight.release_ready, checked_at: input.preflight.checked_at, finding_count: input.preflight.findings.length, platforms: [] },
    profile: { artist_name: null, lyricist_real_name: null, composer_real_name: null, territories: [], rights: [] } });
  const dir = join(input.releasesDir, input.slug);
  const path = MANIFEST_FILES.map(parts => join(dir, ...parts)).find(candidate => existsSync(candidate));
  if (!path) return empty("找不到发行包清单：重新打包发行素材并运行发行预检");
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== input.manifestSha256) return empty("发行包清单已不是预检时检查的那份：对当前发行包重新运行发行预检");
  let manifest: Json;
  try { const parsed = JSON.parse(bytes.toString("utf8").replace(/^﻿/, "")); if (!isObject(parsed)) throw new Error("not an object"); manifest = parsed; } catch { return empty("发行包清单不是有效 JSON"); }
  const info = isObject(manifest.release_info) ? manifest.release_info : {}, rights = isObject(manifest.copyright_and_rights) ? manifest.copyright_and_rights : {};
  const plans = isObject(manifest.distribution_plan) ? manifest.distribution_plan : {};
  const planCodes = Object.keys(plans).filter(code => isObject(plans[code]));
  const toSubmit = input.platformCodes.length ? [...input.platformCodes] : planCodes;
  const terms = toSubmit.map(code => {
    const plan = isObject(plans[code]) ? plans[code] as Json : {}, mode = str(plan.mode);
    return { platform: code, name: platformName(code), mode, mode_label: mode ? MODE_LABELS[mode] ?? mode : null, term: isObject(plans[code]) ? termText(code, plan) : null,
      territories: strings(plan.territories), rights: strings(plan.rights), delivery_platforms: strings(plan.delivery_platforms) };
  });
  const cover = isObject(manifest.release_assets) && isObject(manifest.release_assets.cover_artwork) ? manifest.release_assets.cover_artwork.platform_master_3000 : null;
  const coverSha = isObject(cover) && typeof cover.sha256 === "string" && SHA.test(cover.sha256) ? cover.sha256 : null;
  const coverMaterial = coverSha ? input.coverMaterial(coverSha) : null;
  // Per-platform preflight: the publisher's `platforms` block when the CLI pushed it, else derived from the findings that name a platform.
  const pushed = isObject(input.preflight.platforms) ? input.preflight.platforms : null;
  const findings = input.preflight.findings.filter(isObject);
  const platforms = toSubmit.map(code => {
    const entry = pushed && isObject(pushed[code]) ? pushed[code] as Json : null;
    if (entry) {
      const messages = (value: unknown) => (Array.isArray(value) ? value : []).map(item => isObject(item) ? str(item.message) : str(item)).filter((item): item is string => !!item).map(item => clip(item, 1000)).slice(0, 50);
      const state = entry.state === "missing" || entry.state === "in_progress" || entry.state === "ready" ? entry.state : "unknown";
      return { platform: code, name: platformName(code), state, missing: messages(entry.missing), in_progress: messages(entry.in_progress) } as const;
    }
    if (input.preflight.release_ready === null) return { platform: code, name: platformName(code), state: "unknown", missing: [], in_progress: [] } as const;
    const missing = findings.filter(item => item.platform === code).map(item => str(item.message)).filter((item): item is string => !!item).map(item => clip(item, 1000)).slice(0, 50);
    return { platform: code, name: platformName(code), state: missing.length ? "missing" : "ready", missing, in_progress: [] } as const;
  });
  const flat = (key: "territories" | "rights") => [...new Set(terms.flatMap(term => term[key]))];
  return MusicReleaseCard.parse({ release_slug: input.slug, manifest_sha256: input.manifestSha256, manifest_matches: true, blocker: null,
    title: str(info.title), artist: str(info.artist),
    cover: { sha256: coverSha, material_id: coverMaterial, image_url: coverMaterial ? `/materials/${encodeURIComponent(coverMaterial)}/download` : null },
    platforms_to_submit: toSubmit, terms,
    pronunciation: { match_rate: input.pronunciation.match_rate, min: LYRICS_PRONUNCIATION_MIN_MATCH, source: input.pronunciation.source },
    preflight: { release_ready: input.preflight.release_ready, checked_at: input.preflight.checked_at, finding_count: input.preflight.findings.length, platforms },
    profile: { artist_name: str(info.artist), lyricist_real_name: str(rights.lyricist_real_name), composer_real_name: str(rights.composer_real_name),
      territories: flat("territories"), rights: flat("rights") } });
}
/** The platforms the package plans: the manifest's distribution plan plus the publisher preflight's expected platforms (the latter when the CLI pushed them). */
export function plannedPlatforms(manifest: Json | null, pushedPlatforms: unknown): string[] {
  const fromPlan = manifest && isObject(manifest.distribution_plan) ? Object.keys(manifest.distribution_plan).filter(code => isObject((manifest.distribution_plan as Json)[code])) : [];
  const fromPreflight = isObject(pushedPlatforms) ? Object.entries(pushedPlatforms).filter(([, entry]) => isObject(entry) && entry.expected === true).map(([code]) => code) : [];
  return [...new Set([...fromPreflight, ...fromPlan])];
}
/** The release manifest of a slug (the same file the authorization checks), or null. */
export function readReleaseManifest(releasesDir: string, slug: string): Json | null {
  const path = MANIFEST_FILES.map(parts => join(releasesDir, slug, ...parts)).find(candidate => existsSync(candidate));
  if (!path) return null;
  try { const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")); return isObject(parsed) ? parsed : null; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// The next step: who acts, and the line to paste to the agent after the user's decision
// ---------------------------------------------------------------------------------------------------------------------------------------------------
export type NextStepInput = {
  title: string; nowMs: number; stages: MusicPipelineStage[]; platforms: MusicPipelinePlatformStatus[];
  /** The production view's next step while the song is not finalized yet (rounds, renders, checks). */
  production: { owner: MusicPipelineOwner; action: string; command: string | null } | null;
  yue2Pending: boolean;
  authorization: { current_at: string | null; waiting: boolean; blocker: string | null };
};
const USER_ACTIONS: Partial<Record<MusicPipelineStageId, string>> = {
  model_listening: "试听后判断歌词（点「确认定稿」认可，或「不认可」）", user_final: "试听后点「确认定稿」或「不认可」",
  release_authorized: "核对发行摘要后点「授权发行」", mv_confirm: "观看后点「确认 MV」或「不认可」", generation: "处理生成阶段需要你决定的事项",
};
const SETTLED_PLATFORM = new Set<MusicPlatformState>(["submitted", "under_review", "approved", "published", "rejected", "withdrawn", "submission_unknown"]);
export function buildNextStep(input: NextStepInput): MusicPipelineNextStep | null {
  const { title, nowMs, stages, platforms } = input;
  const line = `继续发行：${title}`;
  const stalledAfter = (owner: MusicPipelineOwner, since: string | null) => (owner === "agent" || owner === "system") && since !== null && nowMs - Date.parse(since) > MUSIC_PIPELINE_STALL_MINUTES * 60_000;
  const step = (owner: MusicPipelineOwner, action: string, command: string | null, continue_line: string | null, since: string | null, stalled?: boolean): MusicPipelineNextStep =>
    ({ owner, action: clip(action, 600), command: command ? clip(command, 600) : null, continue_line: owner === "user" ? null : continue_line, stalled: stalled ?? stalledAfter(owner, since), since });
  const byId = (id: MusicPipelineStageId) => stages.find(item => item.id === id)!;
  // 1. A platform form is filled and stopped before its final button: that click is the user's.
  const waiting = platforms.find(item => item.needs_user);
  if (waiting) return step("user", `在${waiting.name}页面点${waiting.user_action!.button}（${waiting.user_action!.where}）`, null, null, waiting.updated_at);
  // 2. A decision waiting on the user (试听定稿 / 授权发行 / 确认 MV ...). The MV is optional: it never hides an agent step of the release.
  const userStage = stages.find(item => item.state === "waiting_user" && item.id !== "mv_confirm");
  if (userStage) return step("user", USER_ACTIONS[userStage.id] ?? `${userStage.label}：${clip(userStage.detail, 200)}`, null, null, userStage.last_progress_at);
  const final = byId("user_final"), release = byId("release_package"), authorized = byId("release_authorized");
  if (input.yue2Pending && final.state === "done") return step("user", "在页面确认 YuE2 官方许可条款（只需确认一次）", null, null, final.last_progress_at);
  // Like the license: a page step the precheck left to the user (the whole-song listening) comes first, although the agent's part blocks the package.
  if (final.state === "done" && release.state === "blocked" && pipelineStageAwaitsUser(release)) return step("user", pipelineStageUserSteps(release), null, null, release.last_progress_at);
  // 3. Not finalized: the production step (rounds, renders, checks), else the first stage that is not done.
  if (final.state !== "done") {
    if (input.production) return step(input.production.owner, input.production.action, input.production.command, input.production.owner === "agent" ? `继续做歌：${title}` : null, final.last_progress_at);
    const open = stages.find(item => !settled(item.state) && item.id !== "mv_confirm" && item.id !== "user_final");
    return open ? step(open.owner, open.detail ? `${open.label}：${clip(open.detail, 240)}` : open.label, null, open.owner === "agent" ? `继续做歌：${title}` : null, open.last_progress_at, open.stalled) : null;
  }
  // 4. Finalized by the user: the agent carries the release on.
  if (release.state !== "done") {
    if (release.state === 'running') return step('system', '正在自动整理发行资料并检查是否齐全', null, null, release.last_progress_at, release.stalled);
    const action = release.state === "blocked" ? `发行预检未通过：${clip(release.detail, 300)}` : "打包发行素材并运行发行预检（music-eval release-prepare，再 release-preflight）";
    return step(release.owner, action, "acp music-eval release-prepare --song <song_id>", line, release.last_progress_at ?? final.last_progress_at, release.stalled || stalledAfter(release.owner, release.last_progress_at ?? final.last_progress_at));
  }
  if (authorized.state !== "done") {
    return step("agent", input.authorization.blocker ? `暂不能授权发行：${clip(input.authorization.blocker, 300)}` : "等待发行预检结果", null, line, release.last_progress_at);
  }
  // 5. Authorized: the agent submits each platform up to its final button; then the platforms review.
  const needsRun = platforms.filter(item => item.state === "not_started" || item.state === "prepared");
  const authorizedAt = input.authorization.current_at ?? authorized.last_progress_at;
  if (!platforms.length || needsRun.length)
    return step("agent", `你已授权发行：运行 release-run，逐个平台提交到最后一步（${needsRun.length ? needsRun.map(item => item.name).join("、") : "各平台"}）`, "acp music-eval release-run --song <song_id>", line, authorizedAt);
  if (platforms.every(item => item.state === "published")) return step("system", "各平台都已上线", null, null, authorizedAt, false);
  const unresolved = platforms.filter(item => ["submission_unknown", "not_listed", "readback_blocked", "rejected", "withdrawn"].includes(item.state));
  if (unresolved.length) return step("agent", `待核对音乐发行：${unresolved.map(item => `${item.name}${item.label}`).join("、")}；按平台记录处理后继续，勿重复提交`, null, line, newest(...unresolved.map(item => item.updated_at)), false);
  const reading = platforms.filter(item => SETTLED_PLATFORM.has(item.state) && item.state !== "published");
  return step("system", `平台审核中：${reading.map(item => `${item.name}${item.label}`).join("、") || "等待平台结果"}；Agent 可用读回命令更新状态`, "publish_cli readback --song <slug> --record", null, authorizedAt, false);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// Every release record of the release folder (the recycle bin's released-work protection, docs/product-spec.md 7.5)
// ---------------------------------------------------------------------------------------------------------------------------------------------------
/** The distribution ledger the publisher writes at the root of the release folder (distribution_ledger.build_ledger). */
export const DISTRIBUTION_LEDGER_FILE = "distribution-ledger.json";
/** One release work: a package folder (its manifest binds the song) or a ledger row; `states` are the platform states that are not 「尚未开始」. */
export type ReleaseRecordWork = { slug: string; song_id: string | null; title: string | null; source: "ledger" | "package" | "records"; states: string[] };
export type ReleaseRecords =
  | { state: "unconfigured" }
  | { state: "unreadable"; reason: string }
  | { state: "ok"; works: ReleaseRecordWork[]; /** Ledger rows of songs without a package whose publication state is not 「未观察到」. */ observed_songs: Array<{ song_id: string; state: string }> };

/**
 * Reads every release record of the release folder with the readers above: the ledger, every package folder's manifest (`acp_binding.song_id`) and its
 * platform records (platformStatuses). Read only. A folder that is configured but missing, a ledger or a manifest that exists but does not parse, or a folder
 * that cannot be listed is `unreadable` (the caller decides what that means; the recycle bin then protects everything). A missing ledger file alone is not.
 */
export function readReleaseRecords(releasesDir: string | null | undefined): ReleaseRecords {
  if (!releasesDir) return { state: "unconfigured" };
  const works: ReleaseRecordWork[] = [], observed: Array<{ song_id: string; state: string }> = [];
  let entries: string[];
  try {
    if (!statSync(releasesDir).isDirectory()) return { state: "unreadable", reason: `发行记录目录不是文件夹：${releasesDir}` };
    entries = readdirSync(releasesDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch (error) { return { state: "unreadable", reason: `发行记录目录无法读取：${error instanceof Error ? clip(error.message, 300) : String(error)}` }; }
  const ledgerPath = join(releasesDir, DISTRIBUTION_LEDGER_FILE);
  if (existsSync(ledgerPath)) {
    let ledger: unknown;
    try { ledger = JSON.parse(readFileSync(ledgerPath, "utf8").replace(/^﻿/, "")); } catch (error) { return { state: "unreadable", reason: `发行台账不是有效 JSON：${error instanceof Error ? clip(error.message, 300) : String(error)}` }; }
    if (!isObject(ledger) || ledger.schema !== "music-distribution-ledger-v1" || !Array.isArray(ledger.works)) return { state: "unreadable", reason: "发行台账格式不是 music-distribution-ledger-v1" };
    for (const work of ledger.works.filter(isObject)) {
      const platforms = isObject(work.platforms) ? work.platforms : {};
      works.push({ slug: str(work.slug) ?? "", song_id: str(work.song_id), title: str(work.title), source: "ledger",
        states: Object.values(platforms).map(entry => isObject(entry) ? str(entry.status) : null).filter((state): state is string => !!state && state !== "not_observed") });
    }
    for (const song of (Array.isArray(ledger.other_acp_songs) ? ledger.other_acp_songs : []).filter(isObject)) {
      const songId = str(song.song_id), state = str(song.publication_state);
      if (songId && state && state !== "not_observed" && state !== "unknown") observed.push({ song_id: songId, state });
    }
  }
  for (const slug of entries) {
    const manifestPath = MANIFEST_FILES.map(parts => join(releasesDir, slug, ...parts)).find(candidate => existsSync(candidate));
    const manifest = manifestPath ? readReleaseManifest(releasesDir, slug) : null;
    if (manifestPath && !manifest) return { state: "unreadable", reason: `发行包 ${slug} 的清单无法解析` };
    const binding = manifest && isObject(manifest.acp_binding) ? manifest.acp_binding : {}, info = manifest && isObject(manifest.release_info) ? manifest.release_info : {};
    const states = platformStatuses(join(releasesDir, slug), []).map(item => item.state).filter(state => state !== "not_started");
    if (manifest || states.length) works.push({ slug, song_id: str(binding.song_id), title: str(info.title), source: manifest ? "package" : "records", states });
  }
  return { state: "ok", works, observed_songs: observed };
}
