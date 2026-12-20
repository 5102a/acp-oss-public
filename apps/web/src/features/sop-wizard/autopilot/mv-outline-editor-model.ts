import {
  MV_OUTLINE_MUSIC_LABELS, MV_OUTLINE_SEGMENT_FIELDS, MV_OUTLINE_SEGMENT_FIELD_LABELS, checkMvOutline, mvOutlineBoundaryOptions, mvOutlineClock, mvOutlineFrame, mvOutlineIssueLines, mvOutlineLegacyFields, mvOutlinePreflightGroups, mvOutlineSeconds,
  mvOutlineSegmentChanges, mvOutlineSegmentFacts,
  type MvOutlineBoundaryOption, type MvOutlineChange, type MvOutlineCharacter, type MvOutlineContext, type MvOutlineLine, type MvOutlinePreflightGroup, type MvOutlineScene, type MvOutlineSegment, type MvOutlineStructure, type MvPreflightReview,
} from "@acp/contract/video";
import type { AutopilotProductionView, MvOutline, MvPreparation } from "@acp/contract/autopilot";

/**
 * The page's side of the structured MV outline (schema mv-outline-v2): what the editor shows and submits, as pure functions over the contract's checks (`checkMvOutline`, the same call the
 * Runtime makes at confirmation). The editor holds the structure being edited; a structural change (a boundary, sing/act, music, scene, people, time/angle) is normalized at once, a text edit only
 * writes what was typed (the schema trims, so a trailing space typed mid-sentence would disappear).
 */

export type MvOutlineStructureValue = MvOutlineStructure;
type Segment = MvOutlineSegment;
type Review = MvPreflightReview;

export const NO_CONTEXT_REASON = "拿不到选段、人声或原曲设定，暂时不能确认";
export const MUSIC_LABELS = MV_OUTLINE_MUSIC_LABELS;
export const ROLE_LABELS = { lead_singer: "主唱", actor: "演员" } as const;
export const PERFORMANCE_LABELS = { sing: "唱", act: "演" } as const;
export const HIDDEN_MOUTH_NOTE = "这一段有人声而主唱不唱：主唱只以背影、侧背或远景出现";
/** Largest lengths the schema accepts (mv-outline.ts); the inputs stop there, so a long text never makes the structure unparseable. */
export const TEXT_MAX = { logline: 600, description: 400, name: 32, look: 240, layout: 280, beat: 200, action: 400, start_state: 300, end_state: 300, camera: 240, reason: 300 } as const;
export const MAX_PEOPLE = 3;

/** The context of the checks from the production view (the Runtime builds the same one from the same facts, limits included); null when the song window or the vocal measurement is missing. */
export function outlineContextOf(view: Pick<AutopilotProductionView, "brief" | "mv_preparation">): MvOutlineContext | null {
  const prep = view.mv_preparation;
  if (!prep?.window || !prep.vocal_envelope) return null;
  const ratio = view.brief && "lip_sync_ratio" in view.brief ? view.brief.lip_sync_ratio : undefined;
  return { window: prep.window, vocal_envelope: prep.vocal_envelope, ...(prep.limits ? { limits: prep.limits } : {}), ...(prep.song_context?.style !== undefined ? { song_style: prep.song_context.style } : {}),
    ...(ratio !== undefined ? { lip_sync_ratio: ratio } : {}) };
}

// ---- blank fields -------------------------------------------------------------------------------------------------------------------------------------

const BLANK = "（未填）";
const isBlank = (text: string): boolean => !text.trim();
const filled = (text: string): string => isBlank(text) ? BLANK : text;
const kept = (text: string, original: string): string => isBlank(original) ? "" : text;

