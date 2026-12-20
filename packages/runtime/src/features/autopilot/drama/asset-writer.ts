import { DramaAssetDraft, type DramaBibleDraft, type DramaBrief } from "@acp/contract";
import { createHash } from "node:crypto";
import type { SopCloudPlan } from "@acp/contract";
import { buildA1CharacterIdentityPrompt } from "../../../sop/character-identity.ts";
import { extractJsonObject } from "./bible-writer.ts";
import { a1IdentityContract, a1StyleContract, structuredBibleOf, type A1Scope } from "./plans/a1-scope.ts";

/**
 * The asset writer job of the autopilot (plan section 9.3 step 4, `cast.assets`): the prompt that goes to OMP, and the pure check of its reply. OMP only writes text: an English
 * description (`asset_scope`) of every character state and scene the A1 stage must make. The Runtime parses the reply, checks it covers exactly the assets P1 uses, and runs every
 * character description through the same identity check the cloud producer runs before it submits (`buildA1CharacterIdentityPrompt`), so a reply that passes here is one the producer
 * will accept. Nothing here talks to OMP or writes anything.
 */
export const ASSET_MAX_REPLY_CHARS = 32 * 1024;
export const ASSET_JOB_PURPOSE = "drama.assets";

type Task = SopCloudPlan["tasks"][number];
export interface AssetWriterPromptInput { brief: DramaBrief; draft: DramaBibleDraft; scope: A1Scope; previous_findings?: readonly string[] }

const SHAPE = [
  '{ "schema": "drama-asset-draft-v1",',
  '  "characters": [ 每个“角色×状态”一项：{ "id": 角色 id, "state_id": 状态 id, "scope": 英文描述（40到900字符） } ],',
  '  "scenes": [ 每个场景一项：{ "id": 场景 id, "scope": 英文描述（40到900字符） } ] }',
];

/** The prompt text of attempt n. With `previous_findings` it tells the writer exactly what the last reply got wrong. */
export function buildAssetWriterPrompt(input: AssetWriterPromptInput): string {
  const { draft, scope } = input;
  const people = draft.characters.map(c => `- ${c.id}（${c.name}，${c.gender}，${c.age} 岁）外貌：${c.appearance}；服装：${c.wardrobe}；状态：${c.states.map(s => `${s.id}=${s.description}`).join("；")}`);
  const scenes = draft.scenes.map(s => `- ${s.id}（${s.name}，${s.time_of_day}）${s.description}`);
  const lines = [
    "你是漫剧的美术设定师。下面是已经定稿的人物与场景设定，请为每个需要出图的角色状态和场景写一段给文生图模型用的英文描述，只输出一个 JSON 对象，不要任何解释、前言、Markdown 或代码围栏。不调用工具，不修改任何文件。",
    `作品名：${input.brief.title}。画风（已定，不要改，也不要在描述里重复写画风）：${JSON.stringify(draft.visual_style)}`,
    "人物设定：", ...people,
    "场景设定：", ...scenes,
    `需要出图的角色状态（一个都不能少、不能多）：${scope.characters.map(c => `${c.id}/${c.state_id}`).join("、")}`,
    `需要出图的场景（一个都不能少、不能多）：${scope.scenes.join("、")}`,
    "硬性规则（任何一条不满足，这一版就作废）：",
    "1. 角色描述只写这一个人的相貌、发型、服装、体态和站姿，单人全身、站在朴素的纯色背景前；不写别的人物，不写剧情、台词、镜头、动作的时间安排。",
    "2. 描述里不要出现任何 id（char_a、scene_xxx 之类）或人物名字，用 “the character” 指代；只用这个角色自己性别的词（her/she 或 his/he），不要出现另一种性别的词。",
    "3. 人物年龄：以设定里写的年龄为准；设定是 18 到 24 岁的，一律写成好看的年轻成年人，不写中年、老年、皱纹、白发。",
    "4. 场景描述只写空镜：地点、建筑、陈设、光线、时段、天气和气氛，画面里没有人。",
    "5. 全部用英文写；不要写画家、艺人、品牌、真人的名字；不要写文字、字幕、水印。",
    "6. 每段 40 到 900 个字符，写成能直接交给图像模型的一段话。",
    "JSON 结构：", ...SHAPE,
  ];
  if (input.previous_findings?.length) lines.push("上一版的问题，这一版必须全部改正：", ...input.previous_findings.map((f, i) => `${i + 1}. ${f}`));
  return lines.join("\n");
}

export interface AssetCheck {
  /** The reply parsed, covers exactly the assets P1 uses, and every description passed the producer's identity check. Soft findings do not make it unusable. */
  usable: boolean;
  draft: DramaAssetDraft | null;
  /** Messages of the soft findings (the job's issues when this reply is adopted). */
  issues: string[];
  /** Messages of the errors, for the next attempt's prompt. */
  errors: string[];
}
export interface AssetCheckContext { scope: A1Scope; baselineBytes: Uint8Array; /** The display names of the Bible draft (a scene description must not name a person). */ displayNames: readonly string[] }

