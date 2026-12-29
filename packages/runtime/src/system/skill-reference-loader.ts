import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { PlatformError } from "@acp/contract";
import { machineConfig } from "../config/machine.ts";

/**
 * Open-source safe built-in fallback references for `.agents/skills/*` files that are
 * excluded from the public snapshot. External files on disk always take precedence when present.
 */
export const BUILTIN_SKILL_REFERENCES: Readonly<Record<string, string>> = Object.freeze({
  "prompt-enhancement/references/h3-motion.md": [
    "# H3 Motion Prompt Rules (Built-in Default)",
    "Describe one continuous single-shot action developing naturally from the starting frame to the ending state.",
    "Use concrete visual motion, physical contact, gaze, posture, lighting, and camera intent.",
    "Do not introduce scene cuts, dissolves, overlays, unreferenced people, JSON parameters, or rewritten lyrics.",
  ].join("\n"),
  "prompt-enhancement/references/h3.md": [
    "# MiniMax H3 Prompt Rules (Built-in Default)",
    "Keep each prompt grounded in one continuous take with clear starting state, visible action progression, camera movement, and sound intent.",
    "Preserve exact reference slot identities (<Picture N>, <Subject N>, <Audio N>, <Video N>) and keep quoted dialogue or lyrics verbatim.",
    "Avoid vague quality buzzwords; describe observable staging, lighting, framing, and natural performance.",
  ].join("\n"),
  "prompt-enhancement/references/qwen-edit.md": [
    "# Qwen Image Edit Prompt Rules (Built-in Default)",
    "Write one concise single-paragraph editing instruction starting with an action verb.",
    "State exactly what changes and what stays preserved from the input image(s), matching the requested medium, lighting, and composition.",
    "Do not invent unreferenced objects, text overlays, split panels, or camera parameters.",
  ].join("\n"),
  "prompt-enhancement/references/krea.md": [
    "# Krea Image Prompt Rules (Built-in Default)",
    "Organize prompts concretely in order: medium, subject and instant, appearance and materials, environment and lighting, framing and lens intent.",
    "Preserve requested subject count, age appropriateness, clothing, and visual medium consistently across foreground and background.",
    "Avoid empty buzzwords such as 8K or masterpiece; describe visible shapes, textures, lighting direction, and color relationships.",
  ].join("\n"),
  "comfy-studio/SKILL.md": [
    "# Image Generation Guidelines (Built-in Default)",
    "Structure image descriptions clearly by medium, subject, pose/action, environment, lighting, and framing.",
    "Keep style consistent across subject and background; avoid unrequested text, watermarks, or contradictory descriptors.",
  ].join("\n"),
  "image-edit-forge/SKILL.md": [
    "# Image Edit Guidelines (Built-in Default)",
    "Specify precise edit scope while preserving subject identity, layout, lighting, and medium outside the requested change.",
    "Use direct imperative phrasing in a single paragraph without extra headers or workflow parameters.",
  ].join("\n"),
  "image-edit-forge/references/image-edit.md": [
    "# Single-Image Edit Reference (Built-in Default)",
    "Refer naturally to the input image without numbering tags or target dimensions inside the prompt text.",
    "Preserve unmentioned structural details, materials, and background geometry.",
  ].join("\n"),
  "h3-prompt-writing/SKILL.md": [
    "# Video Prompt Writing Guidelines (Built-in Default)",
    "Write clear, chronological shot descriptions grounded in observable motion, framing, and audio.",
    "Keep dialogue/lyrics verbatim in their original language and avoid fabricating unreferenced media slots.",
  ].join("\n"),
  "h3-prompt-writing/references/format/base-en.txt": [
    "integrated_multimodal_description:",
    "[Shot 1] Describe continuous visual action, framing, lighting, and synchronized speech in English.",
    "",
    "overall_soundscape:",
    "Describe observable ambient and physical sound sources.",
    "",
    "non_diegetic_music:",
    "Describe background music if present, otherwise N/A.",
  ].join("\n"),
  "music-generation/SKILL.md": [
    "# Music Style Prompt Guidelines (Built-in Default)",
    "Describe audible genre, tempo feel, groove, instrumentation, vocal delivery, harmony, and song arc in natural prose.",
    "Do not emit lyrics, song titles, section tags, ABC notation, or unverified BPM/key claims.",
  ].join("\n"),
  "music-production/references/word-music-interaction.md": [
    "# Word-Music Interaction Reference (Built-in Default)",
    "Note how vocal phrasing, rhythmic density, and melodic contour align with the backing arrangement.",
    "Report only audible features without speculating about hidden production parameters.",
  ].join("\n"),
  "mv-storyboard-director/SKILL.md": [
    "# MV Storyboard Director Guidelines (Built-in Default)",
    "Plan coherent, beat-aligned visual shots that respect the locked timeline window, section energy, and visual continuity.",
    "Output strict JSON matching the requested schema with clear goals, camera direction, starting/ending states, and non-repetitive staging.",
  ].join("\n"),
});

