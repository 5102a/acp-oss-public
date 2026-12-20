/**
 * The compile half of a rework try (docs/plans/production-autopilot-20261111.md section 8.1, step 5): the model's reply is parsed (a few KB at most), wrapped into the H3 prompt layout the same
 * way the director's prompts are (`mvH3PromptText`: the model writes only what happens, the Runtime adds the layout and the sung lines) and checked with `acp h3 check-prompt`, the request
 * `mv rework` sends. A prompt that does not pass here would be refused by `mv rework` (MV_PROMPT_CHECK_FAILED), so it is an unusable try; nothing is written for it.
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mvH3PromptText, mvPromptCheckRequest } from "@acp/contract";
import { checkPromptOffline, extractJsonObject, type PromptChecker } from "./director.ts";
import { REWORK_REPLY_MAX_BYTES } from "./jobs.ts";

/** The model's answer: what happens (English prose), the camera move and a sentence on what changed. Other fields are ignored. */
function readDraft(value: unknown): { motion_prompt: string; camera: string; changes: string } | { problems: string[] } {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>, text = (key: string): string => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
  const problems: string[] = [];
  if (text("motion_prompt").length < 20 || text("motion_prompt").length > 1500) problems.push("格式不对：motion_prompt 要写 20–1500 字的英文镜头描述");
  if (text("camera").length > 200) problems.push("格式不对：camera 不超过 200 字");
  if (text("changes").length < 2 || text("changes").length > 300) problems.push("格式不对：changes 要用一句中文写这次改了什么（不超过 300 字）");
  return problems.length ? { problems } : { motion_prompt: text("motion_prompt"), camera: text("camera"), changes: text("changes") };
}

/** What the planner puts in the compile job's intent: the reply and the facts of the shot the prompt is checked against. */
export interface ReworkCompileInput {
  reply: string;
  shot_id: string;
  attempt: number;
  performance: "sing" | "act" | "speak";
  lyrics: string[];
  sing: boolean;
  has_person?: boolean;
  length_frames: number;
}
/** Result of one `shots.rework_compile.Sxx.aN` job: the checked prompt file, or the reasons it is unusable. */
export interface ReworkCompileResult {
  schema: "mv-rework-compile-v1";
  shot_id: string;
  attempt: number;
  ok: boolean;
  findings: string[];
  changes: string | null;
  prompt_file: string | null;
  prompt_sha256: string | null;
}

const cut = (text: string): string => text.slice(0, 300);
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function compileReworkReply(input: ReworkCompileInput, runRoot: string, check: PromptChecker = checkPromptOffline): Promise<ReworkCompileResult> {
  const base = { schema: "mv-rework-compile-v1" as const, shot_id: input.shot_id, attempt: input.attempt };
  const bad = (...findings: string[]): ReworkCompileResult => ({ ...base, ok: false, findings: findings.map(cut), changes: null, prompt_file: null, prompt_sha256: null });
  if (Buffer.byteLength(input.reply, "utf8") > REWORK_REPLY_MAX_BYTES) return bad(`回答超过 ${REWORK_REPLY_MAX_BYTES / 1024} KB，已拒收`);
  const json = extractJsonObject(input.reply);
  if ("error" in json) return bad(json.error);
  const parsed = readDraft(json.value);
  if ("problems" in parsed) return bad(...parsed.problems);
  const text = mvH3PromptText({ body: parsed.motion_prompt, camera: parsed.camera, sing: input.sing, has_person: input.has_person, lines: input.lyrics });
  let checked: Awaited<ReturnType<PromptChecker>>;
  try { checked = await check(mvPromptCheckRequest({ performance: input.performance, lyrics: input.lyrics.map(line => ({ text: line })) }, text, input.length_frames)); }
  catch (error) { return bad(`提示词检查没跑成：${error instanceof Error ? error.message : String(error)}`); }
  if (!checked.passed || checked.error_count > 0)
    return bad(`提示词没过 h3 check-prompt（${checked.error_count} 个错误）：${checked.errors.slice(0, 3).map(item => (typeof item === "string" ? item : JSON.stringify(item))).join("；")}`);
  // Written under the run folder like the director's plan files; the same reply gives the same bytes, so a repeated job rewrites the same file.
  const dir = join(runRoot, "director", "rework"), file = join(dir, `${input.shot_id}-a${input.attempt}.txt`), temp = `${file}.tmp-${process.pid}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(temp, text);
  renameSync(temp, file);
  return { ...base, ok: true, findings: [], changes: parsed.changes, prompt_file: file, prompt_sha256: sha(text) };
}
