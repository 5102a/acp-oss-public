/**
 * The 新建制作 dialog's pure parts (docs/plans/production-autopilot-20261111.md sections 7.1 and 12). The dialog now builds the autopilot's brief (the contract's MvBrief / DramaBrief)
 * from what the user chose; the brief is what `/autopilot/estimates` prices and `/autopilot/productions` stores, and the user's own 「确认费用并开工」 starts it. Everything the spec makes
 * the user's to fill in (product-spec 11.2 / 11.3) is asked here; nothing is defaulted on the user's behalf except the MV length (短视频版 is the product default, 3.3) and, as a
 * convenience the user can overwrite, the drama title (the first words of the idea). Options the first release does not do are greyed out with 「下一期支持」 (multi-episode drama only;
 * every grid length and both frames are open).
 */
import type { AutopilotBriefInput, DramaBriefInput, MvBriefInput } from "@acp/contract/autopilot";
import { MV_SUPPORTED_TYPES, MV_TYPES, MV_TYPE_DEFAULTS, MV_TYPE_LABELS, type MvType } from "@acp/contract/video";
import { BUDGET_CEILING_MAX, EPISODE_COUNT_MAX, EPISODE_SECONDS, IDEA_MAX, dramaIdeaProblem, type AspectChoice, type SiteChoice, type StyleChoice } from "./sop-wizard-model.ts";

export const NEXT_PERIOD = "下一期支持";

export interface MvTypeCard { type: MvType; label: string; description: string; supported: boolean; note: string | null }
export const MV_TYPE_CARDS: readonly MvTypeCard[] = MV_TYPES.map(type => ({
  type, label: MV_TYPE_LABELS[type], description: MV_TYPE_DEFAULTS[type], supported: MV_SUPPORTED_TYPES.includes(type), note: MV_SUPPORTED_TYPES.includes(type) ? null : "即将支持",
}));

