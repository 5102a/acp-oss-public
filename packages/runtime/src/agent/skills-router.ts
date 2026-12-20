import { assetForgeMode } from "../assets/asset-forge-intent.ts";
import {
  DEFAULT_SKILLS,
  ChannelPlatform as ChannelPlatformSchema,
  PublishTransport,
  resolveSkillWorkflowRoute,
  type SkillRouteContext,
  resolveWorkflowExecutionBindings,
  type CreativeSkill,
  type DistributionAssetSpec,
  type ChannelPlatform,
  type PublishOptions,
  type SkillExecutionSnapshot,
  QWEN_T2I_DEPRECATED_REASON,
} from "@acp/contract";
import { DramaH3Engine, AssetForgeEngine } from "@acp/adapter-agent-omp";
import { MultiPlatformPublisher } from "@acp/adapter-publisher";
import { planSingingSkill } from "../features/video/recipes/singing-skill.ts";
import type { Store } from "../db.ts";
import { DistributionManager } from "../distribution/distribution-manager.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { mediaInfo, mimeExtension } from "../execution/deterministic-tools.ts";
import { freezeSkillExecution, type SkillInstructionSource } from "./skill-instructions.ts";

export interface SkillRunResult {
  block: string;
  slice?: unknown;
  sources?: SkillInstructionSource[];
  route?: ReturnType<typeof resolveSkillWorkflowRoute>;
  execution?: ReturnType<typeof resolveWorkflowExecutionBindings>;
  snapshot?: SkillExecutionSnapshot;
}

export type DetectedSkill = CreativeSkill & { entry: string };

export type DanceExecutorFn = (params: {
  ref: string;
  char: string;
  scene?: string;
  dur?: number;
  raw?: Record<string, string>;
}) => Promise<any> | any;

export type DanceExecutor = DanceExecutorFn | {
  execute(input: any): Promise<any>;
};

export type PublisherExecutor = MultiPlatformPublisher | {
  publishMatrix(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    platforms: ChannelPlatform[],
    options?: any,
  ): Promise<any>;
};

export interface SkillRouterOptions {
  drama?: typeof DramaH3Engine | { planShots(prompt: string): any };
  forge?: typeof AssetForgeEngine | { generateWardrobeSpec(prompt: string): any; generateHairstyleSpec(prompt: string): any };
  danceExecutor?: DanceExecutor;
  publisher?: PublisherExecutor;
  skills?: CreativeSkill[];
  store?: Store;
  materialReader?: (materialId: string) => { bytes: Buffer; mime: string };
}

export interface SkillRouter {
  detect(text: string): DetectedSkill | null;
  run(entry: string, rest: string, context?: Partial<SkillRouteContext>, beforeExecution?: (snapshot: SkillExecutionSnapshot) => void | Promise<void>): Promise<SkillRunResult>;
}

/**
 * Parses raw text to extract slash command name and trailing arguments.
 * Supports /cmd [arguments] on line start or with leading whitespaces.
 */
export function parseSlashCommand(text: string): { cmd: string; rest: string } | null {
  const rawText = text.trimStart();
  const slashMatch = rawText.match(/^\/([^\s]+)(?:[\s\n]+([\s\S]*))?$/);
  if (!slashMatch) return null;
  return {
    cmd: slashMatch[1] ?? "",
    rest: (slashMatch[2] ?? "").trim(),
  };
}

const KEY_VALUE_WHITESPACE = /\s/;

function isKeyValueKeyChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 95 || code === 45 || (code >= 0x4e00 && code <= 0x9fa5);
}

function isKeyValueWhitespace(ch: string): boolean {
  return KEY_VALUE_WHITESPACE.test(ch);
}

/**
 * Linear scan for the `key\s*=\s*value` grammar: a maximal key run
 * ([a-zA-Z_0-9\u4e00-\u9fa5-]) followed by `=`, then a quoted string or a
 * non-whitespace token. Reports non-overlapping matches left to right.
 */
