/**
 * Pure helpers of the singer library page (docs/product-spec.md 3.2): state labels and who acts next, the create-form validation against the contract's limits,
 * the candidate and character-card rows, and the deleted lists. No React, no network (tests/web-singers-model.test.ts).
 */
import type { SingerCandidateSet, SingerCard, SingerImageConfirmation, SingerState, SingerView, SingerVoice, Subject } from "@acp/contract/assets";

export type { SingerCandidateSet, SingerCard, SingerState, SingerView, SingerVoice };

/** The page polls the library while it is open: the agent registers candidates and cards in the background. */
export const SINGERS_POLL_MS = 15_000;

export const SINGER_STATE_LABELS: Record<SingerState, string> = { draft: "待出候选形象", awaiting_pick: "等你挑形象", picked: "待补人物规范卡", ready: "可匹配歌曲" };
/** Who acts next for each state (the user only picks the image; everything else is the agent's). */
export const SINGER_STATE_OWNERS: Record<SingerState, "你" | "Agent" | null> = { draft: "你", awaiting_pick: "你", picked: "Agent", ready: null };
export const SINGER_STATE_ORDER: readonly SingerState[] = ["awaiting_pick", "picked", "draft", "ready"];

/** Singers that wait for the user first, then the rest in the Runtime's order. */
export function sortSingers(singers: readonly SingerView[]): SingerView[] {
  return singers.map((singer, index) => ({ singer, index })).sort((a, b) => SINGER_STATE_ORDER.indexOf(a.singer.state) - SINGER_STATE_ORDER.indexOf(b.singer.state) || a.index - b.index).map(item => item.singer);
}
export const singerStateText = (singer: Pick<SingerView, "state" | "generation">): string => {
  if (singer.generation && ['preparing', 'running'].includes(singer.generation.status)) return `候选生成中 ${singer.generation.completed}/${singer.generation.total}`;
  const owner = SINGER_STATE_OWNERS[singer.state];
  return owner ? `${SINGER_STATE_LABELS[singer.state]}（${owner}）` : SINGER_STATE_LABELS[singer.state];
};
export const voiceSummary = (voice: SingerVoice | undefined): string => voice ? [voice.timbre, voice.range, voice.style_tags.join("、")].filter(Boolean).join(" · ") : "声音特征未设置（可选）";

// ---- create form ---------------------------------------------------------------------------------------------------------------------------------
/** The limits of CreateSingerInput (packages/contract/src/assets/singers.ts). */
export const SINGER_LIMITS = { name: 100, description: 1000, appearance: 1000, voiceText: 200, tag: 40, tags: 12 } as const;
export interface SingerFormState { name: string; description: string; appearance_brief: string; timbre: string; range: string; tags: string }
export const emptySingerForm = (): SingerFormState => ({ name: "", description: "", appearance_brief: "", timbre: "", range: "", tags: "" });
/** Style tags typed with commas, Chinese commas, 、, semicolons, spaces or new lines; blanks and repeats dropped, order kept. */
export function parseStyleTags(text: string): string[] {
  const seen = new Set<string>(), tags: string[] = [];
  for (const raw of text.split(/[,，、;；\s]+/)) {
    const tag = raw.trim();
    if (tag && !seen.has(tag)) { seen.add(tag); tags.push(tag); }
  }
  return tags;
}
export interface SingerCreateBody { name: string; description: string; appearance_brief: string; voice: { timbre: string; range: string; style_tags: string[] } }
export function validateSingerForm(form: SingerFormState): { problems: string[]; body: SingerCreateBody | null } {
  const problems: string[] = [], name = form.name.trim(), description = form.description.trim(), appearance = form.appearance_brief.trim(), timbre = form.timbre.trim(), range = form.range.trim();
  const tags = parseStyleTags(form.tags);
  if (!name) problems.push("写上歌手的名字");
  else if (name.length > SINGER_LIMITS.name) problems.push(`名字最多 ${SINGER_LIMITS.name} 字`);
  if (description.length > SINGER_LIMITS.description) problems.push(`简介最多 ${SINGER_LIMITS.description} 字`);
  if (!appearance) problems.push("写一句形象设想：所有候选都会保留这些共同特征");
  else if (appearance.length > SINGER_LIMITS.appearance) problems.push(`形象设想最多 ${SINGER_LIMITS.appearance} 字`);
  if (!timbre) problems.push("写上音色，例如：清亮的女中音");
  else if (timbre.length > SINGER_LIMITS.voiceText) problems.push(`音色最多 ${SINGER_LIMITS.voiceText} 字`);
  if (!range) problems.push("写上音域，例如：A3 到 E5");
  else if (range.length > SINGER_LIMITS.voiceText) problems.push(`音域最多 ${SINGER_LIMITS.voiceText} 字`);
  if (!tags.length) problems.push("至少写一个风格标签，例如：民谣、抒情");
  else if (tags.length > SINGER_LIMITS.tags) problems.push(`风格标签最多 ${SINGER_LIMITS.tags} 个`);
  else if (tags.some(tag => tag.length > SINGER_LIMITS.tag)) problems.push(`每个风格标签最多 ${SINGER_LIMITS.tag} 字`);
  return { problems, body: problems.length ? null : { name, description, appearance_brief: appearance, voice: { timbre, range, style_tags: tags } } };
}

