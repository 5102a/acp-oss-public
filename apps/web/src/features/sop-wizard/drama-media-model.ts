/**
 * The media a drama step shows, from the Runtime's own media rows (`step.media`, expanded from the stage documents on the Runtime side): the page never opens a stage
 * document to find pictures. Pure helpers: which rows a step body shows, in which groups, each material once.
 */
import type { DramaWizardEdit, DramaWizardMedia, DramaWizardStep } from "@acp/contract/sop";

type Role = DramaWizardMedia["role"];

/** The rows of a step with one of the roles, each material once (the first row wins), in the order the Runtime listed them. */
export function mediaOfRoles(step: Pick<DramaWizardStep, "media">, roles: readonly Role[], kind?: DramaWizardMedia["kind"]): DramaWizardMedia[] {
  const seen = new Set<string>();
  return step.media.filter(item => {
    if (!roles.includes(item.role) || (kind && item.kind !== kind) || seen.has(item.material_id)) return false;
    seen.add(item.material_id);
    return true;
  });
}

export interface CastGroup { id: "character" | "scene" | "prop" | "voice" | "other"; title: string; items: DramaWizardMedia[] }
const CAST_GROUPS: ReadonlyArray<{ id: CastGroup["id"]; title: string }> = [
  { id: "character", title: "角色" }, { id: "scene", title: "场景" }, { id: "prop", title: "道具" }, { id: "voice", title: "角色音色" }, { id: "other", title: "其他素材" },
];
/** 角色与场景: characters, scenes, props, then voices (sounds, so the user hears them before confirming); empty groups are left out. */
export function castGroups(step: Pick<DramaWizardStep, "media">): CastGroup[] {
  return CAST_GROUPS.map(group => ({ ...group, items: mediaOfRoles(step, [group.id]) })).filter(group => group.items.length > 0);
}
/** The pictures of a cast, for 看大图 to page through. */
export const castPictures = (groups: readonly CastGroup[]): DramaWizardMedia[] => groups.flatMap(group => group.items.filter(item => item.kind === "image"));

/** 故事板: the storyboard picture of each segment, and a first frame only where it is another picture than the storyboard (the same material is never shown twice). */
export const storyboardMedia = (step: Pick<DramaWizardStep, "media">): DramaWizardMedia[] => mediaOfRoles(step, ["storyboard", "first_frame"], "image");
/** 镜头视频: the video of each segment. */
export const shotMedia = (step: Pick<DramaWizardStep, "media">): DramaWizardMedia[] => mediaOfRoles(step, ["shot"], "video");
/** 成片审片: the assembled episode. */
export const episodeMedia = (step: Pick<DramaWizardStep, "media">): DramaWizardMedia[] => mediaOfRoles(step, ["episode"], "video");

/** 交付: the cut the delivery hands over (the episode of the review step), once the delivery has its files; nothing before (a cut still under review is not a delivery). */
export function deliveredEpisode(view: { steps: ReadonlyArray<Pick<DramaWizardStep, "id" | "media" | "outputs">> }): DramaWizardMedia[] {
  const delivery = view.steps.find(step => step.id === "delivery"), review = view.steps.find(step => step.id === "review");
  return delivery?.outputs.length && review ? episodeMedia(review) : [];
}
/** The line a finished delivery opens with; null while it is not done. */
export const deliveryDoneText = (step: Pick<DramaWizardStep, "state">): string | null =>
  step.state === "done" ? "交付完成：整集成片和交付清单都在下面，可以打开或下载。" : null;

/** The caption of a tile: the Runtime's label, else a plain word for the kind. */
export function mediaCaption(item: Pick<DramaWizardMedia, "label" | "kind">, index: number): string {
  return item.label.trim() || `${item.kind === "audio" ? "音色" : item.kind === "video" ? "视频" : "图"} ${index + 1}`;
}

/** One line of the 剪辑说明 card: what was done, in the user's words. */
export interface EditNoteLine { label: string; text: string }
const seconds = (ms: number): string => `${Math.round(ms / 10) / 100} 秒`;
const lufs = (value: number): string => `${Math.round(value * 10) / 10} LUFS`;
/** 剪辑说明: the review step's edit (the Runtime's summary of the E1 contract) as the lines the review page shows under the episode, read-only. */
export function editNoteLines(edit: DramaWizardEdit): EditNoteLine[] {
  const transitions = edit.scene_fades > 0
    ? `${edit.scene_fades} 处换场用黑场过渡（两侧各淡出淡入 ${seconds(edit.scene_fade_ms ?? 0)}）${edit.hard_cuts ? `，${edit.hard_cuts} 处直接切` : ""}`
    : edit.hard_cuts > 0 ? `${edit.hard_cuts} 处都是直接切` : "只有一段，没有转场";
  const ends = [edit.open_fade_ms > 0 ? `开头 ${seconds(edit.open_fade_ms)}从黑场淡入` : "开头直接进画面", edit.close_fade_ms > 0 ? `结尾 ${seconds(edit.close_fade_ms)}淡出到黑场` : "最后一段太短，结尾不做淡出"].join("，");
  const subtitles = edit.subtitles.state === "burned" ? `已加 ${edit.subtitles.cues} 条对白字幕（${edit.subtitles.font}）；出现时间按分镜里的台词时段，和实际开口可能差一点`
    : edit.subtitles.state === "none" ? "这一集没有对白，没有加字幕" : `没有加字幕：${edit.subtitles.reason ?? "原因没有记录"}`;
  const loudness = edit.audio.normalized
    ? `整集响度统一到 ${lufs(edit.audio.target_lufs)}${edit.audio.measured_input_lufs === null ? "" : `（原来 ${lufs(edit.audio.measured_input_lufs)}）`}`
    : `响度没有调整：${edit.audio.reason ?? "原因没有记录"}`;
  return [
    { label: "转场", text: transitions },
    { label: "开头与结尾", text: ends },
    { label: "字幕", text: subtitles },
    { label: "声音", text: `每个剪辑点做 ${edit.audio.cut_fade_ms} 毫秒淡入淡出防爆音，结尾 ${seconds(edit.audio.close_fade_ms)}淡出；${loudness}` },
  ];
}