function scanKeyValuePairs(text: string, onMatch: (key: string, value: string, start: number, end: number) => void): void {
  const length = text.length;
  let index = 0;
  while (index < length) {
    if (!isKeyValueKeyChar(text.charCodeAt(index))) {
      index++;
      continue;
    }
    const start = index;
    while (index < length && isKeyValueKeyChar(text.charCodeAt(index))) index++;
    const key = text.slice(start, index);
    let cursor = index;
    while (cursor < length && isKeyValueWhitespace(text[cursor]!)) cursor++;
    if (text[cursor] !== "=") continue;
    cursor++;
    while (cursor < length && isKeyValueWhitespace(text[cursor]!)) cursor++;
    if (cursor >= length) continue;
    const quote = text[cursor];
    let value: string;
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, cursor + 1);
      if (close >= 0) {
        value = text.slice(cursor + 1, close);
        cursor = close + 1;
      } else {
        let end = cursor;
        while (end < length && !isKeyValueWhitespace(text[end]!)) end++;
        value = text.slice(cursor, end);
        cursor = end;
      }
    } else {
      let end = cursor;
      while (end < length && !isKeyValueWhitespace(text[end]!)) end++;
      value = text.slice(cursor, end);
      cursor = end;
    }
    onMatch(key.toLowerCase(), value, start, cursor);
    index = cursor;
  }
}

/** Removes every key=value assignment in linear time, preserving the rest of the text verbatim. */
export function stripKeyValuePairs(text: string): string {
  const parts: string[] = [];
  let last = 0;
  scanKeyValuePairs(text, (_key, _value, start, end) => {
    parts.push(text.slice(last, start));
    last = end;
  });
  return parts.length === 0 ? text : parts.join("") + text.slice(last);
}

/**
 * Parses key=value pairs from command argument string.
 * Supports quoted strings (double or single quotes) and unquoted tokens.
 */
export function parseKeyValuePairs(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  scanKeyValuePairs(text, (key, value) => { result[key] = value; });
  return result;
}

function expandReplacementString(replacement: string, source: string, matchStart: number, matchEnd: number): string {
  if (!replacement.includes("$")) return replacement;
  return replacement.replace(/\$([$&`'])/g, (_match, token: string) => token === "$" ? "$"
    : token === "&" ? source.slice(matchStart, matchEnd)
    : token === "`" ? source.slice(0, matchStart)
    : source.slice(matchEnd));
}

/** Replaces the first non-empty `[编辑指令:...]` placeholder in linear time. */
export function replaceEditInstructionSlot(template: string, replacement: string): string {
  const marker = "[编辑指令:";
  let from = 0;
  while (from <= template.length) {
    const start = template.indexOf(marker, from);
    if (start < 0) return template;
    const contentStart = start + marker.length;
    const close = template.indexOf("]", contentStart);
    if (close > contentStart) {
      const matchedText = expandReplacementString(replacement, template, start, close + 1);
      return template.slice(0, start) + matchedText + template.slice(close + 1);
    }
    if (close < 0) return template;
    from = contentStart;
  }
  return template;
}

/**
 * Formats structured slice as [技能输出] block, truncated to 15 lines maximum.
 */
export function formatSkillBlock(slice: unknown): string {
  if (typeof slice === "string") return `[技能输出]\n${slice}`;
  const jsonStr = JSON.stringify(slice, null, 2);
  const lines = jsonStr.split("\n");
  const truncated = lines.length > 15 ? lines.slice(0, 15).join("\n") : jsonStr;
  return `[技能输出]\n${truncated}`;
}

function extractMediaFromText(text: string, parsedKv: Record<string, string>): string {
  if (parsedKv.media) return parsedKv.media;
  const stripped = stripKeyValuePairs(text)
    .replace(/(?:^|\s)确认(?:发布)?(?=\s|$)/g, "")
    .trim();
  return stripped || "pending_media";
}

function getDefaultPublisher(): MultiPlatformPublisher {
  return new MultiPlatformPublisher();
}

async function validatePublicationMaterial(material: { bytes: Buffer; mime: string }, cover = false): Promise<void> {
  if (!material.bytes.length || (cover ? !material.mime.startsWith("image/") : !material.mime.startsWith("video/") && !material.mime.startsWith("image/"))) throw new Error(cover ? "封面不是实际图片素材" : "分发素材缺少真实图片或视频文件");
  const bytes = material.bytes;
  const valid = material.mime === "video/mp4" ? bytes.subarray(4, 8).toString("ascii") === "ftyp"
    : material.mime === "image/jpeg" ? bytes[0] === 255 && bytes[1] === 216
    : material.mime === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) : true;
  if (!valid) throw new Error("分发素材真实内容与声明格式不符；未尝试上传");
  const dir = mkdtempSync(join(tmpdir(), "acp-skill-publish-probe-"));
  try {
    const path = join(dir, `input${mimeExtension(material.mime)}`);
    writeFileSync(path, bytes);
    const probe = await mediaInfo(path);
    if (probe.width < 1 || probe.height < 1 || (material.mime.startsWith("video/") && probe.duration <= 0)) throw new Error("分发素材无法解码出有效图片或视频；未尝试上传");
  } finally {
    const target = resolve(dir);
    if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith("acp-skill-publish-probe-")) throw new Error("媒体预检临时目录归属不匹配");
    rmSync(target, { recursive: true, force: true });
  }
}

