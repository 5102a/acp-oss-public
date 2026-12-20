/**
 * Dev-only harness of the MV wizard step bodies: `/src/features/sop-wizard/mv/harness/index.html?scene=<name>` draws one body with the fixture data of fixtures.ts and no Runtime
 * (the real client calls are replaced by resolved fakes), so every screen can be looked at and screenshotted. Vite builds only the app's own index.html, so this page is never part of
 * a production build. Scenes: song, window, cast, storyboard (two warnings open), storyboard-clean, storyboard-pending, storyboard-confirmed, shots, samples, samples-done, review,
 * review-done, delivery, timeline-long.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { DesignSystemProvider } from "../../../../design-system/index.ts";
import "../../../../styles.css";
import "../../../../design-system/tokens.css";
import "../../../../design-system/components.css";
import "../../../../design-system/pipeline.css";
import "../../../design-gallery/gallery.css";
import "../../../../canvas-theme.css";
import "../../../../ui-icons.css";
import type { MvClient } from "../../../mv/mv-client.ts";
import { MvCastStep, MvDeliveryStep, MvReviewStep, MvSamplesStep, MvShotsStep, MvSongStep, MvStoryboardStep, MvWindowStep } from "../MvStepBodies.tsx";
import { useMvStoryboardController } from "../use-mv-storyboard-controller.ts";
import { MV_WIZARD_STEP_LABELS, buildMvWizardModel, type MvWizardStepId } from "../mv-wizard-model.ts";
import { SONG_ID, SB_ID, aspect, board, confirmation, edits, proposal, sample, stages, usage } from "./fixtures.ts";

const scene = new URLSearchParams(window.location.search).get("scene") ?? "storyboard";
const fake = { confirmStoryboard: async () => ({}), decideSample: async () => ({}), decideMv: async () => ({}), selectClips: async () => ({}), continue: async () => ({}), singerCover: async () => null,
  subtitleFonts: async () => ({ fonts: [] }), subtitlePreviewUrl: () => "", subtitlePositionPreviewUrl: () => "", applySubtitleStyle: async () => ({}) } as unknown as MvClient;
const editsTransport = { transport: (async () => new Response(JSON.stringify(edits({ shots: [{ shot_id: "S6", lip_sync: false }], note: null })), { status: 200 })) as typeof fetch, base: "/api" };
const loadSinger = async () => ({ subject_id: "sg1", name: "示例歌手", description: "", roles: [], state: "ready", appearance_brief: "示例形象描述（占位文本）", cover_material_id: "singer_cover", candidate_set: null,
  image_confirmation: null, card: null, missing: [], deleted_at: null, created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z" }) as never;
if (scene === "storyboard") sessionStorage.setItem(`acp.mvw.draft.${SONG_ID}.9x16.${SB_ID}`, JSON.stringify({ toggles: { S6: true, S9: true }, notes: {} }));
else sessionStorage.clear();

const confirmed = board({ confirmation });
const afterConfirm = { storyboard_confirm: { state: "done" as const }, sample_generation: { state: "done" as const } };
const LEADS: Record<MvWizardStepId, string> = {
  song: "选歌和类型在新建制作时定下，这里只读。", window: "Agent 从歌里选出约 30 秒的窗口，不切断一句歌词。", cast: "固定歌手与场景；歌手形象还没确认时由你确认。",
  storyboard: "Agent 把歌的时间轴排成镜头；每个镜头自己决定对口型与否。处理完分镜检查的提示，再确认分镜和预计费用。", shots: "全部镜头各出一版，画质与成片相同。",
  samples: "认可的镜头直接定为成片镜头，不再付费。", review: "整段音乐连续播放下的成片；没有不满意的镜头就确认，有就点名要重做的镜头。", delivery: "存抖音草稿，发布由你在平台点。",
};

function StoryboardScene({ view }: { view: ReturnType<typeof aspect> }): JSX.Element {
  const controller = useMvStoryboardController({ aspect: view, storyboard: view.storyboard, songId: SONG_ID, onChanged: () => undefined, client: fake, editsTransport });
  return <MvStoryboardStep aspect={view} storyboard={view.storyboard} songId={SONG_ID} onChanged={() => undefined} client={fake} controller={controller} />;
}

function Scene(): JSX.Element {
  const common = { songId: SONG_ID, onChanged: () => undefined, client: fake, now: Date.parse("2026-11-11T05:00:00.000Z") };
  const view = aspect();
  switch (scene) {
    case "song": return <MvSongStep {...common} aspect={view} storyboard={view.storyboard} songTitle="示例歌曲" versionLabel="第 2 版" />;
    case "window": return <MvWindowStep {...common} aspect={view} storyboard={view.storyboard} />;
    case "cast": return <MvCastStep {...common} aspect={view} storyboard={view.storyboard} loadSinger={loadSinger} />;
    case "storyboard": case "storyboard-clean": return <StoryboardScene view={view} />;
    case "storyboard-pending": { const pending = board({ edits: edits() }); return <StoryboardScene view={aspect({ storyboard: pending })} />; }
    case "storyboard-confirmed": return <StoryboardScene view={aspect({ storyboard: confirmed, stages: stages({ storyboard_confirm: { state: "done" } }) })} />;
    case "shots": { const v = aspect({ storyboard: confirmed, sample: sample(5), usage: usage(), stages: stages({ storyboard_confirm: { state: "done" }, sample_generation: { state: "running", progress: { done: 5, total: 10 } } }) });
      return <MvShotsStep {...common} aspect={v} storyboard={v.storyboard} />; }
    case "samples": { const v = aspect({ storyboard: confirmed, sample: sample(), stages: stages({ ...afterConfirm, sample_confirm: { state: "waiting_user" } }) });
      return <MvSamplesStep {...common} aspect={v} storyboard={v.storyboard} />; }
    case "samples-done": { const v = aspect({ storyboard: confirmed, sample: sample(10, { confirmation: { confirmation_id: "cs", sample_id: "sm1", song_id: SONG_ID, aspect: "9:16", sample_digest: "e".repeat(64), decision: "approve", rejected_shots: [], reasons: [], note: null, approvals: [], actor: confirmation.actor, created_at: "2026-11-11T04:10:00.000Z" } }) });
      return <MvSamplesStep {...common} aspect={v} storyboard={v.storyboard} />; }
    case "review": { const v = aspect({ storyboard: confirmed, sample: sample(), proposal, stages: stages({ ...afterConfirm, sample_confirm: { state: "done" }, final_generation: { state: "done" }, mv_confirm: { state: "waiting_user" } }) });
      return <MvReviewStep {...common} aspect={v} storyboard={v.storyboard} />; }
    case "review-done": { const v = aspect({ storyboard: confirmed, sample: sample(), proposal: { ...proposal, decision: "approve" } });
      return <MvReviewStep {...common} aspect={v} storyboard={v.storyboard} />; }
    case "delivery": { const v = aspect({ storyboard: confirmed, sample: sample(), proposal: { ...proposal, decision: "approve" }, drafts_note: "已存草稿，等你在平台点发布",
      drafts: [{ draft_record_id: "d1", song_id: SONG_ID, aspect: "9:16", platform: "douyin", item: "mv", mv_sha256: "c".repeat(64), material_sha256: "c".repeat(64), state: "draft_saved", platform_draft_id: "dy_20261111_001", draft_url: null, screenshot_material_id: null, reason: "", created_at: "2026-11-11T04:40:00.000Z" }] });
      return <MvDeliveryStep {...common} aspect={v} storyboard={v.storyboard} />; }
    default: return <p>未知场景：{scene}</p>;
  }
}

const step = (scene.split("-")[0] === "samples" ? "samples" : scene.split("-")[0] === "review" ? "review" : scene.split("-")[0]) as MvWizardStepId;
const label = MV_WIZARD_STEP_LABELS[step] ?? scene, model = buildMvWizardModel({ aspect: aspect(), storyboard: aspect().storyboard, edits: null, draft: {} });
createRoot(document.getElementById("root")!).render(<DesignSystemProvider>
  <main style={{ maxWidth: 1180, margin: "0 auto", padding: "24px 32px 64px", display: "flex", flexDirection: "column", gap: 16 }}>
    <h2 style={{ margin: 0, fontFamily: "var(--c-font-kai)", fontWeight: 400 }}>{label}（{scene}）</h2>
    <p style={{ margin: 0, color: "var(--c-text-2)" }}>{LEADS[step] ?? ""}　当前步骤：{MV_WIZARD_STEP_LABELS[model.current]}</p>
    <Scene />
  </main>
</DesignSystemProvider>);