/** The schema needs text in a few fields; an emptied field is the user's to refill, so the checks run on a placeholder and the page lists the field itself. */
export function blankFields(structure: MvOutlineStructure): string[] {
  return [
    ...(isBlank(structure.logline) ? ["主线不能为空"] : []),
    ...structure.characters.filter(item => isBlank(item.description)).map(item => `人物 ${item.id} 的描述不能为空`),
    ...structure.scenes.flatMap(item => ([["名称", item.name], ["外观与光线", item.look], ["空间布局", item.layout]] as const).filter(([, text]) => isBlank(text)).map(([label]) => `场景 ${item.id} 的${label}不能为空`)),
  ];
}
const fillBlanks = (s: MvOutlineStructure): MvOutlineStructure => ({ ...s, logline: filled(s.logline),
  characters: s.characters.map(item => ({ ...item, description: filled(item.description) })), scenes: s.scenes.map(item => ({ ...item, name: filled(item.name), look: filled(item.look), layout: filled(item.layout) })) });
/** Normalization keeps the order of people and scenes, so the typed blanks go back by position. */
const restoreBlanks = (n: MvOutlineStructure, original: MvOutlineStructure): MvOutlineStructure => ({ ...n, logline: kept(n.logline, original.logline),
  characters: n.characters.map((item, k) => ({ ...item, description: kept(item.description, original.characters[k]?.description ?? "") })),
  scenes: n.scenes.map((item, k) => ({ ...item, name: kept(item.name, original.scenes[k]?.name ?? ""), look: kept(item.look, original.scenes[k]?.look ?? ""), layout: kept(item.layout, original.scenes[k]?.layout ?? "") })) });

/**
 * A structural edit: the structure after the contract's normalization (what the Runtime would store), the changes that normalization made (the page shows them until the next structural
 * edit, so a boundary the lip-sync ratio moved is explained), and the boundary frames the user has picked while editing this outline. Those stay pinned in every normalization and in the
 * live check, so a boundary the user put somewhere stays there and the ratio is made up with the other boundaries: picking the same boundary again replaces its frame, a sing/act change of a
 * segment releases the two boundaries of that segment, and the card clears them all when a new outline arrives, after a confirmation and when the editing starts again.
 */
export interface OutlineEdit { structure: MvOutlineStructure; notes: string[]; pinned: number[] }

/** The structure after the contract's normalization; unchanged without a context or when it cannot be parsed. */
export function normalizeEdit(structure: MvOutlineStructure, ctx: MvOutlineContext | null, pinned: readonly number[] = []): OutlineEdit {
  const unchanged = { structure, notes: [], pinned: [...pinned] };
  if (!ctx) return unchanged;
  const checked = checkMvOutline(fillBlanks(structure), ctx, { pinned_frames: pinned });
  if (!checked.structure) return unchanged;
  return { structure: restoreBlanks(checked.structure, structure), notes: checked.findings.filter(item => item.code === "normalized").map(item => item.message), pinned: [...pinned] };
}
/** A draft from the Runtime, settled the same way, so the editor's rows line up with what the checks see. */
export function settleDraft(outline: MvOutline | null | undefined, ctx: MvOutlineContext | null): MvOutline | null {
  if (!outline) return null;
  return outline.structure ? { ...outline, structure: normalizeEdit(outline.structure, ctx).structure } : outline;
}

// ---- the live check -----------------------------------------------------------------------------------------------------------------------------------

export interface OutlineFact { id: string; lines: MvOutlineLine[]; hidden_mouth: boolean }
export interface OutlineAnalysis {
  ctx: MvOutlineContext | null;
  /** The normalized structure: what the page shows derived facts from and what it submits. Null without a context. */
  normalized: MvOutlineStructure | null;
  /** Emptied required fields, one line each. */
  blanks: string[];
  /** Blocking and advice findings, one line per rule. */
  blocking: string[]; advice: string[];
  /** Everything that stops a confirmation: the blanks and the blocking findings. */
  blockingCount: number;
  facts: OutlineFact[];
  /** The options of the boundary after segment `i`. */
  boundaries: MvOutlineBoundaryOption[][];
  groups: MvOutlinePreflightGroup[];
  /** The boundary frames the check pinned (OutlineEdit.pinned); the editor hands them to the next structural edit. */
  pinned: number[];
}