/**
 * Factory creating an injectable SkillRouter.
 * Routes slash commands:
 * - drama-h3: plans shots structure
 * - asset-forge: generates wardrobe and hairstyle specs
 * - dance-motion: executes dance transfer if ref+char present, else degrades with missing params
 * - publisher: dry-run by default; requires explicit "确认" token to execute matrix publication
 */
export function createSkillRouter(options?: SkillRouterOptions): SkillRouter {
  const dramaEngine = options?.drama ?? DramaH3Engine;
  const forgeEngine = options?.forge ?? AssetForgeEngine;
  const danceExec = options?.danceExecutor;
  const publisher = options?.publisher ?? getDefaultPublisher();
  const distribution = publisher instanceof MultiPlatformPublisher ? new DistributionManager({ store: options?.store, publisher }) : undefined;

  return {
    detect(text: string): DetectedSkill | null {
      const parsed = parseSlashCommand(text);
      if (!parsed) return null;
      const cmd = parsed.cmd;
      const cmdLower = cmd.toLowerCase();
      let skillsList: CreativeSkill[] = options?.skills ?? [];
      if (skillsList.length === 0 && options?.store) {
        try {
          skillsList = options.store.listSkills();
        } catch {
          skillsList = DEFAULT_SKILLS;
        }
      }
      if (skillsList.length === 0) {
        skillsList = DEFAULT_SKILLS;
      }

      const matches = (s: CreativeSkill) => {
        if (!s.enabled) return false;
        if (s.slash_cmd === cmd || s.slash_cmd.toLowerCase() === cmdLower) return true;
        if (s.skill_id === cmd || s.skill_id.toLowerCase() === cmdLower) return true;
        if (Array.isArray(s.slash_aliases) && s.slash_aliases.some((a) => a === cmd || a.toLowerCase() === cmdLower)) return true;
        if (s.skill_id === "comfy-drama-studio" && (cmd === "drama-h3" || cmd === "漫剧")) return true;
        if (s.skill_id === "dance-motion-transfer" && (cmd === "dance-motion" || cmd === "舞蹈迁移")) return true;
        if (s.skill_id === "social-publisher" && (cmd === "publisher" || cmd === "矩阵分发")) return true;
        return false;
      };
      const matched = skillsList.find(matches);
      if (!matched) return null;

      // An enabled custom copy (docs/product-spec.md 7.6) answers in place of the built-in it was copied from; the built-in stays as it is.
      const copy = matched.is_builtin ? skillsList.find((s) => s.copy_of === matched.skill_id && matches(s)) : undefined;
      if (copy) return { ...copy, entry: copy.skill_id };

      let entry = matched.skill_id;
      if (matched.skill_id === "comfy-drama-studio") entry = "drama-h3";
      else if (matched.skill_id === "dance-motion-transfer") entry = "dance-motion";
      else if (matched.skill_id === "social-publisher") entry = "publisher";

      return {
        ...matched,
        entry,
      };
    },

    async run(entry: string, rest: string, context?: Partial<SkillRouteContext>, beforeExecution?: (snapshot: SkillExecutionSnapshot) => void | Promise<void>): Promise<SkillRunResult> {
      const aliases: Record<string, string> = { "drama-h3": "comfy-drama-studio", "dance-motion": "dance-motion-transfer", publisher: "social-publisher",
        image_edit: "image-edit-forge", "image-edit": "image-edit-forge", 改图: "image-edit-forge", text_to_image: "krea2-image-gen", 生图: "krea2-image-gen", H3: "h3-prompt-writing", 去AI腔: "humanizer" };
      const skillId = aliases[entry] ?? entry;
      const catalog = options?.skills?.length ? options.skills : options?.store?.listSkills() ?? DEFAULT_SKILLS;
      const skill = catalog.find(candidate => candidate.skill_id === skillId);
      if (!skill?.enabled) return { block: "" };
      const kv = parseKeyValuePairs(rest);
      // A custom copy behaves as the built-in it was copied from; its own text and settings are what is used.
      const baseId = skill.copy_of ?? skillId;
      const inferredCapability = baseId === "image-edit-forge"
        ? kv.capability_id || (kv.task_type === "text_to_image" ? "image.text_to_image" : /扩图/.test(rest) ? "outpaint" : /局部|遮罩/.test(rest) ? "high_res_local_edit" : "regular_edit")
        : baseId === "music-generation"
          ? kv.capability_id || (/重新编曲|重编曲|改编|\bcover\b|\bremix\b/i.test(rest) ? "audio.music_cover" : "audio.music")
          : skill?.capability_ids[0];
      const capabilityId = context?.capability_id ?? inferredCapability;
      const snapshot = skill ? freezeSkillExecution(skill, {
        capability_id: capabilityId, scene: context?.scene ?? kv.scene, user_text: rest,
        human_presence: kv.human_presence === "true" ? true : kv.human_presence === "false" ? false : undefined,
        disabled_skill_ids: [...catalog.filter(candidate => !candidate.enabled).map(candidate => candidate.skill_id),
          ...(!catalog.some(candidate => candidate.skill_id === "human-presence" && candidate.enabled) ? ["human-presence"] : [])],
        h3_mode: kv.h3_mode === "base" || kv.h3_mode === "ref2va" ? kv.h3_mode : undefined,
      }) : undefined;
      // Persist before any legacy executor or model can observe the request.
      if (snapshot && beforeExecution) await beforeExecution(structuredClone(snapshot));
      try {
        let slice: unknown;
        const ownSkill = skill;

        switch (skill.copy_of ?? entry) {
          case "digital-human-singing": {
            slice = await planSingingSkill(parseKeyValuePairs(rest), options?.materialReader);
            break;
          }
          case "image-edit-forge":
          case "image_edit":
          case "改图":
          case "image-edit": {
            const kv = parseKeyValuePairs(rest);
            let editScene = kv.edit_scene || kv.scene || "";
            if (!editScene) {
              if (rest.includes("换头")) editScene = "head_swap";
              else if (rest.includes("换身") || rest.includes("换装") || rest.includes("服装")) editScene = "outfit_swap";
              else if (rest.includes("多图") || rest.includes("参考")) editScene = "multi_ref";
              else if (rest.includes("背景") || rest.includes("改背景")) editScene = "background";
              else editScene = "instruct";
            }
            let skillsList: CreativeSkill[] = options?.skills ?? [];
            if (skillsList.length === 0 && options?.store) {
              try {
                skillsList = options.store.listSkills();
              } catch {
                skillsList = DEFAULT_SKILLS;
              }
            }
            if (skillsList.length === 0) {
              skillsList = DEFAULT_SKILLS;
            }
            const skill = (ownSkill.copy_of ? ownSkill : undefined) ?? skillsList.find((s) => s.skill_id === "image-edit-forge") ?? DEFAULT_SKILLS.find((s) => s.skill_id === "image-edit-forge");
            const defaultWfs = skill?.default_workflow_ids ?? {};
            const workflowId = defaultWfs[editScene] ?? defaultWfs["default"] ?? "qwen_edit_basic";
            const promptTemplate = skill?.prompt_template ?? "保持原图主体特征不变，[编辑指令: 更换服装/替换背景/姿态微调]，注重边缘融合与光影一致性。";
            const userPrompt = kv.prompt || stripKeyValuePairs(rest).trim();
            if (context?.capability_id === "image.text_to_image" || kv.task_type === "text_to_image") {
              // Qwen Image 2.1 only edits (user 2026-11-07): text-to-image through this Skill is Krea 2, whatever workflow the route preview picks.
              slice = { skill_id: "image-edit-forge", task_type: "text_to_image", model: "krea2", compiled_prompt: userPrompt, instruction: userPrompt };
              break;
            }
            const compiledPrompt = userPrompt ? replaceEditInstructionSlot(promptTemplate, userPrompt) : promptTemplate;

            slice = {
              skill_id: "image-edit-forge",
              edit_scene: editScene,
              workflow_id: workflowId,
              model: "qwen-2.1",
              compiled_prompt: compiledPrompt,
              prompt_template: promptTemplate,
              instruction: userPrompt || undefined,
            };
            break;
          }

          case "krea2-image-gen":
          case "text_to_image":
          case "生图": {
            const kv = parseKeyValuePairs(rest);
            const userPrompt = kv.prompt || stripKeyValuePairs(rest).trim();
            // Text-to-image is Krea 2 only: Qwen Image 2.1 only edits (user 2026-11-07). A request that names Qwen is told so and gets Krea.
            const askedQwen = kv.workflow_id === "qwen_t2i" || kv.model === "qwen-2.1" || kv.model === "qwen";
            slice = {
              skill_id: "krea2-image-gen",
              task_type: "text_to_image",
              workflow_id: "krea2_turbo_t2i_i2i",
              model: "krea2",
              compiled_prompt: userPrompt || "主体: 模特棚拍\n构图与景别: 特写\n光影与氛围: 自然光\n画质与材质: 8k, 超精细细节",
              ...(askedQwen ? { note: QWEN_T2I_DEPRECATED_REASON } : {}),
            };
            break;
          }

          case "h3-prompt-writing":
          case "H3": {
            const kv = parseKeyValuePairs(rest);
            const userPrompt = kv.prompt || stripKeyValuePairs(rest).trim();
            slice = {
              skill_id: "h3-prompt-writing",
              compiled_prompt: userPrompt || "MiniMax H3 音画同生视频提示词",
            };
            break;
          }

          case "humanizer":
          case "去AI腔": {
            slice = {
              skill_id: "humanizer",
              input_text: rest,
              suggestion: "已去除公式化套话与翻译腔，保持人情味表达",
            };
            break;
          }

          case "comfy-drama-studio":
          case "drama-h3": {
            const plan = dramaEngine.planShots(rest || "剧目分镜规划");
            slice = {
              title: plan.title,
              total_duration: plan.totalDurationSeconds,
              shots_count: plan.shots.length,
              shots: plan.shots.map((s: any) => ({
                shot: s.shotNumber,
                summary: s.visualSummary,
                camera: `${s.camera.movement} (${s.camera.scale})`,
              })),
            };
            break;
          }

          case "asset-forge": {
            const mode = assetForgeMode(rest);
            if (["casting", "scene", "combination", "assembly"].includes(mode)) {
              slice = { skill_id: "asset-forge", mode, status: "planning_only", instruction: rest,
                cli_entry: "acp asset-forge", generation_submitted: false,
                next_skill: mode === "assembly" ? "image-edit-forge" : null };
              break;
            }
            const wardrobeSpec = forgeEngine.generateWardrobeSpec(rest || "标准服装");
            const hairstyleSpec = forgeEngine.generateHairstyleSpec(rest || "标准发型");
            slice = {
              wardrobe: {
                name: wardrobeSpec.name,
                category: wardrobeSpec.category,
                silhouette: wardrobeSpec.silhouetteAndCut?.[0],
              },
              hairstyle: {
                name: hairstyleSpec.name,
                category: hairstyleSpec.category,
                hairColor: hairstyleSpec.hairColor,
              },
            };
            break;
          }

          case "dance-motion-transfer":
          case "dance-motion": {
            const kv = parseKeyValuePairs(rest);
            const missing: string[] = [];
            if (!kv.ref) missing.push("ref");
            if (!kv.char) missing.push("char");

            if (missing.length > 0) {
              slice = {
                status: "degraded",
                missing,
                example: "/舞蹈迁移 ref=... char=... dur=10",
              };
            } else {
              const durNum = kv.dur ? parseFloat(kv.dur) : undefined;
              let execRes: any;
              if (typeof danceExec === "function") {
                execRes = await danceExec({
                  ref: kv.ref ?? "",
                  char: kv.char ?? "",
                  scene: kv.scene,
                  dur: durNum,
                  raw: kv,
                });
              } else if (danceExec && typeof (danceExec as any).execute === "function") {
                execRes = await (danceExec as any).execute({
                  project_id: kv.project_id || "proj_dance_motion",
                  title: kv.title || "舞蹈动作迁移",
                  source_video_material_id: kv.ref,
                  first_frame_material_id: kv.char,
                  character_material_id: kv.char,
                  scene_material_id: kv.scene,
                  profile: kv.profile || "dance-v7",
                });
              } else {
                throw new Error("动作迁移尚未连接当前 Runtime 的受控执行入口；未创建任务或打开其他数据库");
              }

              if (!execRes?.delivery_material_id) {
                throw new Error("Dance executor did not return a Delivery material; no delivery was created.");
              }

              slice = {
                status: "executed",
                delivery_material_id: execRes.delivery_material_id,
                segment_count: execRes?.segment_count ?? 1,
                profile_used: execRes?.profile_used ?? "dance-v7",
              };
            }
            break;
          }

          case "social-publisher":
          case "publisher": {
            const kv = parseKeyValuePairs(rest);
            // Confirmation is a standalone command token, never a title, quoted
            // parameter, negation such as "未确认", or an arbitrary substring.
            const commandText = stripKeyValuePairs(rest);
            const hasConfirm = /(?:^|\s)确认(?:发布)?(?=\s|$)/.test(commandText);
            const media = extractMediaFromText(rest, kv);
            const rawPlatforms = kv.platforms;
            const platforms = rawPlatforms
              ? rawPlatforms
                  .split(",")
                  .map((p) => p.trim())
                  .filter(Boolean)
              : ["douyin", "kuaishou", "xiaohongshu"];

            if (!hasConfirm) {
              slice = {
                mode: "dry-run",
                media,
                platforms,
                hint: "回复「/矩阵分发 确认 …」执行",
              };
            } else {
              const spec: DistributionAssetSpec = {
                delivery_id: media,
                title: kv.title || "矩阵分发短片",
                description: kv.description,
                tags: (kv.tags ?? "").split(/[,，\s]+/).filter(Boolean),
                cover_image_id: kv.cover_image_id || undefined,
              };
              let results: Array<{ platform: string; ok: boolean; detail: string }> = [];
              let distributionRunId: string | undefined;
              let pubRes: any;
              try {
                const targets = platforms.map((platform) => ChannelPlatformSchema.parse(platform));
                if (!targets.length || targets.includes("mock")) throw new Error("请选择真实发布平台，不能使用 Mock 分发");
                if (new Set(targets).size !== targets.length) throw new Error("目标发布平台不能重复");
                const transport = PublishTransport.parse(kv.transport || kv.publish_transport || (kv.mode === "browser_automation" ? "browser_automation" : "official_api"));
                if (kv.mode && !["draft", "draft_only", "publish", "direct_api", "browser_automation"].includes(kv.mode)) throw new Error("不支持的发布模式");
                if ((kv.mode === "browser_automation" && transport !== "browser_automation") || (kv.mode === "direct_api" && transport !== "official_api")) throw new Error("发布模式与接入方式不一致；未尝试上传");
                // A slash command comes from an agent session, never from the user's credential: it only prepares drafts.
                // Formal publication goes through `distribution start` with the target Runtime human credential.
                if (kv.mode && kv.mode !== "draft" && kv.mode !== "draft_only") throw new Error("正式发布须由用户本人以真实人工凭据经 distribution start 发起；斜杠命令只准备草稿，未尝试上传");
                const mode = "draft_only";
                const publishOptions: PublishOptions = { mode, transport, confirm_publish: false, account_id: kv.account_id };
                if (options?.materialReader) {
                  if (!distribution || !options.store) throw new Error("真实分发需要持久存储及平台发布管理器");
                  const material = options.materialReader(media);
                  await validatePublicationMaterial(material);
                  const platformSpecs = kv.platform_specs ? JSON.parse(kv.platform_specs) : undefined;
                  const platformOptions: Partial<Record<ChannelPlatform, PublishOptions>> = {};
                  for (const platform of targets) {
                    const coverId = platformSpecs?.[platform]?.cover_image_id || spec.cover_image_id;
                    if (coverId) {
                      const cover = options.materialReader(String(coverId));
                      await validatePublicationMaterial(cover, true);
                      platformOptions[platform] = { cover_bytes: new Uint8Array(cover.bytes), cover_mime_type: cover.mime };
                    }
                  }
                  pubRes = await distribution.startDistributionRun({ ...spec, platforms: targets, media_bytes: new Uint8Array(material.bytes),
                    platform_specs: platformSpecs, platform_options: platformOptions, retry_of: kv.retry_distribution_run_id || kv.retry_of,
                    options: { ...publishOptions, media_mime_type: material.mime } });
                } else if (options?.publisher && !(options.publisher instanceof MultiPlatformPublisher)) {
                  // Explicit protocol fixtures may run without a byte reader. This
                  // injection boundary never selects the production publisher.
                  pubRes = await publisher.publishMatrix(spec, new Uint8Array(0), targets, publishOptions);
                } else throw new Error("真实素材读取器未接入；未尝试上传或发布");
                distributionRunId = pubRes?.distribution_run_id;
              } catch (error) {
                results = platforms.map((platform) => ({ platform, ok: false, detail: error instanceof Error ? error.message : String(error) }));
              }
              if (Array.isArray((pubRes as any)?.results)) {
                results = (pubRes as any).results;
              } else if (Array.isArray((pubRes as any)?.receipts)) {
                results = (pubRes as any).receipts.map((r: any) => ({
                  platform: r.platform,
                  ok:
                    r.status === "published" ||
                    r.status === "draft" ||
                    r.status === "uploaded" ||
                    r.status === "succeeded" ||
                    r.ok === true,
                  detail:
                    r.status === "failed"
                      ? (r.error ?? "发布失败")
                      : (r.work_id ?? r.detail ?? r.status ?? "已发布"),
                }));
              } else if (Array.isArray(pubRes)) {
                results = pubRes;
              }

              // Receipts are the payload: one line per platform keeps every
              // receipt visible inside the 15-line summary budget.
              const resultsLines = results
                .map((r) => `    ${JSON.stringify(r)}`)
                .join(",\n");
              const mode = !results.length || results.every((r) => !r.ok) ? "failed" : results.some((r) => !r.ok) ? "partially_failed" : "executed";
              slice = `{\n  "mode": ${JSON.stringify(mode)},\n  "media": ${JSON.stringify(media)},${distributionRunId ? `\n  "distribution_run_id": ${JSON.stringify(distributionRunId)},` : ""}\n  "results": [\n${resultsLines}\n  ]\n}`;
            }
            break;
          }

          default:
            if (!skill) return { block: "" };
            slice = { skill_id: skill.skill_id, instruction: rest, prompt_template: skill.prompt_template };
            break;
        }

        if (slice !== undefined) {
          const planningOnly = ["reference-video-remix", "mv-storyboard-director", "human-presence"].includes(skillId)
            || skillId === "asset-forge" && ["casting", "scene", "combination", "assembly"].includes(assetForgeMode(rest));
          const route = !planningOnly && skill && capabilityId && skill.capability_ids.includes(capabilityId)
            ? resolveSkillWorkflowRoute(skill, { ...context, capability_id: capabilityId,
              ...(skillId === "music-generation" ? { has_reference_audio: context?.has_reference_audio ?? Boolean(kv.reference_audio_material_id || kv.source_audio_material_id) } : {}) }) : undefined;
          const instructions = snapshot?.instructions ?? { text: "", sources: [] };
          const workflowForExecution = route?.selected_workflow_id ?? route?.candidates.find((candidate) => candidate.eligible && candidate.matched_rule_ids.length)?.workflow_id;
          const backendContext = { ...(context?.backend ? { backend: context.backend } : {}) };
          const execution = workflowForExecution ? resolveWorkflowExecutionBindings(workflowForExecution, backendContext) : undefined;
          if (route && slice && typeof slice === "object" && ["image-edit-forge", "krea2-image-gen"].includes(skillId)) {
            slice = { ...slice, workflow_id: route.selected_workflow_id, workflow_selection_required: route.selection_required };
          }
          const skillBlock = skillId === "digital-human-singing" ? `[技能输出]\n${JSON.stringify(slice, null, 2)}` : formatSkillBlock(slice);
          const block = [skillBlock, instructions.text ? `[Skill规范]\n${instructions.text}` : "",
            snapshot ? `[受控操作关联]\n${JSON.stringify(snapshot.links)}\n规范版本已冻结；目录关联不证明后端资格，不构成执行或人类批准。` : "",
            route ? `[工作流路由预览]\n${JSON.stringify(route)}\n路由结果只按任务条件推荐，不按执行后端排序。draft推荐尚未确认时不可自动切换实现；已明确配置的节点工作流保持原选择。` : "",
            execution ? `[执行后端预览]\n${JSON.stringify(execution)}\n后端是否就绪只决定能否在该处运行，不改变工作流。预览不修改节点，不代表已执行。` : ""].filter(Boolean).join("\n\n");
          return { block, slice, sources: instructions.sources, route, execution, snapshot };
        }
        return { block: "" };
      } catch (err: any) {
        return {
          block: `[技能输出]\n技能执行异常，已降级为普通文本: ${err?.message ?? String(err)}`,
          snapshot,
        };
      }
    },
  };
}
