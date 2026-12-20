import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { CreativeSkill, DEFAULT_SKILLS, PlatformError, SkillsResponse, SkillResponse, HttpOkResponse, SkillRouteContext, SkillRouteResult, resolveSkillWorkflowRoute, validateSkillRouting, SkillInstructionsInput, SkillInstructionsResponse, SkillOperationLinks, SkillCopyInput } from "@acp/contract";
import { isDeepStrictEqual } from "node:util";
import type { Store } from "../../db.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import { createHash } from "node:crypto";
import { loadSkillInstructions } from "../skill-instructions.ts";
import { getSkillOperationLinks } from "../skill-operations.ts";

type IdParams = { id: string };

/** The refusal of a content edit or a delete of a built-in skill (docs/product-spec.md 7.6): built-ins can only be enabled or disabled. */
const builtinRefusal = (id: string, what: string): PlatformError => new PlatformError("TASK_NOT_RUNNABLE", `内置技能 '${id}' 只能启用或停用，不能${what}`,
  `要改它的内容：POST /skills/${id}/copy（acp skills copy ${id}）另存为自定义副本，再改副本；改乱了可 POST /skills/${id}/restore-default 恢复默认。`, 409);
const commandsOf = (skill: Pick<CreativeSkill, "slash_cmd" | "slash_aliases" | "skill_id">): string[] => [skill.slash_cmd, ...skill.slash_aliases, skill.skill_id].map(item => item.toLowerCase());

