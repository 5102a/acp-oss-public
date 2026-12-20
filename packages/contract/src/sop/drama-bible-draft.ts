import { z } from "zod";
import type { DramaBrief } from "../autopilot/brief.ts";
import { ProductionVisualStyle, StructuredProductionBible } from "./production.ts";
import type { ProductionBible } from "./production.ts";
import { DRAMA_GRID_FPS, dramaGridTrimFrames, solveSegmentGrid } from "./drama-grid.ts";

/**
 * What the Bible writer (an OMP job of the autopilot) returns, and the pure compiler that turns it into the `StructuredProductionBible` the SOP prepare step accepts
 * (docs/plans/production-autopilot-20261111.md sections 5 and 9.1).
 *
 * Why the draft is shaped this way (facts of the baseline, see the I3 report):
 * - Logical ids of characters, scenes and states must be ASCII: the H3 prompt validator rejects any Chinese outside `<d>` tags and double quotes
 *   (`SOP_H3_SECTIONS_MUST_BE_ENGLISH`), and the prompt names assets as `<Picture N> is character <logical id> in <state> state`. So a character is `char_a` / `char_b`,
 *   a scene `scene_xxx`; the display name lives in the draft and in the style text.
 * - `StructuredProductionBible` needs hex colours, hair length, silhouette per visual state, which the plan's first sketch of the draft did not carry: each state carries `traits`.
 * - The Bible has no scene list; scenes and the frozen segment grid are written into the `style` text.
 * Only the first state of every character must be `default`; segments name `default` unless the script changes a costume.
 */
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const StateId = z.string().regex(/^[a-z][a-z0-9_]{0,20}$/);
export const DramaBibleStateTraits = z.object({
  hair_color: Hex, hair_length: z.enum(["bald", "short", "medium", "long"]),
  clothing_colors: z.array(Hex).min(1).max(6), silhouette: z.enum(["slim", "average", "athletic", "broad"]),
  marks: z.array(z.enum(["none", "left_brow_scar", "right_brow_scar", "freckles", "mole"])).max(6).optional(),
}).strict();
export const DramaBibleCharacterDraft = z.object({
  id: z.enum(["char_a", "char_b"]), name: z.string().min(1).max(20),
  /** The synopsis may state an age; otherwise the writing prompt asks for 18 to 24 (docs/product-spec.md: every generated person is a young adult by default). */
  age: z.number().int().min(18).max(80),
  gender: z.enum(["female", "male", "nonbinary"]),
  appearance: z.string().min(1).max(600), wardrobe: z.string().min(1).max(300), voice_direction: z.string().min(1).max(300),
  states: z.array(z.object({ id: StateId, description: z.string().min(1).max(200), traits: DramaBibleStateTraits }).strict()).min(1).max(3),
}).strict();
export const DramaBibleSceneDraft = z.object({
  id: z.string().regex(/^scene_[a-z0-9_]{1,20}$/), name: z.string().min(1).max(20),
  description: z.string().min(1).max(600), time_of_day: z.string().min(1).max(20),
}).strict();
export const DramaBibleDraft = z.object({
  schema: z.literal("drama-bible-draft-v1"),
  logline: z.string().min(1).max(300), tone: z.string().min(1).max(200),
  characters: z.array(DramaBibleCharacterDraft).min(1).max(2),
  scenes: z.array(DramaBibleSceneDraft).min(1).max(4),
  visual_style: ProductionVisualStyle,
}).strict();
export type DramaBibleDraft = z.infer<typeof DramaBibleDraft>;

/** The prompt lines of a style preset the user picked (the Runtime resolves `StylePresetRef` ids to these); never a person, artist or brand. */
export interface DramaStyleLines { id: string; name: string; lines: readonly string[] }
export interface DramaBibleLock { project_id: string; locked_graph_revision: number; locked_snapshot_id: string }
/** error: the compiled Bible cannot be produced or prepare would refuse it (nothing to continue with). issue: usable, but not as asked; recorded as the job's issues. */
export interface DramaBibleFinding { severity: "error" | "issue"; code: string; message: string }
export interface DramaBibleCompilation { bible: ProductionBible | null; findings: DramaBibleFinding[] }