export interface SkillReferenceOptions {
  repoRoot?: string;
  /** Explicit skills directory override; if set and missing/invalid, throws instead of silently falling back. */
  skillsDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedSkillReference {
  reference: string;
  text: string;
  sha256: string;
  source: "external" | "builtin";
  path: string | null;
}

const sha256Of = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function normalizeReference(raw: string): string {
  if (!raw || raw.includes("\0")) {
    throw new PlatformError("VALIDATION_FAILED", "Skill 引用路径非法", "提供相对 .agents/skills 的安全路径。", 400);
  }
  const normalized = raw.replaceAll("\\", "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new PlatformError("VALIDATION_FAILED", `Skill 引用路径越界或非法：${raw}`, "禁止使用绝对路径或 .. 路径段。", 400);
  }
  return normalized;
}

function readContainedFile(skillsRoot: string, normalizedRef: string): { path: string; text: string } | null {
  const realRoot = realpathSync(skillsRoot);
  const allowed = realRoot + sep;
  const candidate = resolve(realRoot, normalizedRef);
  if (!existsSync(candidate)) return null;
  const realFile = realpathSync(candidate);
  if (!realFile.startsWith(allowed)) {
    throw new PlatformError("VALIDATION_FAILED", `Skill 引用路径超出技能目录：${normalizedRef}`, "修复 Skill 引用路径。", 400);
  }
  if (!statSync(realFile).isFile()) {
    throw new PlatformError("VALIDATION_FAILED", `Skill 引用不是普通文件：${normalizedRef}`, "修复 Skill 引用路径。", 400);
  }
  return { path: realFile, text: readFileSync(realFile, "utf8") };
}

/**
 * Resolves a skill reference file under `.agents/skills/<relativePath>`:
 * - If `skillsDir` or `ACP_SKILLS_DIR` is explicitly set, the directory must exist (invalid overrides throw immediately).
 * - When an external file exists inside the skills directory, its UTF-8 contents take precedence.
 * - When absent (typical in the curated public snapshot), falls back to the built-in open-source safe default if one exists.
 */
export function resolveSkillReference(relativePath: string, options: SkillReferenceOptions = {}): ResolvedSkillReference {
  const normalized = normalizeReference(relativePath);
  const env = options.env ?? process.env;
  const config = machineConfig(env);
  const repoRoot = resolve(options.repoRoot ?? config.repoRoot);
  const explicitSkillsDir = options.skillsDir?.trim() || env.ACP_SKILLS_DIR?.trim() || "";

  if (explicitSkillsDir) {
    if (explicitSkillsDir.includes("\0")) {
      throw new PlatformError("VALIDATION_FAILED", "ACP_SKILLS_DIR 含非法字符", "检查 ACP_SKILLS_DIR 环境变量。", 400);
    }
    const skillsRoot = resolve(repoRoot, explicitSkillsDir);
    if (!existsSync(skillsRoot) || !statSync(skillsRoot).isDirectory()) {
      throw new PlatformError("VALIDATION_FAILED", `自定义技能目录不存在或不是目录：${skillsRoot}`, "修正 ACP_SKILLS_DIR 或移除该配置以使用内置默认规范。", 400);
    }
    const hit = readContainedFile(skillsRoot, normalized);
    if (hit) {
      return { reference: `.agents/skills/${normalized}`, text: hit.text, sha256: sha256Of(hit.text), source: "external", path: hit.path };
    }
  } else {
    const defaultRoot = resolve(repoRoot, ".agents", "skills");
    if (existsSync(defaultRoot) && statSync(defaultRoot).isDirectory()) {
      const hit = readContainedFile(defaultRoot, normalized);
      if (hit) {
        return { reference: `.agents/skills/${normalized}`, text: hit.text, sha256: sha256Of(hit.text), source: "external", path: hit.path };
      }
    }
  }

  const builtin = BUILTIN_SKILL_REFERENCES[normalized];
  if (builtin !== undefined) {
    return { reference: `.agents/skills/${normalized}`, text: builtin, sha256: sha256Of(builtin), source: "builtin", path: null };
  }
  throw new PlatformError("VALIDATION_FAILED", `Skill 文档不存在且无内置默认规范：.agents/skills/${normalized}`, "配置包含该文件的 ACP_SKILLS_DIR 或补齐对应内置默认规范。", 400);
}

export function readSkillReference(relativePath: string, options: SkillReferenceOptions = {}): string {
  return resolveSkillReference(relativePath, options).text;
}
