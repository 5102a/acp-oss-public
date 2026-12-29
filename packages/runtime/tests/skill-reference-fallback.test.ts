import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildKreaT2IGraph, DEFAULT_CHARACTER_CARD_TEMPLATE, loadCharacterCardTemplate } from "@acp/adapter-comfyui";
import { CreativeSkill, PlatformError } from "@acp/contract";
import { loadSkillInstructions } from "../src/agent/skill-instructions.ts";
import { BUILTIN_SKILL_REFERENCES, readSkillReference, resolveSkillReference } from "../src/system/skill-reference-loader.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "acp-skill-fallback-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("all built-in skill references resolve without ENOENT when .agents is absent", () => {
  withTempDir((emptyRoot) => {
    for (const ref of Object.keys(BUILTIN_SKILL_REFERENCES)) {
      const resolved = resolveSkillReference(ref, { repoRoot: emptyRoot, env: {} });
      assert.equal(resolved.source, "builtin");
      assert.equal(resolved.path, null);
      assert.equal(resolved.reference, `.agents/skills/${ref}`);
      assert.equal(resolved.text, BUILTIN_SKILL_REFERENCES[ref]);
      assert.equal(resolved.sha256, createHash("sha256").update(resolved.text, "utf8").digest("hex"));
      assert.equal(readSkillReference(ref, { repoRoot: emptyRoot, env: {} }), resolved.text);
    }
  });
});

test("external file under default .agents/skills or ACP_SKILLS_DIR takes precedence over built-in default", () => {
  withTempDir((root) => {
    const defaultTarget = join(root, ".agents", "skills", "prompt-enhancement", "references");
    mkdirSync(defaultTarget, { recursive: true });
    writeFileSync(join(defaultTarget, "h3-motion.md"), "EXTERNAL DEFAULT H3 MOTION", "utf8");

    const fromDefault = resolveSkillReference("prompt-enhancement/references/h3-motion.md", { repoRoot: root, env: {} });
    assert.equal(fromDefault.source, "external");
    assert.equal(fromDefault.text, "EXTERNAL DEFAULT H3 MOTION");

    const customSkills = join(root, "custom-skills");
    const customTarget = join(customSkills, "prompt-enhancement", "references");
    mkdirSync(customTarget, { recursive: true });
    writeFileSync(join(customTarget, "h3-motion.md"), "CUSTOM OVERRIDE H3 MOTION", "utf8");

    const fromEnv = resolveSkillReference("prompt-enhancement/references/h3-motion.md", {
      repoRoot: root,
      env: { ACP_SKILLS_DIR: customSkills },
    });
    assert.equal(fromEnv.source, "external");
    assert.equal(fromEnv.text, "CUSTOM OVERRIDE H3 MOTION");

    // Sibling file absent from valid custom dir safely falls back to built-in default.
    const sibling = resolveSkillReference("prompt-enhancement/references/krea.md", {
      repoRoot: root,
      env: { ACP_SKILLS_DIR: customSkills },
    });
    assert.equal(sibling.source, "builtin");
  });
});

test("invalid ACP_SKILLS_DIR, traversal paths, and unknown references fail cleanly instead of swallowing", () => {
  withTempDir((root) => {
    const missingDir = join(root, "does-not-exist");
    assert.throws(
      () => resolveSkillReference("prompt-enhancement/references/h3-motion.md", { repoRoot: root, env: { ACP_SKILLS_DIR: missingDir } }),
      (error: unknown) => error instanceof PlatformError && error.code === "VALIDATION_FAILED",
    );

    assert.throws(
      () => resolveSkillReference("../secret.txt", { repoRoot: root, env: {} }),
      (error: unknown) => error instanceof PlatformError && error.code === "VALIDATION_FAILED",
    );

    assert.throws(
      () => resolveSkillReference("prompt-enhancement/references/unknown-file.md", { repoRoot: root, env: {} }),
      (error: unknown) => error instanceof PlatformError && error.code === "VALIDATION_FAILED",
    );

    // Symlink escape inside an explicit skills directory must be rejected.
    const skillsDir = join(root, "skills");
    mkdirSync(skillsDir, { recursive: true });
    const outside = join(root, "outside.md");
    writeFileSync(outside, "OUTSIDE", "utf8");
    symlinkSync(outside, join(skillsDir, "escaped.md"));
    assert.throws(
      () => resolveSkillReference("escaped.md", { repoRoot: root, env: { ACP_SKILLS_DIR: skillsDir } }),
      (error: unknown) => error instanceof PlatformError && error.code === "VALIDATION_FAILED",
    );
  });
});