/** The live check of the structure being edited; `pinned` are the boundary frames the user has picked (OutlineEdit.pinned), so the check sees the structure the last edit produced. */
export function analyzeOutline(structure: MvOutlineStructure, ctx: MvOutlineContext | null, pinned: readonly number[] = []): OutlineAnalysis {
  const blanks = blankFields(structure);
  if (!ctx) return { ctx, normalized: null, blanks, blocking: [], advice: [], blockingCount: blanks.length, facts: [], boundaries: [], groups: mvOutlinePreflightGroups(structure), pinned: [...pinned] };
  const check = checkMvOutline(fillBlanks(structure), ctx, { pinned_frames: pinned }), checked = check.structure;
  const normalized = checked ? restoreBlanks(checked, structure) : null;
  const blocking = check.findings.filter(item => item.severity === "blocking"), advice = check.findings.filter(item => item.severity === "advice");
  return { ctx, normalized, blanks, blocking: mvOutlineIssueLines(blocking), advice: mvOutlineIssueLines(advice), blockingCount: blanks.length + check.blocking, pinned: [...pinned],
    facts: checked ? mvOutlineSegmentFacts(checked, ctx) : [],
    boundaries: checked ? checked.segments.slice(0, -1).map((_, index) => mvOutlineBoundaryOptions(checked, ctx, index)) : [],
    groups: normalized ? mvOutlinePreflightGroups(normalized) : [] };
}

/** The outline as the confirmation sends it: the structure after the normalization, and the four older fields derived from that structure. Null while something blocks. */
export function outlineSubmission(analysis: OutlineAnalysis): (MvOutline & { structure: MvOutlineStructure }) | null {
  const structure = analysis.normalized;
  if (!structure || analysis.blockingCount > 0) return null;
  return { ...mvOutlineLegacyFields(structure), structure };
}

/** Why the confirm button is grey, or null. */
export function outlineConfirmBlock(input: { analysis: OutlineAnalysis; preflight: boolean; review: unknown }): string | null {
  if (!input.analysis.ctx) return NO_CONTEXT_REASON;
  if (input.analysis.blockingCount > 0) return `还有 ${input.analysis.blockingCount} 项问题要先改完（见上方红字）`;
  if (input.preflight && !input.review) return "前置验收还没填完";
  return null;
}

/**
 * `本大纲需要 N 张首帧和 M 张人物/场景图（开工额度 K 张，已用 U 张），超出时会停下来请你加预算。` With a storyboard on the page (`redo`), what this confirmation is expected to make
 * again (in the editor), or what the confirmed edit still makes (`confirmed`, before the new storyboard is out), priced at the start estimate's rate per image when there is one:
 * `确认后预计重新生成 N 张首帧和 M 张人物/场景图（约 a–b 币；开工额度 …）…；重做镜头的视频在确认分镜时报价。`
 */
export function outlineQuotaLine(structure: Pick<MvOutlineStructure, "segments" | "characters" | "scenes">, keyframes: { used: number; cap: number }, redo: OutlineRedo | null = null,
  rate: { low: number; high: number } | null = null, when: "editing" | "confirmed" = "editing"): string {
  const quota = `开工额度 ${keyframes.cap} 张，已用 ${keyframes.used} 张`;
  if (!redo) return `本大纲需要 ${structure.segments.length} 张首帧和 ${structure.characters.length + structure.scenes.length} 张人物/场景图（${quota}），超出时会停下来请你加预算。`;
  const frames = redo.changed.length + redo.frames.length, images = frames + redo.pictures, lead = when === "editing" ? "确认后预计" : "预计还要";
  if (!images) return `${when === "editing" ? "确认后预计" : "预计"}不需要重新生成图片（${quota}）。`;
  const coins = rate ? `约 ${coinText(images * rate.low)}–${coinText(images * rate.high)} 币；` : "";
  return `${lead}重新生成 ${frames} 张首帧和 ${redo.pictures} 张人物/场景图（${coins}${quota}），超出时会停下来请你加预算${frames ? "；重做镜头的视频在确认分镜时报价" : ""}。`;
}
const coinText = (coins: number): string => String(Math.round(coins * 100) / 100);

