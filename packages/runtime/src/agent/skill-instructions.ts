import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve, sep, relative } from "node:path";
import { createHash } from "node:crypto";
import { PlatformError, CreativeSkill, SkillInstructionsInput, SkillInstructionsResponse, SkillExecutionSnapshot } from "@acp/contract";
import { getSkillOperationLinks } from "./skill-operations.ts";
import { selectSkillCompanions, type SkillLinkageContext } from "./skill-linkage.ts";
import { machineConfig } from '../config/machine.ts';
import { resolveSkillReference } from "../system/skill-reference-loader.ts";
import { assetForgeMode, ASSET_FORGE_REFERENCES } from "../assets/asset-forge-intent.ts";

export type SkillInstructionSource = { reference: string; sha256: string };
export type SkillInstructionContext = SkillLinkageContext & { h3_mode?: "base" | "ref2va"; h3_prompt_format?: "standard" | "natural_language" };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

export function freezeSkillExecution(skill: CreativeSkill, input: SkillInstructionsInput = {}): SkillExecutionSnapshot {
  const definition = CreativeSkill.parse(skill);
  const context = SkillInstructionsInput.parse(input);
  if (!definition.enabled || context.capability_id && !definition.capability_ids.includes(context.capability_id)) {
    throw new PlatformError("VALIDATION_FAILED", "Skill 已停用或未声明所选能力", "读取当前 Skill 配置后重新准备。", 400);
  }
  const loaded = loadSkillInstructions(definition, context.capability_id, context);
  const instructions = SkillInstructionsResponse.parse({ skill_id: definition.skill_id,
    definition_sha256: sha256(JSON.stringify(definition)), ...loaded, text_sha256: sha256(loaded.text) });
  const snapshot = { schema: "acp-skill-execution-v1" as const, definition, context, instructions, links: getSkillOperationLinks(definition) };
  return SkillExecutionSnapshot.parse({ ...snapshot, snapshot_sha256: sha256(canonical(snapshot)) });
}

/** Verify the saved bytes without reading mutable Skill files or current routing. */
export function verifySkillExecutionSnapshot(raw: unknown): SkillExecutionSnapshot {
  const value = SkillExecutionSnapshot.parse(raw);
  const { snapshot_sha256, ...body } = value;
  if (snapshot_sha256 !== sha256(canonical(body)) || value.instructions.definition_sha256 !== sha256(JSON.stringify(value.definition))
    || value.instructions.text_sha256 !== sha256(value.instructions.text)) {
    throw new PlatformError("GRAPH_CONFLICT", "Skill 执行快照校验失败", "保留历史快照并重新准备；不要用当前规范覆盖旧版本。", 409);
  }
  return value;
}

// Creative mechanisms are selected from the actual request, independently of
// workflow/backend routing. A mixed brief reads at most two focused references.
const t8Scenes = [
  { file: "product-proof.md", aliases: ["product_proof", "product_demo", "product_review", "ugc_review"], pattern: /产品测评|产品广告|功能证据递进|开箱|产品功能|使用证明|product\s*(?:review|demo|proof)|unbox/i },
  { file: "street-interaction.md", aliases: ["street_interaction", "street_interview"], pattern: /街访|街拍互动|街头采访|行走交流|street\s*(?:interview|interaction)/i },
  { file: "dialogue-pause.md", aliases: ["dialogue_pause", "dialogue_comedy", "two_turn_pause"], pattern: /对话喜剧|双轮停顿|无声反应|问答反差|two.turn.*pause/i },
  { file: "microexpression.md", aliases: ["microexpression", "micro_expression", "greeting"], pattern: /微表情|克制问候|表情回稳|micro.?expression/i },
  { file: "fixed-frame-construction.md", aliases: ["fixed_frame_construction", "fixed_frame_build"], pattern: /固定(?:机位|构图).*(?:制作|生长|搭建)|线稿.*成品|fixed.frame.*(?:construction|build)/i },
  { file: "asymmetric-action.md", aliases: ["asymmetric_action", "asymmetric_fight"], pattern: /非对称(?:动作|打斗)|速度.*蛮力|敏捷.*重型|闪避.*(?:重击|受力)|asymmetric.*(?:action|fight)/i },
  { file: "startle-to-truce.md", aliases: ["startle_to_truce", "gesture_deescalation"], pattern: /惊吓.*(?:和解|手势|降级)|透明边界.*对视|玻璃两侧.*对视|startle.*truce/i },
] as const;

