/**
 * Fixture data of the MV wizard harness (dev-only; see harness.tsx): a synthetic 《示例歌曲》 demo MV built from the contract types so every screen of the
 * MV steps can be drawn without a Runtime. Frames are song frames at 24 fps; the window is 1:02-1:34, the vocal segments leave 1:18-1:22 as the interlude.
 */
import { MV_STAGE_KEYS, type MvAspectView, type MvSampleView, type MvStageView, type MvStoryboardEdits, type MvStoryboardShot, type MvStoryboardView } from "@acp/contract/video";

export const SONG_ID = "song_demo", SB_ID = "sb_demo";
const sha = (char: string): string => char.repeat(64);
const f = (minutes: number, seconds: number): number => Math.round((minutes * 60 + seconds) * 24);
const OWNERS: Record<MvStageView["key"], MvStageView["owner"]> = { storyboard_confirm: "user", sample_generation: "agent", sample_confirm: "user", final_generation: "agent", mv_confirm: "user", clips_select: "user", platform_drafts: "agent" };
export const stages = (patch: Partial<Record<MvStageView["key"], Partial<MvStageView>>> = {}): MvStageView[] =>
  MV_STAGE_KEYS.map(key => ({ key, label: key, owner: OWNERS[key], state: "pending", detail: "", progress: null, updated_at: "2026-11-11T02:10:00.000Z", stalled: false, waiting_agent: false, ...patch[key] }));

const rows: Array<[string, number, number, MvStoryboardShot["picture"], MvStoryboardShot["performance"], boolean, boolean, string, string[]]> = [
  ["S1", f(1, 2), f(1, 5.5), "studio", "sing", true, true, "示例歌手在摄影棚灯光前，近景缓慢推近，开始演唱第 1 句", ["示例歌词第一句（占位文本）"]],
  ["S2", f(1, 5.5), f(1, 10), "scene", "act", false, true, "示例歌手沿示例走廊前行，背景灯光依次变化", ["示例歌词第二句（占位文本）"]],
  ["S3", f(1, 10), f(1, 13), "studio", "sing", true, true, "近景，示例歌手面向镜头演唱第 3 句占位歌词", ["示例歌词第三句（占位文本）"]],
  ["S4", f(1, 13), f(1, 15.5), "scene", "act", false, true, "示例道具出现在画面前景，示例歌手抬手示意", ["示例歌词第四句（占位文本）"]],
  ["S5", f(1, 15.5), f(1, 18), "insert_shot", "act", false, false, "俯拍示例桌面道具，指示灯按节拍逐渐暗下", ["示例歌词第四句（占位文本）"]],
  ["S6", f(1, 18), f(1, 22), "scene", "act", false, true, "间奏，示例歌手在示例场景中缓慢转身", []],
  ["S7", f(1, 22), f(1, 25), "studio", "sing", true, true, "近景，灯光重新亮起，示例歌手演唱第 5 句占位歌词", ["示例歌词第五句（占位文本）"]],
  ["S8", f(1, 25), f(1, 27.5), "scene", "act", false, true, "外景示例远景，城市灯光作为背景虚化呈现", ["示例歌词第六句（占位文本）"]],
  ["S9", f(1, 27.5), f(1, 30), "insert_shot", "act", false, false, "特写示例计数牌，数字随节拍逐格增加", ["示例歌词第六句（占位文本）"]],
  ["S10", f(1, 30), f(1, 34), "studio", "sing", true, true, "近景，示例歌手在柔和背景光下演唱收尾占位句", ["示例歌词收尾句（占位文本）"]],
];
export const shots = (): MvStoryboardShot[] => rows.map(([id, start, end, picture, performance, lip, person, goal, lyrics]) => ({
  id, picture, performance, lip_sync: lip, start_frame: start, end_frame: end, deliver_frames: end - start, sampling_frames: end - start + 5, lyrics, goal_text: goal, has_person: person,
}));
export const board = (patch: Partial<MvStoryboardView> = {}): MvStoryboardView => ({
  storyboard_id: SB_ID, song_id: SONG_ID, aspect: "9:16", version_id: "v2", plan_digest: sha("a"), plan_version: 1, scope: "excerpt", duration_seconds: 32, run_root: "r", mv_project_id: "p",
  singer: { subject_id: "sg1", name: "示例歌手", card_version: 2 }, site: "international", sample: { width: 768, height: 1344 }, final: { width: 768, height: 1344 }, shots: shots(),
  lip_sync: { shots: 10, lip_sync_shots: 4, share: 0.4, warnings: [], shot_warnings: [] },
  estimate: { schema: "acp-mv-estimate-v1", basis: "estimate", history: { samples: 14, median_coins: 12, coins_per_frame: 0.1, workflow: "1234567890123", note: "按同一工作区最近 14 次成功任务估算" }, versions_cap: 3,
    shots: shots().map(shot => ({ shot_id: shot.id, sampling_frames: shot.sampling_frames, versions_cap: 3, coins_per_attempt: 12, sample_max_coins: 36, final_coins: 0 })),
    sample_stage: { shots: 10, max_attempts: 30, expected_coins: 120, max_coins: 360 }, final_stage: { shots: 10, expected_coins: 0, max_coins: 0, pixel_ratio: 1, note: "样片直接定为成片" }, total: { expected_coins: 120, max_coins: 360 }, unavailable_reason: null },
  estimate_digest: sha("b"), created_at: "2026-11-11T02:00:00.000Z", current: true, confirmation: null, mv_type: "singing",
  window: { start_frame: f(1, 2), end_frame: f(1, 34) }, vocal_segments: [{ start_frame: f(1, 2), end_frame: f(1, 18) }, { start_frame: f(1, 22), end_frame: f(1, 34) }], edits: null, ...patch,
});
export const confirmation = { confirmation_id: "c1", storyboard_id: SB_ID, song_id: SONG_ID, aspect: "9:16" as const, plan_digest: sha("a"), estimate_digest: sha("b"),
  actor: { kind: "human" as const, surface: "mv_pipeline_page" as const, identity: "user-web-mv-pipeline" as const }, created_at: "2026-11-11T03:00:00.000Z" };