/** RH coins per image of the start estimate (its key frame item), or null when it has no price. */
export function keyframeRate(estimate: Pick<AutopilotProductionView["estimate"], "items"> | null | undefined): { low: number; high: number } | null {
  const item = estimate?.items.find(entry => entry.id === "keyframes");
  return item && item.count > 0 && item.coins_low !== null && item.coins_high !== null ? { low: item.coins_low / item.count, high: item.coins_high / item.count } : null;
}

// ---- what a confirmation redoes (the outline edited after a storyboard was pushed) -----------------------------------------------------------------------

/** The structured outline the storyboard on the page was planned from; null before a storyboard was pushed (the first pass then writes every shot anyway). */
export function storyboardOutline(prep: Pick<MvPreparation, "storyboard_outline_version_id" | "outline_versions"> | null | undefined): MvOutlineStructure | null {
  const id = prep?.storyboard_outline_version_id;
  return id ? prep?.outline_versions?.find(version => version.outline_version_id === id)?.outline.structure ?? null : null;
}

export interface OutlineRedo {
  /**
   * The segments whose shots are rewritten and get a new first frame, with what changed in each: the segment's content differs from the storyboard's outline (`mvOutlineSegmentChanges`, the
   * Runtime's own comparison), or the shot shows a person or scene that will look different from the picture it was made from, or that is gone (`outlineShotEffects`).
   */
  changed: Array<{ index: number; id: string; labels: string[] }>;
  /** Segments whose shots keep their creative draft and get a new first frame: a person or scene they show gets another picture of the same description. */
  frames: Array<{ index: number; id: string }>;
  /** Segments whose shots keep their creative draft and first frame. */
  kept: number;
  /** Every segment's content changed: the storyboard is planned afresh. */
  afresh: boolean;
  /** Person and scene pictures expected to be made (`outlinePictures`). */
  pictures: number;
}

/** The production's people and scenes, as far as the count of new pictures and the shots' pictures need them (id, description and versions are optional for the count alone). */
export type OutlineAssets = ReadonlyArray<Pick<NonNullable<MvPreparation["assets"]>[number], "kind" | "outline_description" | "current_version_id">
  & Partial<Pick<NonNullable<MvPreparation["assets"]>[number], "asset_id" | "description">> & { versions?: ReadonlyArray<{ asset_version_id: string; description: string }> }>;
type AssetRef = { asset_id: string; asset_version_id: string };
/** The storyboard's shots with the person and scene pictures each was made from (`mv_pipeline.storyboard.shots`). */
export type OutlineShots = ReadonlyArray<{ id: string; assets?: { scene: AssetRef; person: AssetRef | null; supporting_people?: readonly AssetRef[] } | null }>;

/** The shots of the storyboard the outline edit is compared with (the one `storyboard_outline_version_id` names), or none. */
export function storyboardShots(view: Pick<AutopilotProductionView, "mv_pipeline" | "mv_preparation">): OutlineShots {
  const board = view.mv_pipeline?.storyboard, id = view.mv_preparation?.storyboard_outline_version_id;
  return board && id && board.preparation?.outline_version_id === id ? board.shots.map(shot => ({ id: shot.id, assets: shot.assets ?? null })) : [];
}

/**
 * The people and scenes confirming `next` describes anew and drops, as `syncMvAssets` decides it against the outline the assets now follow (`current`, null when there is none): a text an
 * asset was made from keeps that asset; an entry whose text no asset has takes over the asset of the text its id had in `current`, or, the only such entry of its kind, the one asset of that
 * kind left; an outline asset no entry kept is dropped. By asset id; an asset the user added (no outline text) is never touched.
 */