/** A pending lock for the pre-check run right after the writer answered; the real lock exists only after the graph is compiled. */
export const DRAMA_BIBLE_PENDING_LOCK: DramaBibleLock = { project_id: "pending", locked_graph_revision: 0, locked_snapshot_id: "pending" };
const STATED_AGE = /(\d{1,2})\s*岁|中年|老人|老年|大叔|阿姨|奶奶|爷爷|少年|少女|孩子|童年|长者/;
const GENDER_LABEL = { female: "女", male: "男", nonbinary: "不限性别" } as const;
/** The delivery canvas the H3 segment graph renders at, per the brief's frame (portrait default). */
const DELIVERY_LINE = { "9:16": "9:16竖屏576×1024", "16:9": "16:9横屏1024×576" } as const;

function styleText(draft: DramaBibleDraft, brief: DramaBrief, styles: readonly DramaStyleLines[]): string {
  const grid = solveSegmentGrid(brief.episode_seconds, DRAMA_GRID_FPS, brief.shot_pacing ?? "standard");
  const total = grid.segment_frames.reduce((a, b) => a + b, 0), trim = dramaGridTrimFrames(grid, brief.episode_seconds);
  const presets = styles.flatMap(s => s.lines.length ? [`${s.name}：${s.lines.join("；")}`] : []);
  const v = draft.visual_style;
  const look = presets.length ? presets.join("\n") : `画风：${v.medium}／${v.rendering}／${v.era}，主色${v.palette.primary}、辅色${v.palette.secondary}，${v.surface}质感。`;
  const people = draft.characters.map(c => `${c.id}（${c.name}，${GENDER_LABEL[c.gender]}，${c.age}岁，${c.appearance}；服装：${c.wardrobe}；状态：${c.states.map(s => s.id).join("、")}）`).join("；");
  const scenes = draft.scenes.map(s => `${s.id}（${s.name}，${s.time_of_day}，${s.description}）`).join("；");
  const shortPacingRule = brief.shot_pacing === "short"
    ? "短镜切镜拍法铁律（每段仅3.75秒，通过切镜绕开长时漂移）：1) 每段内人物保持单一稳定姿态（全程坐或全程站），禁止单段内从站变坐/从进门到落座，起身落座与端茶取物等大幅过渡一律省略在相邻段切镜间隙里；2) 本段涉及的关键道具（诗集、卡片、茶杯等）必须在该段首帧就已在桌或已在手，严禁中途凭空掏出或端入；3) 每段只安排1个极简微动作和1句简短口语对白（6–14字，3.75秒内自然说完），9:16中近景留足头顶安全区不裁头。"
    : "";
  return [
    `${look}\n故事基调：${draft.tone}。一句话：${draft.logline}`,
    `${DELIVERY_LINE[brief.aspect]}、${DRAMA_GRID_FPS}fps，H3原生音画h3_native。`,
    `精确logical IDs：${people}。所有段state_id=default，除非剧本明确换装。场景logical IDs：${scenes}。`,
    `正式版本强制${grid.segment_ids.length}段${grid.segment_ids[0]}..${grid.segment_ids.at(-1)}，每段恰一个连续镜头和一个真实故事板panel。禁止段内对切、插入镜头、蒙太奇或另造[Shot 2]；通过同一镜头的构图、视线、手部动作和连续运镜呈现情节。`,
    `固定帧数依次${grid.segment_frames.join("/")}，总${total}帧=${(total / DRAMA_GRID_FPS).toFixed(3)}秒；P1逐段duration_sec=frames/${DRAMA_GRID_FPS}；最终E1仅修剪末尾${trim}帧，导出${brief.episode_seconds}秒。`,
    ...(shortPacingRule ? [shortPacingRule] : []),
    `仅${draft.characters.length}名主要角色，不新增说话角色、闪回、换装或群战；每段同框不超过2人，说话人必须是该段角色的子集。保持左右/视线关系及听话反应。`,
    `角色音色logical references分别${draft.characters.map(c => c.id).join("/")}，必须在A1真实音色CAS登记后由R1绑定，不声称当前已有物理音色或工作流。保留梗概原台词，中文对白仅写在<d>[Chinese] 原文</d>里，人物编号和音色关系在d标签外，其余六字段English。`,
    `基线文字、预算批准或任何一次生成都不代表内容通过或交付批准。`,
  ].join("\n");
}