export const edits = (patch: Partial<MvStoryboardEdits> = {}): MvStoryboardEdits => ({ edits_id: "ed1", song_id: SONG_ID, aspect: "9:16", storyboard_id: SB_ID, plan_digest: sha("a"),
  shots: [{ shot_id: "S6", lip_sync: false }, { shot_id: "S9", note: "把计数牌换成示例数字" }], note: "整体再亮一点", status: "pending", shot_warnings: [], actor: "user-web-mv-pipeline",
  created_at: "2026-11-11T02:05:00.000Z", updated_at: "2026-11-11T02:05:00.000Z", ...patch });
export const aspect = (patch: Partial<MvAspectView> = {}): MvAspectView => ({
  aspect: "9:16", tag: "9x16", started: true, version_id: "v2", phase: "awaiting_storyboard_confirmation", stages: stages({ storyboard_confirm: { state: "waiting_user" } }), current_stage: "storyboard_confirm",
  singer: { subject_id: "sg1", name: "示例歌手", card_version: 2 }, resume_command: "acp mv auto --run-root runs/demo-9x16", updated_at: "2026-11-11T02:10:00.000Z", storyboard: board(), sample: null, proposal: null,
  clip_set: null, drafts: [], drafts_note: null, usage: null, mv_type: "singing", ...patch,
});
const sampleShots = (count: number) => shots().slice(0, count).map((shot, index) => ({ shot_id: shot.id, version: 1 + (index % 2), attempt: 1, job_id: `job${index}`, node_run_id: `nr${index}`, sample_material_id: `clip_${shot.id}`, sample_sha256: sha("d") }));
export const sample = (count = 10, patch: Partial<MvSampleView> = {}): MvSampleView => ({ sample_id: "sm1", song_id: SONG_ID, aspect: "9:16", version_id: "v2", plan_digest: sha("a"), mv_project_id: "p", assembly: 1,
  mv_material_id: "sample_film", mv_sha256: sha("c"), duration_seconds: 32, qc_notes: ["时长 32.0 秒，与计划一致", "分辨率 768×1344"], shots: sampleShots(count), sample_digest: sha("e"),
  final_estimate: { shots: 10, expected_coins: 0, max_coins: 0, basis: "estimate", note: "样片直接定为成片镜头" }, created_at: "2026-11-11T04:00:00.000Z", current: true, confirmation: null, ...patch });
export const usage = (inFlight = 2) => ({ used: 5, cap: 30, in_flight: inFlight, coins_total: 72, estimate: { expected_coins: 120, max_coins: 360, basis: "estimate" as const, note: "按最近 14 次成功任务估算" },
  shots: shots().map((shot, index) => ({ shot_id: shot.id, used: index < 5 ? 1 : 0, cap: 3, in_flight: index === 5 || index === 6 ? 1 : 0 })) });
export const proposal = { proposal_digest: sha("f"), mv_sha256: sha("c"), mv_material_id: "final_film", version_id: "v2", proposed_at: "2026-11-11T04:30:00.000Z", decision: null as null | "approve" | "reject",
  best_of: false, qc_summary: { verdict: "pass", notes: ["时长 32.0 秒（选段 1:02–1:34，与计划一致）", "1080×1920 · 9:16 · 25 帧"] }, review_summary: null };