export function outlineAssetSync(current: MvOutlineStructure | null, next: MvOutlineStructure, assets: OutlineAssets): { described: Map<string, string>; dropped: Set<string> } {
  const now = mvOutlineLegacyFields(next), was = current ? mvOutlineLegacyFields(current) : null;
  const remaining = assets.filter(asset => typeof asset.outline_description === "string" && asset.asset_id);
  const added: Array<{ kind: "person" | "scene"; text: string; was?: string }> = [];
  for (const [kind, texts, ids, before, beforeIds] of [["person", now.characters, next.characters.map(item => item.id), was?.characters ?? [], current?.characters.map(item => item.id) ?? []],
    ["scene", now.scenes, next.scenes.map(item => item.id), was?.scenes ?? [], current?.scenes.map(item => item.id) ?? []]] as const) texts.forEach((text, index) => {
    const at = remaining.findIndex(asset => asset.kind === kind && asset.outline_description === text);
    if (at >= 0) { remaining.splice(at, 1); return; }
    const from = ids[index] === undefined ? -1 : beforeIds.indexOf(ids[index]!);
    added.push({ kind, text, ...(from >= 0 && before[from] !== undefined ? { was: before[from] } : {}) });
  });
  const described = new Map<string, string>();
  const describe = (asset: OutlineAssets[number], text: string): void => { described.set(asset.asset_id!, text); remaining.splice(remaining.indexOf(asset), 1); };
  for (const entry of [...added]) {
    const asset = entry.was === undefined ? undefined : remaining.find(item => item.kind === entry.kind && item.outline_description === entry.was);
    if (asset) { describe(asset, entry.text); added.splice(added.indexOf(entry), 1); }
  }
  for (const { kind, text } of added) {
    const left = remaining.filter(asset => asset.kind === kind);
    if (left.length === 1 && added.filter(item => item.kind === kind).length === 1) describe(left[0]!, text);
  }
  return { described, dropped: new Set(remaining.map(asset => asset.asset_id!)) };
}

/**
 * What the people and scenes a storyboard shot shows do to it, as the Runtime decides it once 人物与场景 is confirmed again (`assetReplanContextOf`, `rebaseMvDirectorDraft`): a shot that
 * shows a person or scene that is gone (dropped by this confirmation, `outlineAssetSync`) is pointed at the outline's and rewritten; one whose person or scene will be shown with another
 * description than the picture it was made from (described anew by this edit, or in 「人物与场景」) is rewritten; one whose person or scene only gets another picture of the same description
 * keeps its creative draft and gets a new first frame. By segment index.
 */
export function outlineShotEffects(current: MvOutlineStructure | null, next: MvOutlineStructure, assets: OutlineAssets, shots: OutlineShots): Map<number, { fields: Set<"people" | "scene">; frame: boolean }> {
  const { described, dropped } = outlineAssetSync(current, next, assets);
  const effects = new Map<number, { fields: Set<"people" | "scene">; frame: boolean }>();
  for (const shot of shots) {
    const index = /^S\d+$/u.test(shot.id) ? Number(shot.id.slice(1)) - 1 : -1;
    if (!shot.assets || index < 0 || index >= next.segments.length) continue;
    const effect = { fields: new Set<"people" | "scene">(), frame: false };
    const refs: Array<[AssetRef, "people" | "scene"]> = [[shot.assets.scene, "scene"], ...(shot.assets.person ? [[shot.assets.person, "people"] as [AssetRef, "people"]] : []), ...(shot.assets.supporting_people ?? []).map(ref => [ref, "people"] as [AssetRef, "people"])];
    for (const [ref, field] of refs) {
      const asset = assets.find(entry => entry.asset_id === ref.asset_id);
      if (!asset || dropped.has(ref.asset_id)) { effect.fields.add(field); continue; }
      // The picture shown after the replan: one made from the new text when this edit describes the asset anew, else the one picked now, else one made from its description.
      const text = described.get(ref.asset_id), textOf = (version: string | null): string | undefined => asset.versions?.find(item => item.asset_version_id === version)?.description.trim();
      const madeFrom = textOf(ref.asset_version_id), shown = text !== undefined ? text.trim() : asset.current_version_id ? textOf(asset.current_version_id) : asset.description?.trim();
      if (madeFrom !== undefined && shown !== undefined && shown !== madeFrom) effect.fields.add(field);
      else if (text !== undefined || asset.current_version_id !== ref.asset_version_id) effect.frame = true;
    }
    if (effect.fields.size || effect.frame) effects.set(index, effect);
  }
  return effects;
}