const fail = (message: string): AssetCheck => ({ usable: false, draft: null, issues: [], errors: [message] });
const CJK = /[㐀-鿿]/u;
const OLD = /\b(middle-aged|elderly|old man|old woman|wrinkles?|wrinkled|gray hair|grey hair|white hair)\b/iu;
const PEOPLE = /\b(man|woman|girl|boy|people|person|persons|figure|figures|crowd|child|children)\b/iu;

/** Pure: reply text in, check out. Never throws. */
export function checkAssetReply(reply: unknown, context: AssetCheckContext): AssetCheck {
  const text = typeof reply === "string" ? reply : "";
  if (!text.trim()) return fail("写作模型没有返回内容");
  if (text.length > ASSET_MAX_REPLY_CHARS) return fail(`返回内容超过 ${ASSET_MAX_REPLY_CHARS / 1024} KB，只输出一个 JSON 对象`);
  const body = extractJsonObject(text);
  let raw: unknown;
  try { raw = body === null ? undefined : JSON.parse(body); } catch { raw = undefined; }
  if (raw === undefined) return fail("返回内容里没有可解析的 JSON 对象，只输出一个 JSON 对象");
  const parsed = DramaAssetDraft.safeParse(raw);
  if (!parsed.success) return fail(`JSON 不符合描述结构：${parsed.error.issues.slice(0, 6).map(i => `${i.path.join(".") || "(根)"}：${i.message}`).join("；").slice(0, 600)}`);
  const draft = parsed.data, errors: string[] = [], issues: string[] = [];
  const key = (id: string, state: string | null) => JSON.stringify([id, state]);
  const wanted = new Set(context.scope.characters.map(c => key(c.id, c.state_id))), got = draft.characters.map(c => key(c.id, c.state_id));
  for (const c of context.scope.characters) if (!got.includes(key(c.id, c.state_id))) errors.push(`缺少角色 ${c.id} 的状态 ${c.state_id} 的描述`);
  for (const c of draft.characters) if (!wanted.has(key(c.id, c.state_id))) errors.push(`多出了不需要的角色状态 ${c.id}/${c.state_id}`);
  if (new Set(got).size !== got.length) errors.push("角色×状态有重复的描述");
  for (const id of context.scope.scenes) if (!draft.scenes.some(s => s.id === id)) errors.push(`缺少场景 ${id} 的描述`);
  for (const s of draft.scenes) if (!context.scope.scenes.includes(s.id)) errors.push(`多出了不需要的场景 ${s.id}`);
  if (new Set(draft.scenes.map(s => s.id)).size !== draft.scenes.length) errors.push("场景有重复的描述");
  for (const item of [...draft.characters.map(c => ({ label: `${c.id}/${c.state_id}`, scope: c.scope })), ...draft.scenes.map(s => ({ label: s.id, scope: s.scope }))])
    if (CJK.test(item.scope)) errors.push(`${item.label} 的描述含中文，全部用英文写`);
  if (errors.length) return { usable: false, draft: null, issues, errors };

  // The producer's own identity check on every character description: no other character, no word of the other gender, the Bible's gender and state.
  const baselineSha = createHash("sha256").update(context.baselineBytes).digest("hex"), bible = structuredBibleOf(context.baselineBytes);
  const style = JSON.stringify((JSON.parse(new TextDecoder("utf-8").decode(context.baselineBytes)) as { production_bible: { visual_style: unknown } }).production_bible.visual_style);
  for (const entry of draft.characters) {
    const index = bible.characters.findIndex(c => c.name === entry.id), character = bible.characters[index];
    if (!character) { errors.push(`角色 ${entry.id} 不在定稿的设定里`); continue; }
    const task = { task_key: `image-${entry.id}-${entry.state_id}`, workflow_node: { params: { instance_overrides: { asset_scope: entry.scope } } }, workflow_sha256: baselineSha, style_contract: a1StyleContract(baselineSha),
      identity_contract: a1IdentityContract({ characterIndex: index, id: entry.id, gender: character.gender!, baselineSha256: baselineSha }), input_bindings: [],
      expected_outputs: [{ port: "image", mime: "image/png", role: "character", logical_id: entry.id, state_id: entry.state_id }] } as unknown as Task;
    try { buildA1CharacterIdentityPrompt(task, Buffer.from(context.baselineBytes), style); }
    catch (error) { errors.push(`${entry.id}/${entry.state_id} 的描述没有通过身份检查：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`); }
    if (OLD.test(entry.scope) && character.age_years! <= 24) issues.push(`${entry.id}/${entry.state_id} 的描述里有中老年的词，设定年龄是 ${character.age_years} 岁`);
  }
  for (const entry of draft.scenes) {
    const named = [...context.scope.characters.map(c => c.id), ...context.displayNames].find(name => name && entry.scope.includes(name));
    if (named) errors.push(`场景 ${entry.id} 的描述里写了人物（${named}），场景必须是空镜`);
    else if (PEOPLE.test(entry.scope)) issues.push(`场景 ${entry.id} 的描述里有人物的词，场景应是没有人的空镜`);
  }
  return errors.length ? { usable: false, draft: null, issues, errors } : { usable: true, draft, issues, errors };
}