test("loadSkillInstructions falls back safely when .agents/skills is absent and rejects invalid ACP_SKILLS_DIR", () => {
  const prevRepo = process.env.ACP_REPO_ROOT;
  const prevSkills = process.env.ACP_SKILLS_DIR;
  withTempDir((root) => {
    try {
      process.env.ACP_REPO_ROOT = root;
      delete process.env.ACP_SKILLS_DIR;

      const mvSkill = CreativeSkill.parse({
        skill_id: "mv-storyboard-director",
        slash_cmd: "分镜",
        name: "MV 分镜导演",
        category: "video",
        blurb: "分镜",
        description: "分镜规划",
        prompt_template: "",
        source_ref: ".agents/skills/mv-storyboard-director/SKILL.md",
      });
      const loaded = loadSkillInstructions(mvSkill);
      assert.equal(loaded.text, BUILTIN_SKILL_REFERENCES["mv-storyboard-director/SKILL.md"]);
      assert.equal(loaded.sources.length, 1);

      const withTemplate = CreativeSkill.parse({
        ...mvSkill,
        prompt_template: "INLINE TEMPLATE",
      });
      const inline = loadSkillInstructions(withTemplate);
      assert.equal(inline.text, "INLINE TEMPLATE");
      assert.deepEqual(inline.sources, []);

      process.env.ACP_SKILLS_DIR = join(root, "missing-skills");
      assert.throws(
        () => loadSkillInstructions(mvSkill),
        (error: unknown) => error instanceof PlatformError && error.code === "VALIDATION_FAILED",
      );
    } finally {
      if (prevRepo === undefined) delete process.env.ACP_REPO_ROOT;
      else process.env.ACP_REPO_ROOT = prevRepo;
      if (prevSkills === undefined) delete process.env.ACP_SKILLS_DIR;
      else process.env.ACP_SKILLS_DIR = prevSkills;
    }
  });
});

test("character-card template loader supports built-in fallback, external override, and strict custom path validation", () => {
  withTempDir((root) => {
    const builtin = loadCharacterCardTemplate({ repoRoot: root, env: {} });
    assert.equal(builtin.source, "builtin");
    assert.equal(builtin.template.profile, "character-card-v1");
    assert.equal(builtin.template.krea_prompt, DEFAULT_CHARACTER_CARD_TEMPLATE.krea_prompt);
    assert.equal(builtin.sha256, createHash("sha256").update(builtin.raw).digest("hex"));

    // buildKreaT2IGraph with krea.character_card must not throw ENOENT in the public snapshot.
    const compiled = buildKreaT2IGraph({ text: "young traveler in a dark coat" }, "krea.character_card");
    assert.ok(Object.keys(compiled.graph).length > 0);
    assert.equal(typeof compiled.effective_config.character_card_template_sha256, "string");
    assert.equal(compiled.effective_config.character_card_template_sha256?.length, 64);

    // Explicit valid template override takes precedence.
    const overrideFile = join(root, "custom-card.json");
    const payload = { profile: "character-card-v1", krea_prompt: "CUSTOM KREA {description} {style}", qwen_prompt: "CUSTOM QWEN {description} {style}" };
    writeFileSync(overrideFile, JSON.stringify(payload), "utf8");
    const overridden = loadCharacterCardTemplate({ repoRoot: root, env: { ACP_CHARACTER_CARD_TEMPLATE_PATH: overrideFile } });
    assert.equal(overridden.source, "external");
    assert.equal(overridden.template.krea_prompt, payload.krea_prompt);

    // Missing explicit override file must throw (never silently fall back).
    assert.throws(
      () => loadCharacterCardTemplate({ repoRoot: root, env: { ACP_CHARACTER_CARD_TEMPLATE_PATH: join(root, "missing-card.json") } }),
      /does not exist/,
    );

    // Malformed JSON or wrong profile must throw even under default location.
    const badFile = join(root, "bad-card.json");
    writeFileSync(badFile, JSON.stringify({ profile: "wrong-v0", krea_prompt: "x", qwen_prompt: "y" }), "utf8");
    assert.throws(
      () => loadCharacterCardTemplate({ repoRoot: root, env: { ACP_CHARACTER_CARD_TEMPLATE_PATH: badFile } }),
      /identity differs/,
    );

    // Nonexistent ACP_SKILLS_DIR must throw.
    assert.throws(
      () => loadCharacterCardTemplate({ repoRoot: root, env: { ACP_SKILLS_DIR: join(root, "nope") } }),
      /ACP_SKILLS_DIR/,
    );
  });
});