/**
 * The person and scene pictures confirming `next` is expected to make. The Runtime matches the outline's people and scenes to their assets by the text an asset was made from (the first 300
 * characters, `mvOutlineLegacyFields`; position and id do not count, `syncMvAssets`): a text no asset was made from gets a new picture, and so does an asset of the outline still without one.
 */
export function outlinePictures(next: Pick<MvOutlineStructure, "logline" | "characters" | "scenes" | "segments">, assets: OutlineAssets): number {
  const legacy = mvOutlineLegacyFields(next);
  let count = 0;
  for (const [kind, texts] of [["person", legacy.characters], ["scene", legacy.scenes]] as const) {
    const remaining = assets.filter(asset => asset.kind === kind && typeof asset.outline_description === "string");
    for (const text of texts) {
      const index = remaining.findIndex(asset => asset.outline_description === text);
      if (index < 0 || !remaining[index]!.current_version_id) count += 1;
      if (index >= 0) remaining.splice(index, 1);
    }
  }
  return count;
}

/**
 * What confirming `next` redoes against the storyboard's outline `base`; null without a storyboard, or when the number of segments differs (then every shot is planned afresh). With the
 * storyboard's `shots` and the outline the assets now follow (`current`), shots are also redone for the people and scenes they show (`outlineShotEffects`).
 */
export function outlineRedo(base: MvOutlineStructure | null, next: MvOutlineStructure | null, assets: OutlineAssets = [], board: { current?: MvOutlineStructure | null; shots?: OutlineShots } = {}): OutlineRedo | null {
  if (!base || !next) return null;
  const changes = mvOutlineSegmentChanges(base, next);
  if (!changes) return null;
  const effects = outlineShotEffects(board.current ?? null, next, assets, board.shots ?? []);
  const fieldsOf = (index: number) => { const fields = new Set<string>([...changes[index]!.fields, ...(effects.get(index)?.fields ?? [])]); return MV_OUTLINE_SEGMENT_FIELDS.filter(field => fields.has(field)); };
  const changed = changes.flatMap((change, index) => { const fields = fieldsOf(index); return fields.length ? [{ index: change.index, id: change.id, labels: fields.map(field => MV_OUTLINE_SEGMENT_FIELD_LABELS[field]) }] : []; });
  const frames = changes.flatMap((change, index) => !fieldsOf(index).length && effects.get(index)?.frame ? [{ index: change.index, id: change.id }] : []);
  return { changed, frames, kept: changes.length - changed.length - frames.length, afresh: changes.every(change => change.fields.length), pictures: outlinePictures(next, assets) };
}

/**
 * The line that says which shots a confirmation is expected to redo, in the editor (`editing`) or on the confirmed outline before the new storyboard is out (`confirmed`):
 * `确认后预计只重做内容改了的段落：G02（机位）、G03（人物）；G04 沿用创作稿，首帧随新图重做；其余 2 段沿用原来的创作稿和首帧。…` It is what the Runtime is expected to do, not a promise: a kept
 * shot the edited outline no longer fits, or a person or scene described anew in 「人物与场景」 after this, is redone too, and the row of the storyboard step says what was done.
 */
