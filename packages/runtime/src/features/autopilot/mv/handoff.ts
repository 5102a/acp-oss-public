/**
 * The hand-off to the existing MV flow (docs/plans/production-autopilot-20261111.md section 8.1, `cast.plan_write`, then `mv plan --dry-run` and `mv auto --plan-file`): the chosen draft is
 * compiled again, the real key frames and the prompt SHAs are bound into the plan, and plan.json plus its prompt files are written under `<run_root>/director/`. `mv plan` finds the prompts
 * relative to the plan file, so the two commands read exactly what is written here. The write is deterministic: the same draft, facts and key frames give byte-identical files.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MVDirectionPlanV2, bindMvKeyframes, compileMvDirectorDraft, isBlockingFinding, type MvDirectorDraft, type MvDirectorFacts } from "@acp/contract";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import type { PlanWriteResult } from "./director-types.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const atomic = (file: string, text: string): void => { const temp = `${file}.tmp-${process.pid}`; writeFileSync(temp, text); renameSync(temp, file); };

export type PlanWriteOutcome = { ok: true; result: PlanWriteResult } | { ok: false; code: string; message: string };

/** What a shot's video is made from (`shotInputHash` of `mv plan`, and the performance it compares besides): the plan text around it does not make another video. */
const madeFrom = (shot: MVDirectionPlanV2["shots"][number]) => ({ performance: shot.performance, video_revision: shot.video_revision ?? 0, keyframe: shot.keyframe.ref.sha256,
  references: shot.references.map(ref => ref.sha256).sort(), drive: shot.lip_drive, deliver: shot.deliver, handles: shot.handles });

/**
 * Compiles the chosen draft with the real key frames and writes the plan files. `refs` has one entry per shot (the key frame jobs' results). `preserve` keeps the frozen H3 prompt of shots
 * that did not change (so `mv plan` keeps their videos): a listed shot whose plan entry changed fails the write. With `only_unchanged` (the replan after an edited outline) a listed shot is
 * kept when what its video is made from is the same (a newer compiler's text around it does not count), and a shot whose first frame or references changed is listed in `not_preserved`
 * instead of failing. A frozen plan or prompt that cannot be read back fails the write in either mode.
 */
export function writePlanFiles(input: { run_root: string; draft: MvDirectorDraft; repair: boolean; facts: MvDirectorFacts; refs: Record<string, { material_id: string; sha256: string }>; preserve?: { plan_version: number; plan_digest: string; shot_ids: string[]; only_unchanged?: boolean }; prompt_enhancements?: Record<string, string> }): PlanWriteOutcome {
  const compiled = compileMvDirectorDraft(input.draft, input.facts, { repair: input.repair });
  const blocking = compiled.findings.filter(isBlockingFinding);
  if (!compiled.skeleton || blocking.length)
    return { ok: false, code: "MV_DIRECTOR_RECOMPILE_FAILED", message: `选中的草稿现在编译不过（${blocking.slice(0, 3).map(item => item.message).join("；") || "没有分镜"}），事实在两次编译之间变了` };
  const dir = join(input.run_root, "director"), prompts = join(dir, "prompts"), shas: Record<string, string> = {};
  for (const [id, text] of Object.entries(compiled.prompts)) shas[id] = sha(text);
  let plan;
  try { plan = bindMvKeyframes(compiled.skeleton, input.refs, shas); }
  catch (error) { return { ok: false, code: "MV_KEYFRAMES_INCOMPLETE", message: error instanceof Error ? error.message : String(error) }; }
  const notPreserved: string[] = [];
  if (input.preserve?.shot_ids.length) {
    const prior = input.preserve, lenient = prior.only_unchanged === true;
    try {
      if (!Number.isSafeInteger(prior.plan_version) || prior.plan_version < 1) throw Error("冻结方案版本无效");
      const bytes = readFileSync(join(input.run_root, "plan", `plan-v${prior.plan_version}.json`), "utf8");
      if (sha(bytes) !== prior.plan_digest) throw Error("冻结方案散列已变化");
      const old = MVDirectionPlanV2.parse(JSON.parse(bytes));
      for (const id of prior.shot_ids) {
        const before = old.shots.find(shot => shot.id === id), after = plan.shots.find(shot => shot.id === id);
        if (!before || !after || (lenient ? snapshotHash(madeFrom(before)) !== snapshotHash(madeFrom(after)) : snapshotHash({ ...before, h3_prompt: null }) !== snapshotHash({ ...after, h3_prompt: null }))) {
          // A kept shot whose first frame or references changed anyway gets a new video; the frozen plan and prompts that cannot be read back fail the write in either mode.
          if (lenient && before && after) { notPreserved.push(id); continue; }
          throw Error(`镜头 ${id} 的输入已变化，不能沿用旧提示词`);
        }
        const text = readFileSync(join(input.run_root, "shots", id, "prompt", `v${prior.plan_version}.txt`), "utf8");
        if (sha(text) !== before.h3_prompt.sha256) throw Error(`镜头 ${id} 的冻结提示词散列不符`);
        // A formatter upgrade must not invalidate an untouched shot's successful video.
        compiled.prompts[id] = text; after.h3_prompt.sha256 = before.h3_prompt.sha256;
      }
    } catch (error) {
      return { ok: false, code: "MV_UNCHANGED_SHOT_INVALID", message: error instanceof Error ? error.message : String(error) };
    }
  }
  if (Object.keys(input.prompt_enhancements ?? {}).some(id => !input.draft.shots.some(shot => shot.id === id) || !compiled.prompts[id] || input.preserve?.shot_ids.includes(id)))
    return { ok: false, code: 'MV_PROMPT_ENHANCEMENT_SCOPE', message: '增强回执必须属于本次实际改动的镜头，不能改写未修改镜头的记录' };
  mkdirSync(prompts, { recursive: true });
  for (const [id, text] of Object.entries(compiled.prompts)) atomic(join(prompts, `${id}.txt`), text);
  const text = JSON.stringify(plan, null, 2);
  atomic(join(dir, "plan.json"), text);
  if (input.prompt_enhancements && Object.keys(input.prompt_enhancements).length) {
    atomic(join(dir, `prompt-enhancements-${sha(text)}.json`), JSON.stringify({ plan_sha256: sha(text), preserved_plan_sha256: input.preserve?.plan_digest ?? null,
      shots: Object.entries(input.prompt_enhancements).map(([id, enhancement_id]) => ({ shot_id: id, enhancement_id,
        motion_prompt_sha256: sha(input.draft.shots.find(shot => shot.id === id)!.motion_prompt), compiled_prompt_sha256: sha(compiled.prompts[id]!) })) }, null, 2));
  }
  return { ok: true, result: { schema: "mv-plan-write-v1", plan_file: join(dir, "plan.json"), prompts_dir: prompts, plan_sha256: sha(text), singer_subject_id: plan.singer?.subject_id ?? null,
    ...(notPreserved.length ? { not_preserved: notPreserved } : {}) } };
}

