/**
 * The confirmation side of the structured outline (plan sections 7.1 and 7.2): what the user's 确认大纲剧本 must carry, and what 确认人物与场景 must have before the director may start. Pure
 * functions; the service throws what they report. An outline that passes both always assembles into a director draft that compiles (mv-director.ts, assembleMvDirectorDraft).
 */
import { PlatformError, checkMvOutline, mvOutlineIssueLines, mvOutlineLegacyFields, mvOutlinePreflightGroups, mvVocalCastIssue, type MvDirectorFacts } from "@acp/contract";
import type { MvOutline, MvPreparation } from "@acp/contract/autopilot";
import { outlineContextOf } from "./outline.ts";

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);

/**
 * The outline to store for a structured submission: normalized again (the page normalizes before it submits, so a snapped or fitted outline sent back unchanged is never refused), its
 * older fields equal to the ones derived from the structure, no blocking finding. The preflight items are the music-section groups of the normalized structure (user decision U3).
 */
export function confirmStructuredOutline(submitted: MvOutline, facts: MvDirectorFacts, brief: { lip_sync_ratio?: number }): { outline: MvOutline; items: Array<{ id: string }> } {
  if (!submitted.structure) throw new PlatformError("MV_OUTLINE_STRUCTURE_REQUIRED", "这份大纲是段落表格式，提交里缺少段落表", "刷新页面，在段落表里修改后再确认。", 409);
  const checked = checkMvOutline(submitted.structure, outlineContextOf(facts, brief));
  if (!checked.structure || !checked.outline) throw new PlatformError("MV_OUTLINE_INVALID", "段落表不完整，无法确认", "刷新页面重新查看；仍不行就重新生成大纲。", 422);
  const derived = mvOutlineLegacyFields(checked.structure);
  if (submitted.theme !== derived.theme || !same(submitted.sections, derived.sections) || !same(submitted.characters, derived.characters) || !same(submitted.scenes, derived.scenes))
    throw new PlatformError("MV_OUTLINE_LEGACY_MISMATCH", "提交的主题、段落、人物或场景文字与段落表不一致", "请在段落表里修改，不要单独改这四项。", 409);
  if (checked.blocking) {
    const lines = mvOutlineIssueLines(checked.findings.filter(item => item.severity === "blocking"), 5);
    throw new PlatformError("MV_OUTLINE_INVALID", `大纲还有 ${checked.blocking} 个问题：${lines.join("；")}`.slice(0, 900), "在页面上逐段修改到没有阻断问题后再确认；改不了的（段数、人物或场景个数）请重新生成大纲。", 422);
  }
  return { outline: checked.outline, items: mvOutlinePreflightGroups(checked.structure).map(group => ({ id: group.id })) };
}

type Asset = Pick<NonNullable<MvPreparation["assets"]>[number], "asset_id" | "kind" | "description" | "current_version_id"> & { outline_description?: string | null };

/** A structured outline's people and scenes (`P1`, `C1`) → the active asset made from the same outline text (the assets sync by these texts). */
export function outlineAssetMap(outline: MvOutline | null | undefined, assets: readonly Asset[]): Record<string, string> {
  const structure = outline?.structure, map: Record<string, string> = {};
  if (!structure) return map;
  structure.characters.forEach((item, index) => { const asset = assets.find(entry => entry.kind === "person" && entry.outline_description === outline!.characters[index]); if (asset) map[item.id] = asset.asset_id; });
  structure.scenes.forEach((item, index) => { const asset = assets.find(entry => entry.kind === "scene" && entry.outline_description === outline!.scenes[index]); if (asset) map[item.id] = asset.asset_id; });
  return map;
}

/**
 * What 确认人物与场景 still lacks for a structured outline (plan section 7.2): every person and scene a segment uses has its asset with a chosen picture, and the lead singer of every sing
 * segment is still described with the song's voice. One line per problem, naming the segments.
 */
export function outlineAssetProblems(outline: MvOutline | null | undefined, assets: readonly Asset[], songStyle: string | undefined): string[] {
  const structure = outline?.structure;
  if (!structure) return [];
  const map = outlineAssetMap(outline, assets), problems: string[] = [];
  const usedBy = (ref: string): string[] => structure.segments.filter(segment => segment.scene === ref || segment.people.includes(ref)).map(segment => segment.id ?? "");
  structure.characters.forEach((item, index) => {
    const used = usedBy(item.id);
    if (!used.length) return;
    const asset = assets.find(entry => entry.asset_id === map[item.id]);
    if (!asset) problems.push(`${used.join("、")} 用到的人物 ${item.id}（${outline!.characters[index]!.slice(0, 30)}）已被移除`);
    else if (!asset.current_version_id) problems.push(`${used.join("、")} 用到的人物 ${item.id} 还没有选定图片`);
  });
  structure.scenes.forEach((item, index) => {
    const used = usedBy(item.id);
    if (!used.length) return;
    const asset = assets.find(entry => entry.asset_id === map[item.id]);
    if (!asset) problems.push(`${used.join("、")} 用到的场景 ${item.id}（${outline!.scenes[index]!.slice(0, 30)}）已被移除`);
    else if (!asset.current_version_id) problems.push(`${used.join("、")} 用到的场景 ${item.id} 还没有选定图片`);
  });
  const singers = new Map<string, string[]>();
  for (const segment of structure.segments) if (segment.performance === "sing" && segment.people[0]) singers.set(segment.people[0], [...(singers.get(segment.people[0]) ?? []), segment.id ?? ""]);
  for (const [person, used] of singers) {
    const asset = assets.find(entry => entry.asset_id === map[person]);
    const issue = asset ? mvVocalCastIssue(songStyle ?? "", asset.description) : null;
    if (issue) problems.push(`${used.join("、")} 的主唱 ${person}：${issue}（人物描述现在是「${asset!.description.slice(0, 40)}」）`);
  }
  return problems;
}