export function outlineRedoLine(redo: OutlineRedo, when: "editing" | "confirmed"): string {
  if (redo.afresh) return when === "editing" ? "每个段落的内容都改了：确认后所有镜头重新写创作稿、重新生成首帧。" : "这次修改改动了每个段落：所有镜头重新写创作稿、重新生成首帧。";
  const rest = [...(redo.frames.length ? [`${redo.frames.map(item => item.id).join("、")} 沿用创作稿，首帧随新图重做`] : []), ...(redo.kept ? [`其余 ${redo.kept} 段沿用原来的创作稿和首帧`] : [])];
  const head = redo.changed.length ? `${when === "editing" ? "确认后预计只重做内容改了的段落" : "这次修改后预计只重做"}：${[redo.changed.map(item => `${item.id}（${item.labels.join("、")}）`).join("、"), ...rest].join("；")}。`
    : !redo.frames.length ? (when === "editing" ? "段落内容都没改：确认后预计所有镜头沿用原来的创作稿和首帧。" : "这次修改没有改动段落内容：预计所有镜头沿用原来的创作稿和首帧。")
    : `${when === "editing" ? "段落内容都没改：确认后预计" : "这次修改没有改动段落内容：预计"} ${rest.join("；")}。`;
  return `${head}在「人物与场景」里改了描述的人物或场景，用到它的镜头也会重做。`;
}

// ---- edits: text (written as typed) -------------------------------------------------------------------------------------------------------------------

const withSegment = (s: MvOutlineStructure, index: number, patch: Partial<Segment>): MvOutlineStructure => ({ ...s, segments: s.segments.map((item, k) => k === index ? { ...item, ...patch } : item) });
export type SegmentText = "beat" | "action" | "start_state" | "end_state" | "camera";

export const setLogline = (s: MvOutlineStructure, text: string): MvOutlineStructure => ({ ...s, logline: text });
export const setCharacterText = (s: MvOutlineStructure, index: number, description: string): MvOutlineStructure => ({ ...s, characters: s.characters.map((item, k) => k === index ? { ...item, description } : item) });
export const setSceneText = (s: MvOutlineStructure, index: number, patch: Partial<Pick<MvOutlineScene, "name" | "look" | "layout">>): MvOutlineStructure => ({ ...s, scenes: s.scenes.map((item, k) => k === index ? { ...item, ...patch } : item) });
export const setSegmentText = (s: MvOutlineStructure, index: number, key: SegmentText, text: string): MvOutlineStructure => withSegment(s, index, { [key]: text });
export const setLinkReason = (s: MvOutlineStructure, index: number, reason: string): MvOutlineStructure => withSegment(s, index, { link: { ...s.segments[index]!.link, reason } });

// ---- edits: structural (normalized at once, so the page shows what the Runtime would store) ----------------------------------------------------------------

/**
 * Moves the boundary after segment `index` to a frame: the end of this segment and the start of the next move together. The new frame joins the pinned boundaries (in place of where this
 * boundary was), so the ratio is made up with boundaries the user has not picked.
 */
export function setBoundary(s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, frame: number, pinned: readonly number[] = []): OutlineEdit {
  if (index < 0 || index + 1 >= s.segments.length) return { structure: s, notes: [], pinned: [...pinned] };
  const seconds = mvOutlineSeconds(frame), was = mvOutlineFrame(s.segments[index]!.end_sec);
  return normalizeEdit(withSegment(withSegment(s, index, { end_sec: seconds }), index + 1, { start_sec: seconds }), ctx, [...pinned.filter(item => item !== was && item !== frame), frame]);
}
/** A sing/act change releases the segment's two boundaries: the platform may fit them around the new performance again. */
export function setPerformance(s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, performance: Segment["performance"], pinned: readonly number[] = []): OutlineEdit {
  const segment = s.segments[index], ends = segment ? [mvOutlineFrame(segment.start_sec), mvOutlineFrame(segment.end_sec)] : [];
  return normalizeEdit(withSegment(s, index, { performance }), ctx, pinned.filter(item => !ends.includes(item)));
}
export const setMusic = (s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, music: Segment["music"], pinned: readonly number[] = []): OutlineEdit =>
  normalizeEdit(withSegment(s, index, { music }), ctx, pinned);
export const setScene = (s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, scene: string, pinned: readonly number[] = []): OutlineEdit =>
  normalizeEdit(withSegment(s, index, { scene }), ctx, pinned);
export const setCharacterRole = (s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, role: MvOutlineCharacter["role"], pinned: readonly number[] = []): OutlineEdit =>
  normalizeEdit({ ...s, characters: s.characters.map((item, k) => k === index ? { ...item, role } : item) }, ctx, pinned);