export type T8CreativeScenario = {
  skill_id: string; title: string; titles: string[]; description: string; summary: string; tags: string[];
  reference: string; curated_reference?: string | null;
};
function readT8Catalog(skillsRoot: string): { content: string; scenarios: T8CreativeScenario[] } {
  const t8Root = resolve(skillsRoot, "h3-prompt-writing/references/t8");
  const file = resolve(t8Root, "catalog-index.json");
  if (!existsSync(file) || !realpathSync(file).startsWith(realpathSync(skillsRoot) + sep)) throw new PlatformError("VALIDATION_FAILED", "T8 索引路径不存在或超出技能目录", "修复索引路径。", 400);
  const content = readFileSync(file, "utf8");
  if (content.length > 2_000_000) throw new PlatformError("VALIDATION_FAILED", "T8 元数据索引超过加载上限", "保持索引只包含检索元数据。", 400);
  const index = JSON.parse(content) as { scenarios: T8CreativeScenario[]; scenario_count: number };
  if (!Array.isArray(index.scenarios) || index.scenarios.length !== index.scenario_count) throw new PlatformError("VALIDATION_FAILED", "T8 场景索引损坏", "核对固定来源及索引哈希。", 400);
  return { content, scenarios: index.scenarios };
}
const normalizeSearch = (value: string): string => value.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, "");
const searchStopWords = new Set(["h3", "minimax", "seedance", "video", "videos", "prompt", "prompts", "skill", "create", "original", "using", "for", "the", "and", "with", "only", "when", "user", "wants", "this", "new", "subjects", "surfaces", "scene"]);