/**
 * Pure. Checks the draft against what the downstream stages will insist on and compiles the Bible. `lock` ties the Bible to the compiled graph snapshot; use
 * `DRAMA_BIBLE_PENDING_LOCK` for the pre-check, the real lock for the Bible that is registered. The draft must already have passed `DramaBibleDraft.safeParse`.
 */
export function compileDramaBible(draft: DramaBibleDraft, brief: DramaBrief, styles: readonly DramaStyleLines[], lock: DramaBibleLock = DRAMA_BIBLE_PENDING_LOCK): DramaBibleCompilation {
  const findings: DramaBibleFinding[] = [];
  const error = (code: string, message: string) => findings.push({ severity: "error", code, message });
  const issue = (code: string, message: string) => findings.push({ severity: "issue", code, message });
  const ids = draft.characters.map(c => c.id);
  if (new Set(ids).size !== ids.length) error("BIBLE_CHARACTER_ID_DUPLICATE", "人物 id 重复");
  if (draft.characters[0]?.id !== "char_a") error("BIBLE_FIRST_CHARACTER_NOT_CHAR_A", "第一位人物的 id 必须是 char_a；只有两位时第二位是 char_b");
  for (const c of draft.characters) {
    if (new Set(c.states.map(s => s.id)).size !== c.states.length) error("BIBLE_STATE_ID_DUPLICATE", `${c.id} 的状态 id 重复`);
    if (c.states[0]?.id !== "default") error("BIBLE_DEFAULT_STATE_MISSING", `${c.id} 的第一个状态必须是 default（分段默认使用它）`);
  }
  if (new Set(draft.scenes.map(s => s.id)).size !== draft.scenes.length) error("BIBLE_SCENE_ID_DUPLICATE", "场景 id 重复");
  if (draft.characters.length === 2 && draft.characters[0]!.name === draft.characters[1]!.name) issue("BIBLE_CHARACTER_NAME_SAME", "两位人物的显示名相同，读者分不出谁是谁");
  if (!STATED_AGE.test(brief.idea)) for (const c of draft.characters) if (c.age > 24) issue("BIBLE_AGE_OUTSIDE_DEFAULT", `${c.id} 年龄 ${c.age}，梗概没有写年龄，默认应为 18 到 24 岁`);
  if (!draft.scenes.some(s => s.description.trim().length >= 8)) issue("BIBLE_SCENE_TOO_THIN", "场景描述太短，A1 出场景图时没有依据");
  if (findings.some(f => f.severity === "error")) return { bible: null, findings };
  const candidate = {
    project_id: lock.project_id, title: brief.title, style: styleText(draft, brief, styles), visual_style: draft.visual_style,
    characters: draft.characters.map(c => ({
      name: c.id, voice_profile: `logical:${c.id}`, voice_instruct: `${c.name}；${c.age}岁，${c.voice_direction}。实际音色CAS由A1登记，禁止临时换系统语音。`,
      gender: c.gender, age_years: c.age, visual_states: c.states.map(s => ({ state_id: s.id, traits: s.traits })),
    })),
    locked_graph_revision: lock.locked_graph_revision, locked_snapshot_id: lock.locked_snapshot_id,
  };
  const parsed = StructuredProductionBible.safeParse(candidate);
  if (!parsed.success) { error("BIBLE_CONTRACT_REJECTED", parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 400)); return { bible: null, findings }; }
  return { bible: parsed.data, findings };
}