// ---- candidates (the user's pick) -----------------------------------------------------------------------------------------------------------------
/** The pick is open only while the newest candidate set has no confirmation and the singer is not deleted. */
export const canPickImage = (singer: Pick<SingerView, "state" | "candidate_set" | "deleted_at" | "generation">): boolean =>
  singer.state === "awaiting_pick" && singer.candidate_set !== null && singer.deleted_at === null && !['preparing', 'running'].includes(singer.generation?.status ?? '');
export interface CandidateRowView { materialId: string; label: string; chosen: boolean }
export function candidateRows(set: Pick<SingerCandidateSet, "candidates"> | null, confirmation: Pick<SingerImageConfirmation, "candidate_material_id"> | null): CandidateRowView[] {
  return (set?.candidates ?? []).map(candidate => ({ materialId: candidate.material_id, label: candidate.label, chosen: confirmation?.candidate_material_id === candidate.material_id }));
}
/** The exact body of the human-only pick: the set and the candidate the user saw (nothing else travels). */
export const pickBody = (set: Pick<SingerCandidateSet, "set_id">, materialId: string): { set_id: string; candidate_material_id: string } => ({ set_id: set.set_id, candidate_material_id: materialId });

// ---- character card -------------------------------------------------------------------------------------------------------------------------------
export interface CardImageView { materialId: string; label: string }
/** Front portrait first, then the three-view, then the reference images (the order the Runtime keeps in `references`). */
export function cardImages(card: Pick<SingerCard, "front_portrait_material_id" | "three_view_material_id" | "reference_material_ids">): CardImageView[] {
  return [
    { materialId: card.front_portrait_material_id, label: "正面定妆照" },
    ...(card.three_view_material_id ? [{ materialId: card.three_view_material_id, label: "三视图" }] : []),
    ...card.reference_material_ids.map((materialId, index) => ({ materialId, label: `参考图 ${index + 1}` })),
  ];
}
export function cardRows(card: SingerCard): Array<{ label: string; value: string }> {
  return [
    { label: "服装发型", value: card.outfit_hair }, { label: "年龄气质", value: card.age_temperament },
    { label: "声音", value: voiceSummary(card.voice) }, { label: "主色调", value: card.main_colors.join("、") },
  ].filter(row => row.value.trim());
}
/** A color name that is a hex value gets a swatch. */
export function colorSwatch(color: string): string | null {
  const match = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim());
  return match ? `#${match[1]}` : null;
}

// ---- deleted lists ----------------------------------------------------------------------------------------------------------------------------------
/** Deleted subjects that are not singers (the deleted singers have their own list). */
export function otherDeletedSubjects(subjects: readonly Subject[]): Subject[] { return subjects.filter(subject => subject.kind !== "person"); }
export function deletedAtText(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}