/** Search metadata only; source documents are never bulk-added to model context. */
export function searchT8CreativeScenarios(context: SkillInstructionContext, catalog?: T8CreativeScenario[]): Array<T8CreativeScenario & { score: number }> {
  const scenarios = catalog ?? readT8Catalog(machineConfig().skillsDir).scenarios;
  const userText = `${context.scene ?? ""} ${context.user_text ?? ""}`;
  const query = normalizeSearch(userText);
  if (!query) return [];
  const explicit = normalizeSearch(context.scene ?? "");
  const english = [...new Set((userText.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((term) => !searchStopWords.has(term)))];
  const chinese = [...new Set((userText.match(/[\u3400-\u9fff]{2,}/g) ?? []).flatMap((part) => Array.from({ length: part.length - 1 }, (_, index) => part.slice(index, index + 2))))];
  return scenarios.map((scenario) => {
    const id = normalizeSearch(scenario.skill_id);
    const titles = [scenario.title, ...scenario.titles].join(" ");
    const title = normalizeSearch(titles);
    const summary = normalizeSearch(scenario.summary);
    let score = explicit === id || id.length >= 12 && query.includes(id) ? 1000 : 0;
    if ([scenario.title, ...scenario.titles].some((text) => normalizeSearch(text).length >= 4 && query.includes(normalizeSearch(text)))) score = Math.max(score, 750);
    const known = t8Scenes.find((scene) => scene.file === scenario.curated_reference);
    if (known?.aliases.some((alias) => normalizeSearch(alias) === explicit)) score = Math.max(score, 1000);
    else if (known?.pattern.test(userText)) score = Math.max(score, 300);
    if (scenario.tags.some((tag) => normalizeSearch(tag) === explicit || normalizeSearch(tag) === query)) score = Math.max(score, 350);
    let lexical = chinese.filter((term) => title.includes(term)).length * 5 + chinese.filter((term) => summary.includes(term)).length;
    const idWords = scenario.skill_id.split("-");
    const tags = scenario.tags.map((tag) => tag.toLowerCase());
    for (const term of english) {
      if (idWords.includes(term)) lexical += 6;
      if (tags.includes(term)) lexical += 4;
      if (scenario.description.toLowerCase().includes(term) || scenario.summary.toLowerCase().includes(term)) lexical += 1;
    }
    score = Math.max(score, lexical);
    return { ...scenario, reference: scenario.curated_reference ?? scenario.reference, score };
  }).filter((scenario) => scenario.score >= 12)
    .sort((left, right) => right.score - left.score || Number(Boolean(right.curated_reference)) - Number(Boolean(left.curated_reference)) || left.skill_id.localeCompare(right.skill_id))
    .slice(0, 2);
}

/** Load the declared local entrypoint and only the references relevant to this request. */
export function loadSkillInstructions(skill: CreativeSkill, capabilityId?: string, context: SkillInstructionContext = {}): { text: string; sources: SkillInstructionSource[] } {
  if (!skill.source_ref) return { text: skill.prompt_template, sources: [] };
  const { repoRoot, skillsDir: skillsRoot } = machineConfig();
  const t8Root = resolve(skillsRoot, "h3-prompt-writing/references/t8");
  const reference = skill.source_ref.replaceAll('\\', '/');
  if (process.env.ACP_SKILLS_DIR?.trim() && (!existsSync(skillsRoot) || !statSync(skillsRoot).isDirectory())) {
    throw new PlatformError("VALIDATION_FAILED", `自定义技能目录不存在或不是目录：${skillsRoot}`, "修正 ACP_SKILLS_DIR 或移除该配置。", 400);
  }
  if (!existsSync(skillsRoot)) {
    if (skill.prompt_template.trim()) return { text: skill.prompt_template, sources: [] };
    if (reference.startsWith('.agents/skills/')) {
      const resolved = resolveSkillReference(reference.slice('.agents/skills/'.length), { repoRoot });
      return { text: resolved.text, sources: [{ reference: resolved.reference, sha256: resolved.sha256 }] };
    }
    throw new PlatformError("VALIDATION_FAILED", "Skill 文档不存在或项目技能目录缺失", "配置 ACP_SKILLS_DIR 或选择内置默认规范。", 400);
  }
  const source = reference.startsWith('.agents/skills/') ? resolve(skillsRoot, reference.slice('.agents/skills/'.length)) : resolve(repoRoot, reference);
  const allowed = realpathSync(skillsRoot) + sep;
  if (!existsSync(source) || !realpathSync(source).startsWith(allowed)) {
    throw new PlatformError("VALIDATION_FAILED", "Skill 文档不存在或超出项目技能目录", "选择 .agents/skills 下已维护的 Skill 文档。", 400);
  }
  const sources: SkillInstructionSource[] = [];
  const read = (file: string) => {
    if (!existsSync(file) || !realpathSync(file).startsWith(allowed)) throw new PlatformError("VALIDATION_FAILED", "Skill 引用文档不存在或超出技能目录", "修复 Skill 引用路径。", 400);
    const content = readFileSync(file, "utf8");
    if (content.length > 60_000) throw new PlatformError("VALIDATION_FAILED", "Skill 单份文档超过加载上限", "将模式说明拆为按需引用。", 400);
    sources.push({ reference: '.agents/skills/' + relative(skillsRoot, file).replaceAll("\\", "/"), sha256: createHash("sha256").update(content).digest("hex") });
    return content.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, "").trim();
  };
  const entry = read(source);
  const sections = [entry];
  // A custom copy of a built-in (copy_of) keeps the documents and companions of the built-in it came from.
  const base = skill.copy_of ?? skill.skill_id;
  if (base === "asset-forge") {
    const mode = assetForgeMode(context.user_text ?? "");
    sections.push(read(resolve(dirname(source), ASSET_FORGE_REFERENCES[mode])));
    if (["casting", "scene", "combination"].includes(mode)) sections.push(read(resolve(dirname(source), "references/asset-cli.md")));
  }
  if (base === "human-presence") {
    sections.push(read(resolve(dirname(source), "references/gates.md")));
    sections.push(read(resolve(dirname(source), "references/linkage.md")));
  }
  for (const companion of selectSkillCompanions(base, capabilityId, context)) {
    const companionRoot = resolve(skillsRoot, companion);
    sections.push(`[人物提示词辅助规范：不更改主 Skill 的模型/工作流，不自动执行媒体；自然化后转译并检查最终版本]\n${read(resolve(companionRoot, "SKILL.md"))}`);
    sections.push(read(resolve(companionRoot, "references/gates.md")));
  }
  if (base === "reference-video-remix") sections.push(read(resolve(dirname(source), "references/contract.md")));
  if (base === "mv-storyboard-director") {
    sections.push(read(resolve(skillsRoot, "make-mv/references/scope-and-quality.md")));
    sections.push(read(resolve(dirname(source), "references/direction.md")));
    sections.push(read(resolve(dirname(source), "references/handoff.md")));
  }
  if (base === "image-edit-forge") {
    // Qwen Image 2.1 only edits (user 2026-11-07): a text-to-image request reads the Krea 2 guide of comfy-studio instead.
    if (capabilityId?.includes("text_to_image")) sections.push(read(resolve(skillsRoot, "comfy-studio/references/krea2-camera-guide.md")));
    else sections.push(read(resolve(dirname(source), "references", capabilityId?.includes("character") ? "character-design-sheet.md" : "image-edit.md")));
  }
  const h3Request = base === "h3-prompt-writing" && (!capabilityId || capabilityId.startsWith("video."))
    || base === "comfy-drama-studio" && capabilityId === "video.reference_to_video";
  if (h3Request) {
    const h3Root = resolve(skillsRoot, "h3-prompt-writing");
    if (base !== "h3-prompt-writing") sections.push(read(resolve(h3Root, "SKILL.md")));
    const mode = context.h3_mode ?? (/\bRef2VA\b/i.test(context.user_text ?? "") ? "ref2va"
      : /\b(?:Base|T2VA|I2VA|FL2VA|L2VA)\b/i.test(context.user_text ?? "") ? "base" : undefined);
    const requestText = context.user_text ?? "";
    const natural = context.h3_prompt_format === "natural_language"
      || context.h3_prompt_format === undefined
        && !/(?:不要|不用|不采用|不使用)[^。\n]{0,10}(?:自然语言|自然段)/.test(requestText)
        && /(?:用|使用|采用|改成|改为|以|按|改用)[^。\n]{0,18}(?:中文自然语言|自然语言|自然段)|natural[_ -]language/i.test(requestText);
    sections.push(read(resolve(h3Root, "references/format", natural ? "natural-language.md" : mode === "ref2va" ? "ref-en.txt" : mode === "base" ? "base-en.txt" : "headers-and-templates.md")));
    sections.push(read(resolve(h3Root, "references/t8/creative-dna-guide.md")));
    const catalog = readT8Catalog(skillsRoot);
    sources.push({ reference: '.agents/skills/' + relative(skillsRoot, resolve(t8Root, "catalog-index.json")).replaceAll("\\", "/"), sha256: createHash("sha256").update(catalog.content).digest("hex") });
    for (const scene of searchT8CreativeScenarios(context, catalog.scenarios)) sections.push(read(resolve(t8Root, scene.reference)));
  }
  return { text: sections.join("\n\n"), sources };
}