/** A song of the music library the user may make an MV of: finalized by the user (定稿), newest first. */
export interface MvSongChoice { songId: string; title: string; updatedAt: string }
export function finalizedSongChoices(songs: ReadonlyArray<{ song_id: string; title: string; updated_at: string; stages: ReadonlyArray<{ id: string; state: string }> }>): MvSongChoice[] {
  return songs.filter(song => song.stages.some(stage => stage.id === "user_final" && stage.state === "done"))
    .map(song => ({ songId: song.song_id, title: song.title, updatedAt: song.updated_at }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** 歌手: the director picks by voice among the confirmed singers (default), one singer of the library, or no singer at all (a scene-only MV). */
export type SingerMode = "auto" | "fixed" | "scene_only";
export const SINGER_MODES: ReadonlyArray<{ value: SingerMode; label: string; hint: string }> = [
  { value: "auto", label: "自动匹配", hint: "按歌的声音，从已确认形象的歌手里挑" }, { value: "fixed", label: "指定歌手", hint: "固定用歌手库里的一位" }, { value: "scene_only", label: "纯场景", hint: "不出歌手，只有场景和物件" },
];
/** A singer of the library whose image the user confirmed, so a shot may use it. */
export interface SingerOption { subjectId: string; name: string }
export function readySingers(singers: ReadonlyArray<{ subject_id: string; name: string; missing: readonly string[]; image_confirmation: unknown | null }>): SingerOption[] {
  return singers.filter(singer => singer.image_confirmation !== null && singer.missing.length === 0).map(singer => ({ subjectId: singer.subject_id, name: singer.name }));
}

/** The 两种可做的 MV 类型; a scene-only MV has no singer to sing, so it is a story MV. */
export const mvTypeAllowed = (type: MvType, mode: SingerMode): boolean => MV_SUPPORTED_TYPES.includes(type) && !(mode === "scene_only" && type === "singing");

export interface NewMvInput {
  length?: "short" | "full";
  song: MvSongChoice | null; type: MvType | null; aspect: AspectChoice | null; singerMode?: SingerMode; singerId?: string | null; styles?: readonly StyleChoice[]; notes?: string;
}
export interface NewDraft<B> { brief: B | null; missing: string[] }
export const NOTES_MAX = 1000;
export const STYLES_MAX = 4;
export function newScriptFirstMvBrief(song: MvSongChoice | null, aspect: AspectChoice | null): NewDraft<MvBriefInput> {
  const missing = [...(!song ? ["选一首已定稿的歌"] : []), ...(!aspect ? ["选画幅"] : [])];
  if (!song || !aspect) return { brief: null, missing };
  return { brief: { kind: "mv", flow_version: "script_first", song_id: song.songId, aspect, styles: [], notes: "" }, missing };
}
/** The MV brief, and what the user has not chosen yet (nothing is guessed: the type and the aspect are asked, never defaulted). */
export function newMvBrief(input: NewMvInput): NewDraft<MvBriefInput> {
  const missing: string[] = [], mode = input.singerMode ?? "auto";
  if (!input.song) missing.push("选一首已定稿的歌");
  if (!input.type) missing.push("选 MV 类型");
  else if (!MV_SUPPORTED_TYPES.includes(input.type)) missing.push(`${MV_TYPE_LABELS[input.type]}还不能做，请选别的类型`);
  else if (!mvTypeAllowed(input.type, mode)) missing.push("纯场景 MV 不出歌手，类型请选「故事」");
  if (!input.aspect) missing.push("选画幅");
  if (mode === "fixed" && !input.singerId) missing.push("选一位歌手");
  if ((input.styles ?? []).length > STYLES_MAX) missing.push(`画风预设最多选 ${STYLES_MAX} 个`);
  if ((input.notes ?? "").length > NOTES_MAX) missing.push(`给导演的话最多 ${NOTES_MAX} 字`);
  if (missing.length || !input.song || !input.type || !input.aspect || (input.type !== "story" && input.type !== "singing")) return { brief: null, missing };
  const singer = mode === "fixed" ? { mode: "fixed" as const, subject_id: input.singerId! } : { mode };
  return { brief: { kind: "mv", song_id: input.song.songId, type: input.type, aspect: input.aspect, length: input.length ?? "short", singer, styles: [...(input.styles ?? [])].slice(0, STYLES_MAX), notes: (input.notes ?? "").trim() }, missing };
}

/** The user's number as typed ("120", "1,200", " 80.5 "): a finite number, or null for empty or not a number. */
export function parseCount(text: string): number | null {
  const cleaned = text.trim().replace(/[,，\s]/gu, "");
  if (!cleaned) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}
export const episodeCountProblem = (text: string): string | null => {
  const value = parseCount(text);
  return value === null || !Number.isInteger(value) || value < 1 || value > EPISODE_COUNT_MAX ? `集数填 1 到 ${EPISODE_COUNT_MAX} 的整数` : null;
};
/** The coins of this episode are whole coins (the contract's budget_coins is an integer). */
export const budgetProblem = (text: string): string | null => {
  const value = parseCount(text);
  return value === null || !Number.isInteger(value) || value <= 0 || value > BUDGET_CEILING_MAX ? `本集预算上限填一个大于 0 的整数币数（最多 ${BUDGET_CEILING_MAX}）` : null;
};

/** The drama grids are open (drama-grid.ts: 60, 90, 120 and 180 seconds) and both frames are open; only a multi-episode drama is still 「下一期支持」. */
export const DRAMA_OPEN_SECONDS: readonly number[] = EPISODE_SECONDS;
export const TITLE_MAX = 40;
/** The title the page proposes: the first words of the idea (the user may overwrite it). */
export const titleFromIdea = (idea: string): string => Array.from(idea.trim().replace(/\s+/gu, " ")).slice(0, 20).join("").replace(/[，。,.、；;：:！？!?]+$/u, "");

export interface NewDramaInput {
  title: string; idea: string; seconds: number | null; aspect: AspectChoice | null; episodes?: string; styles?: readonly StyleChoice[]; site?: SiteChoice | null; budget?: string; storyboardReviewStop?: boolean;
}
/** The four grid lengths the contract solves (drama-grid.ts); any other length has no segment grid and is refused before the estimate. */
export const isDramaSeconds = (value: number | null | undefined): value is 60 | 90 | 120 | 180 => value !== null && value !== undefined && DRAMA_OPEN_SECONDS.includes(value);
export function newDramaBrief(input: NewDramaInput): NewDraft<DramaBriefInput> {
  const missing: string[] = [];
  const problem = dramaIdeaProblem(input.idea);
  if (problem) missing.push(problem);
  const title = input.title.trim() || titleFromIdea(input.idea);
  if (!title && !problem) missing.push("给这部剧起个名字");
  if (Array.from(title).length > TITLE_MAX) missing.push(`名字最多 ${TITLE_MAX} 字`);
  if ((input.styles ?? []).length > STYLES_MAX) missing.push(`画风预设最多选 ${STYLES_MAX} 个`);
  const episodesText = input.episodes ?? "1", episodesProblem = episodeCountProblem(episodesText);
  if (episodesProblem) missing.push(episodesProblem);
  else if (parseCount(episodesText) !== 1) missing.push(`多集${NEXT_PERIOD}，先做 1 集`);
  if (input.seconds === null) missing.push("选每集时长");
  else if (!isDramaSeconds(input.seconds)) missing.push(`每集时长只能选 60、90、120 或 180 秒`);
  if (!input.aspect) missing.push("选画幅");
  if (!input.site) missing.push("选执行站点");
  const budgetText = input.budget ?? "", budgetIssue = budgetProblem(budgetText);
  if (budgetIssue) missing.push(budgetText.trim() ? budgetIssue : "填本集预算上限");
  if (missing.length || !isDramaSeconds(input.seconds) || !input.aspect || !input.site) return { brief: null, missing };
  return { brief: { kind: "drama", title, idea: input.idea.trim(), episode_seconds: input.seconds, episodes: 1, aspect: input.aspect, styles: [...(input.styles ?? [])].slice(0, STYLES_MAX), site: input.site,
    budget_coins: parseCount(budgetText)!, storyboard_review_stop: input.storyboardReviewStop ?? false }, missing };
}

/** A title the page takes from an imported screenplay: the manuscript's own title, cut to what the title field and the brief accept. */
export const titleFromImport = (title: string): string => Array.from(title.trim().replace(/\s+/gu, " ")).slice(0, TITLE_MAX).join("").trim();

/**
 * What 「从编剧工作台导入」 brings into the one-sentence field: the imported manuscript with its line breaks and light markdown flattened (the field is one synopsis, not a
 * manuscript), cut to IDEA_MAX characters at the last sentence break of the second half when there is one, so the seed text never stops mid-sentence. `truncated` says the
 * manuscript is longer than the field: the page says so and the user rewrites the rest, instead of pretending the whole script came across.
 */
export function importExcerpt(content: string, max: number = IDEA_MAX): { text: string; truncated: boolean; sourceLength: number } {
  const flat = content.replace(/^[ \t]{0,3}(?:#{1,6}|>|[-*+])[ \t]+/gmu, "").replace(/[*_`]+/gu, "").replace(/\s+/gu, " ").trim();
  const characters = Array.from(flat);
  if (characters.length <= max) return { text: flat, truncated: false, sourceLength: characters.length };
  const head = characters.slice(0, max).join(""), cut = importCut(head);
  return { text: `${cut.trimEnd()}…`, truncated: true, sourceLength: characters.length };
}
/** The head cut at its last sentence break in the second half, or as it is when the head has none there (the ellipsis then says it goes on). */
function importCut(head: string): string {
  for (let index = head.length - 1; index >= Math.ceil(head.length / 2); index--) if ("。！？…；;.!?".includes(head[index]!)) return head.slice(0, index + 1);
  return head;
}

/**
 * Does importing this manuscript replace a title the user wrote? An empty title, and the title the page itself proposes from the idea, are not the user's, so they are filled
 * without asking; anything else is the user's own words and the page asks first. The synopsis the import carries always replaces the idea field (that is what 「导入」 means).
 */
export function dramaImportNeedsTitleConfirm(title: string, idea: string): boolean {
  const current = title.trim();
  return current.length > 0 && current !== titleFromIdea(idea);
}

/** What the import says afterwards: the fields it filled, and when the manuscript is longer than the one-sentence field, that only its opening came across. */
export function dramaImportNotice(title: string, excerpt: { text: string; truncated: boolean; sourceLength: number }, ideaMax: number = IDEA_MAX): string {
  return excerpt.truncated
    ? `已导入「${title}」：正文约 ${excerpt.sourceLength} 字，题材只收 ${ideaMax} 字，这里放的是开头一段，后面的内容请在题材里补上。`
    : `已导入「${title}」：剧名和题材已填好，可以直接改。`;
}

/** A stable text of a brief: the dialog asks for a new estimate only when this changes (typing a letter and deleting it again is no change). */
export const briefKey = (brief: AutopilotBriefInput): string => JSON.stringify(brief);