export function registerSkillRoutes(app: FastifyInstance, store: Store): void {
  // Route preview is read-only even when the configuration has been approved.
  const previewRoute = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    const skill = store.getSkill(id);
    if (!skill) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    if (!skill.enabled) throw new PlatformError("VALIDATION_FAILED", `Skill '${id}' is disabled`, "Enable the skill before previewing its route.", 400);
    const context = coerce(SkillRouteContext, parseBody(req.body));
    const result = resolveSkillWorkflowRoute(skill, context);
    if (result.errors.length) throw new PlatformError("VALIDATION_FAILED", result.errors.join("; "), "Use a supported capability and a workflow belonging to that capability.", 400);
    return responseContract(SkillRouteResult, result);
  };
  app.post("/skills/:id/route", previewRoute);
  app.post("/api/skills/:id/route", previewRoute);

  const instructions = async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as IdParams;
    const skill = store.getSkill(id);
    if (!skill) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    if (!skill.enabled) throw new PlatformError("VALIDATION_FAILED", `Skill '${id}' is disabled`, "Enable the skill before loading its instructions.", 400);
    const input = coerce(SkillInstructionsInput, parseBody(req.body));
    if (input.capability_id && !skill.capability_ids.includes(input.capability_id)) throw new PlatformError("VALIDATION_FAILED", "Skill does not declare this capability", "Read the current Skill configuration before selecting a capability.", 400);
    const loaded = loadSkillInstructions(skill, input.capability_id, {
      ...input,
      disabled_skill_ids: [...(input.disabled_skill_ids ?? []), ...store.listSkills().filter(s => !s.enabled).map(s => s.skill_id)],
    });
    reply.header("Cache-Control", "no-store");
    return responseContract(SkillInstructionsResponse, {
      skill_id: skill.skill_id,
      definition_sha256: createHash("sha256").update(JSON.stringify(CreativeSkill.parse(skill))).digest("hex"),
      ...loaded,
      text_sha256: createHash("sha256").update(loaded.text).digest("hex"),
    });
  };
  app.post("/skills/:id/instructions", instructions);
  app.post("/api/skills/:id/instructions", instructions);

  const operations = async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as IdParams;
    const skill = store.getSkill(id);
    if (!skill) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    reply.header("Cache-Control", "no-store");
    return responseContract(SkillOperationLinks, getSkillOperationLinks(skill));
  };
  app.get("/skills/:id/operations", operations);
  app.get("/api/skills/:id/operations", operations);

  // GET /skills & /api/skills
  const listSkills = async () => {
    return responseContract(SkillsResponse, { skills: store.listSkills() });
  };
  app.get("/skills", listSkills);
  app.get("/api/skills", listSkills);

  // GET /skills/:id & /api/skills/:id
  const getSkill = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    const skill = store.getSkill(id);
    if (!skill) {
      throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    }
    return responseContract(SkillResponse, { skill });
  };
  app.get("/skills/:id", getSkill);
  app.get("/api/skills/:id", getSkill);

  // POST /skills & /api/skills
  const createSkill = async (req: FastifyRequest) => {
    const raw = parseBody(req.body);
    const now = new Date().toISOString();
    const candidate = {
      ...raw,
      updated_at: raw.updated_at === undefined ? now : raw.updated_at,
    };
    const parsed = coerce(CreativeSkill, candidate);
    // Built-ins come from the platform, and a copy is made only through POST /skills/:id/copy (which names its origin).
    if (parsed.is_builtin) throw new PlatformError("VALIDATION_FAILED", "内置技能只能由平台提供，不能创建", "新建技能请把 is_builtin 设为 false；要改内置技能的内容，用 POST /skills/:id/copy 另存副本。", 400);
    if (parsed.copy_of !== undefined) throw new PlatformError("VALIDATION_FAILED", "copy_of 只能由 POST /skills/:id/copy 写入", "用 POST /skills/:id/copy（acp skills copy <skill_id>）另存副本，不要自己填 copy_of。", 400);
    const routingValidation = validateSkillRouting(parsed);
    if (!routingValidation.ok) throw new PlatformError("VALIDATION_FAILED", routingValidation.errors.join("; "), "Use workflows belonging to the declared skill capabilities.", 400);
    const existing = store.getSkill(parsed.skill_id);
    if (existing) {
      throw new PlatformError("IDEMPOTENCY_CONFLICT", `Skill '${parsed.skill_id}' already exists`, "Use PUT to update.", 409);
    }
    store.insertSkill(parsed);
    return responseContract(SkillResponse, { skill: parsed });
  };
  app.post("/skills", createSkill);
  app.post("/api/skills", createSkill);

  // PUT /skills/:id & /api/skills/:id
  const updateSkill = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    const raw = parseBody(req.body);
    const partial = coerce(CreativeSkill.partial(), raw);
    const existing = store.getSkill(id);
    if (!existing) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id before updating.", 404);
    // Fields whose value really changes (a client that sends the whole record back with only `enabled` flipped is fine).
    const changed = Object.entries(partial).filter(([key, value]) => key !== "updated_at" && key !== "skill_id" && !isDeepStrictEqual(value, (existing as Record<string, unknown>)[key])).map(([key]) => key);
    if (existing.is_builtin && changed.some(key => key !== "enabled")) throw builtinRefusal(id, "改内容");
    if (!existing.is_builtin && changed.includes("is_builtin")) throw new PlatformError("VALIDATION_FAILED", "不能把自定义技能改成内置技能", "内置技能只能由平台提供。", 400);
    if (changed.includes("copy_of")) throw new PlatformError("VALIDATION_FAILED", "copy_of 不能修改", "副本来自哪个内置技能在 POST /skills/:id/copy 时就定了；要换来源请另存新副本。", 400);
    const candidate = coerce(CreativeSkill, { ...existing, ...partial, skill_id: id });
    const routingValidation = validateSkillRouting(candidate);
    if (!routingValidation.ok) throw new PlatformError("VALIDATION_FAILED", routingValidation.errors.join("; "), "Use workflows belonging to the declared skill capabilities.", 400);
    // A copy that gets its own instruction text no longer reads the built-in's SKILL.md (the document would win over prompt_template).
    const ownText = existing.copy_of !== undefined && changed.includes("prompt_template") && !changed.includes("source_ref");
    const updated = store.updateSkill(id, {
      ...partial,
      ...(ownText ? { source_ref: undefined } : {}),
      updated_at: new Date().toISOString(),
    });
    if (!updated) {
      throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id before updating.", 404);
    }
    return responseContract(SkillResponse, { skill: updated });
  };
  app.put("/skills/:id", updateSkill);
  app.put("/api/skills/:id", updateSkill);

  // DELETE /skills/:id & /api/skills/:id
  const deleteSkill = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    // Deleting a copy removes only the copy: the built-in it overrode answers its slash command again.
    const existing = store.getSkill(id);
    if (existing?.is_builtin) throw builtinRefusal(id, "删除");
    const deleted = store.deleteSkill(id);
    if (!deleted) {
      throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id before deleting.", 404);
    }
    return responseContract(HttpOkResponse, { ok: true });
  };
  app.delete("/skills/:id", deleteSkill);
  app.delete("/api/skills/:id", deleteSkill);

  // POST /skills/:id/copy: another custom skill with the same definition and `copy_of` naming the built-in it came from. Under the same slash command the copy answers
  // instead of its built-in (the router prefers a copy); the built-in stays enabled and untouched, so everything that names it by id keeps working.
  app.post("/skills/:id/copy", async (req) => {
    const { id } = req.params as IdParams;
    const source = store.getSkill(id);
    if (!source) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    const input = coerce(SkillCopyInput, parseBody(req.body));
    const base = source.copy_of ?? (source.is_builtin ? source.skill_id : undefined);
    const taken = new Set(store.listSkills().map(item => item.skill_id));
    let skillId = input.skill_id;
    if (skillId === undefined) {
      const stem = `custom-${base ?? source.skill_id}`;
      skillId = stem;
      for (let n = 2; taken.has(skillId); n++) skillId = `${stem}-${n}`;
    } else if (taken.has(skillId)) throw new PlatformError("IDEMPOTENCY_CONFLICT", `Skill '${skillId}' already exists`, "换一个 skill_id，或不传让平台取名。", 409);
    const slashCmd = input.slash_cmd ?? source.slash_cmd;
    const sameCommand = slashCmd.toLowerCase() === source.slash_cmd.toLowerCase();
    const aliases = input.slash_aliases ?? (sameCommand ? source.slash_aliases : []);
    // The copy may take over the commands of the built-in it was copied from, but not those of any other skill (including another copy of the same built-in).
    const overridden = new Set(base && source.is_builtin ? [source.skill_id] : []);
    for (const other of store.listSkills()) {
      if (overridden.has(other.skill_id)) continue;
      const clash = commandsOf({ slash_cmd: slashCmd, slash_aliases: aliases, skill_id: skillId }).find(command => commandsOf(other).includes(command));
      if (clash) throw new PlatformError("IDEMPOTENCY_CONFLICT", `斜杠命令 '${clash}' 已被技能 '${other.skill_id}' 使用`, "给副本换一个 slash_cmd（acp skills copy <skill_id> --input-file 里传 slash_cmd / slash_aliases）。", 409);
    }
    const copy = coerce(CreativeSkill, { ...source, skill_id: skillId, slash_cmd: slashCmd, slash_aliases: aliases, name: input.name ?? `${source.name}（副本）`,
      is_builtin: false, enabled: true, ...(base ? { copy_of: base } : {}), updated_at: new Date().toISOString() });
    const routingValidation = validateSkillRouting(copy);
    if (!routingValidation.ok) throw new PlatformError("VALIDATION_FAILED", routingValidation.errors.join("; "), "Use workflows belonging to the declared skill capabilities.", 400);
    store.transaction(() => store.insertSkill(copy));
    return responseContract(SkillResponse, { skill: copy });
  });

  // POST /skills/:id/restore-default: a built-in goes back to the definition the platform ships (every field except `enabled`, which stays as the user set it).
  app.post("/skills/:id/restore-default", async (req) => {
    const { id } = req.params as IdParams;
    const existing = store.getSkill(id);
    if (!existing) throw new PlatformError("TASK_NOT_FOUND", `Skill '${id}' not found`, "Check skill_id or list available skills.", 404);
    if (!existing.is_builtin) throw new PlatformError("TASK_NOT_RUNNABLE", `'${id}' 不是内置技能，没有默认定义`, existing.copy_of ? `它是 '${existing.copy_of}' 的副本：删除副本（acp skills delete ${id}）即可回到内置版本，或对 '${existing.copy_of}' 恢复默认。` : "自定义技能没有默认定义。", 409);
    const shipped = DEFAULT_SKILLS.find(item => item.skill_id === id);
    if (!shipped) throw new PlatformError("TASK_NOT_RUNNABLE", `平台没有 '${id}' 的默认定义`, "这条内置技能不在当前版本的默认目录里，无法恢复默认。", 409);
    const restored = store.updateSkill(id, { ...shipped, source_ref: shipped.source_ref, copy_of: undefined, is_builtin: true, enabled: existing.enabled, updated_at: new Date().toISOString() });
    return responseContract(SkillResponse, { skill: restored! });
  });

}