/** The segment's people: the main person (empty: none, and then no companions) and up to two others, never the main person again. */
export function setPeople(s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, lead: string, companions: readonly string[], pinned: readonly number[] = []): OutlineEdit {
  const known = new Set(s.characters.map(item => item.id));
  const people = lead && known.has(lead) ? [lead, ...[...new Set(companions)].filter(id => id !== lead && known.has(id))].slice(0, MAX_PEOPLE) : [];
  return normalizeEdit(withSegment(s, index, { people }), ctx, pinned);
}
/** Declares or withdraws a time jump or a big change of position or axis; the scene and subject changes are derived and stay whatever the segment has. */
export function setLinkChange(s: MvOutlineStructure, ctx: MvOutlineContext | null, index: number, kind: "time" | "angle", on: boolean, pinned: readonly number[] = []): OutlineEdit {
  const link = s.segments[index]!.link, rest = (link.change ?? []).filter(item => item !== kind);
  return normalizeEdit(withSegment(s, index, { link: { ...link, change: on ? [...rest, kind] : rest } }), ctx, pinned);
}

// ---- reading a segment --------------------------------------------------------------------------------------------------------------------------------

export const segmentLead = (segment: Pick<Segment, "people">, characters: readonly Pick<MvOutlineCharacter, "id">[]): string => characters.some(item => item.id === segment.people[0]) ? segment.people[0]! : "";
export const segmentCompanions = (segment: Pick<Segment, "people">, characters: readonly Pick<MvOutlineCharacter, "id">[]): string[] => segment.people.slice(1).filter(id => characters.some(item => item.id === id));
export const personLabel = (item: MvOutlineCharacter): string => `${item.id} ${ROLE_LABELS[item.role]}：${item.description.trim().slice(0, 14)}${item.description.trim().length > 14 ? "…" : ""}`;
export const sceneLabel = (item: MvOutlineScene): string => `${item.id} ${item.name.trim() || BLANK}`;
export const segmentTime = (segment: Pick<Segment, "start_sec" | "end_sec">): string => `${mvOutlineClock(segment.start_sec)}–${mvOutlineClock(segment.end_sec)}`;
/** A boundary point exactly (two decimals, so two neighbouring frames never read the same), written like every other outline time and the contract's notes. */
export const pointLabel = (seconds: number): string => mvOutlineClock(seconds);
export function boundaryText(option: MvOutlineBoundaryOption): string { return `${pointLabel(option.seconds)}${option.reason ? `（${option.reason}）` : ""}`; }
/** What this segment changes from the previous one (all four kinds, or only the listed ones). */
export function changeLabels(segment: Pick<Segment, "link">, kinds: readonly MvOutlineChange[] = ["scene", "subject", "time", "angle"]): string[] {
  const labels = { scene: "换场景", subject: "换主角", time: "时间跳跃", angle: "换位换轴或景别" } as const;
  return (segment.link.change ?? []).filter(kind => kinds.includes(kind)).map(kind => labels[kind]);
}

// ---- the preflight of the outline -----------------------------------------------------------------------------------------------------------------------

/** The form's items: one per group of consecutive segments of the same music section; the digest keeps a group's evidence while its content stays the same. */
export const preflightItems = (groups: readonly MvOutlinePreflightGroup[]): Array<{ id: string; label: string; digest: string }> => groups.map(({ id, label, digest }) => ({ id, label, digest }));
/** The evidence of an earlier confirmation that still holds: the review items whose group (by id) has the same digest now as in the confirmed outline. */
export function carriedEvidence(confirmed: MvOutlineStructure | undefined, review: Review | undefined, current: readonly MvOutlinePreflightGroup[]): Review["items"] {
  if (!confirmed || !review) return [];
  const before = new Map(mvOutlinePreflightGroups(confirmed).map(group => [group.id, group.digest])), now = new Map(current.map(group => [group.id, group.digest]));
  return review.items.filter(item => before.has(item.id) && before.get(item.id) === now.get(item.id));
}
