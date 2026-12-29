import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export interface CharacterCardTemplate {
  profile: "character-card-v1";
  krea_prompt: string;
  qwen_prompt: string;
}

/**
 * Open-source safe default 4-view character turnaround card template used when
 * `.agents/skills/image-edit-forge/references/character-card-fixed-v1.json` is absent.
 */
export const DEFAULT_CHARACTER_CARD_TEMPLATE: Readonly<CharacterCardTemplate> = Object.freeze({
  profile: "character-card-v1",
  krea_prompt:
    "Character design turnaround reference sheet on a clean neutral light-gray studio background, four evenly spaced full-body panels showing front view, left side profile, back view, and right side profile of the exact same subject: {description}. Consistent facial proportions, hairstyle, outfit details, colors, and footwear across all four views; even soft lighting, no text labels, no watermarks. Style: {style}.",
  qwen_prompt:
    "Create a four-view character turnaround reference sheet on a clean neutral light-gray studio background using the exact same character from the reference image: {description}. Show front view, left side profile, back view, and right side profile full-body from head to toe with consistent identity, hairstyle, clothing, accessories, and proportions across all panels. Even soft lighting, no text or borders. Style: {style}.",
});

export interface CharacterCardLoadOptions {
  repoRoot?: string;
  /** Explicit template file path override; if set, missing or invalid files throw instead of falling back. */
  templatePath?: string;
  /** Explicit skills directory override; if set, missing or non-directory paths throw instead of falling back. */
  skillsDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface LoadedCharacterCardTemplate {
  raw: Buffer;
  template: CharacterCardTemplate;
  sha256: string;
  source: "external" | "builtin";
  path: string | null;
}

const CHARACTER_CARD_RELATIVE = "image-edit-forge/references/character-card-fixed-v1.json";

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function validateTemplate(raw: Buffer, sourcePath: string): CharacterCardTemplate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new Error(`Invalid character-card template JSON (${sourcePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Character-card template must be a JSON object (${sourcePath})`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.profile !== "character-card-v1") {
    throw new Error(`Character-card fixed profile identity differs (${sourcePath})`);
  }
  if (typeof obj.krea_prompt !== "string" || !obj.krea_prompt.trim()) {
    throw new Error(`Character-card template missing non-empty krea_prompt (${sourcePath})`);
  }
  if (typeof obj.qwen_prompt !== "string" || !obj.qwen_prompt.trim()) {
    throw new Error(`Character-card template missing non-empty qwen_prompt (${sourcePath})`);
  }
  return { profile: "character-card-v1", krea_prompt: obj.krea_prompt, qwen_prompt: obj.qwen_prompt };
}

function assertCleanPath(value: string, label: string): void {
  if (value.includes("\0")) throw new Error(`${label} contains invalid NUL byte`);
}

function readExternalTemplate(filePath: string): LoadedCharacterCardTemplate {
  const raw = readFileSync(filePath);
  const template = validateTemplate(raw, filePath);
  return { raw, template, sha256: sha256Of(raw), source: "external", path: filePath };
}

/**
 * Loads `character-card-fixed-v1.json` with deterministic precedence:
 * 1. Explicit `templatePath` / `ACP_CHARACTER_CARD_TEMPLATE_PATH` (strict: never swallowed).
 * 2. Explicit `skillsDir` / `ACP_SKILLS_DIR` (directory must exist; falls back to builtin only if the single file is absent).
 * 3. Default `<repoRoot>/.agents/skills/image-edit-forge/references/character-card-fixed-v1.json` (falls back to builtin when absent).
 * If an external file exists but is unreadable or invalid, the error always propagates.
 */
export function loadCharacterCardTemplate(options: CharacterCardLoadOptions = {}): LoadedCharacterCardTemplate {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? env.ACP_REPO_ROOT?.trim() ?? process.cwd());

  const explicitFile = options.templatePath?.trim() || env.ACP_CHARACTER_CARD_TEMPLATE_PATH?.trim() || "";
  if (explicitFile) {
    assertCleanPath(explicitFile, "ACP_CHARACTER_CARD_TEMPLATE_PATH");
    const target = resolve(repoRoot, explicitFile);
    if (!existsSync(target) || !statSync(target).isFile()) {
      throw new Error(`Configured character-card template does not exist or is not a file: ${target}`);
    }
    return readExternalTemplate(target);
  }

  const explicitSkillsDir = options.skillsDir?.trim() || env.ACP_SKILLS_DIR?.trim() || "";
  if (explicitSkillsDir) {
    assertCleanPath(explicitSkillsDir, "ACP_SKILLS_DIR");
    const skillsRoot = resolve(repoRoot, explicitSkillsDir);
    if (!existsSync(skillsRoot) || !statSync(skillsRoot).isDirectory()) {
      throw new Error(`Configured ACP_SKILLS_DIR does not exist or is not a directory: ${skillsRoot}`);
    }
    const allowed = realpathSync(skillsRoot) + sep;
    const candidate = resolve(skillsRoot, CHARACTER_CARD_RELATIVE);
    if (existsSync(candidate)) {
      const real = realpathSync(candidate);
      if (!real.startsWith(allowed)) {
        throw new Error(`Character-card template escapes ACP_SKILLS_DIR: ${candidate}`);
      }
      return readExternalTemplate(real);
    }
  } else {
    const defaultRoot = resolve(repoRoot, ".agents", "skills");
    if (existsSync(defaultRoot) && statSync(defaultRoot).isDirectory()) {
      const allowed = realpathSync(defaultRoot) + sep;
      const candidate = resolve(defaultRoot, CHARACTER_CARD_RELATIVE);
      if (existsSync(candidate)) {
        const real = realpathSync(candidate);
        if (!real.startsWith(allowed)) {
          throw new Error(`Character-card template escapes skills directory: ${candidate}`);
        }
        return readExternalTemplate(real);
      }
    }
  }

  const raw = Buffer.from(JSON.stringify(DEFAULT_CHARACTER_CARD_TEMPLATE), "utf8");
  return { raw, template: { ...DEFAULT_CHARACTER_CARD_TEMPLATE }, sha256: sha256Of(raw), source: "builtin", path: null };
}
