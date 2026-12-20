import { machineConfig } from '../config/machine.ts';
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { PlatformError, H3RGBMotionInputs, buildH3RGBMotionPrompt, resolveH3RGBPreset, planH3RGBMotionDuration } from "@acp/contract";
import { productionFile, mediaFileSHA } from "./production-media.ts";
import { prepareMotionReference, resolveMotionGeometry, finalizeMotionOriginalAudio } from "./h3-motion-reference.ts";

const execute = promisify(execFile);
export const ACP_TOOL_NAMES = ["check-prompt", "preflight", "probe", "frames", "contact", "verify-frames", "motion-contract", "motion-geometry", "motion-preprocess", "motion-backend", "motion-finalize-audio", "motion-duration-plan"] as const;
export type ACPToolName = typeof ACP_TOOL_NAMES[number];
function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "核对job-root、相对路径及工具输入；未提交生成。", 422); }
function text(input: Record<string, unknown>, key: string): string { const v = input[key]; if (typeof v !== "string" || !v.trim()) fail(`缺少${key}`); return v; }
/** CPU/file diagnostics only. No provider, queue, state database or retry ownership. */
export async function runACPTool(tool: string, raw: unknown, root?: string): Promise<Record<string, unknown>> {
  if (!ACP_TOOL_NAMES.includes(tool as ACPToolName)) fail("未知ACP制作工具");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("工具输入必须为对象");
  const input = raw as Record<string, unknown>;
  if(tool==='motion-duration-plan'){
    if(Object.keys(input).join(',')!=='frames')fail('时长规划只接收真实24fps参考帧数frames');
    return {tool,execution_status:'succeeded',result:planH3RGBMotionDuration(input.frames as number)};
  }
  if(tool==='motion-finalize-audio'){
    if(!root)fail('原音装配必须指定job-root');
    return {tool,execution_status:'succeeded',result:await finalizeMotionOriginalAudio(root,raw)};
  }
  if(tool==="motion-backend") {
    const {ComfyClient}=await import("@acp/adapter-comfyui");const client=new ComfyClient(machineConfig().comfyUrl);
    const health=await client.health();if(!health.ok)return {tool,execution_status:"failed",result:{health}};
    const queue=await client.snapshot("queue"),info=await client.snapshot("object_info");
    const resource_choices=Object.fromEntries(["MiniMaxH3TurboLoRA","LoraLoaderModelOnly"].map(name=>[name,(info[name]?.input?.required?.lora_name?.[0]??[]).filter((x:string)=>/step600|Motion_Repair/i.test(x))]));
    return {tool,execution_status:"succeeded",result:{health,queue_running:queue.queue_running?.map((x:any)=>({prompt_id:x[1],client_id:x[3]?.client_id})),queue_pending:queue.queue_pending?.map((x:any)=>({prompt_id:x[1],client_id:x[3]?.client_id})),node_types:Object.keys(info),resource_choices,scope:"read_only_backend_no_generation"}};
  }
  if(tool==="motion-contract") {
    const parsed=H3RGBMotionInputs.parse(raw);
    return {tool,execution_status:"succeeded",result:{inputs:parsed,derived_preset:resolveH3RGBPreset(parsed.config.preset),scope:"logical_ports_only_no_file_probe_no_generation",media_validation:"pending",workflow_binding_validation:"pending"}};
  }
  if(tool==="motion-geometry") return {tool,execution_status:"succeeded",result:resolveMotionGeometry(raw)};
  if(tool==="motion-preprocess") {
    if(!root)fail("动作迁移预处理必须指定job-root");
    return {tool,execution_status:"succeeded",result:await prepareMotionReference(root,raw)};
  }
  const worker = (name: string) => fileURLToPath(new URL(`./workers/${name}`, import.meta.url));
  let command = "python", args: string[], identity: Record<string, unknown> = {};
  if (tool === "check-prompt") {
    const promptFormat = input.prompt_format ?? "standard";
    if (!["standard", "natural_language"].includes(String(promptFormat))) fail("prompt_format须为standard或natural_language");
    if (promptFormat === "natural_language" && input.profile !== undefined) fail("固定模板profile不能使用自然语言标签校验模式");
    if(input.profile!==undefined&&input.profile!=="h3-rgb-four-ref")fail("未知提示词校验profile");
    if(input.grammar===true){if(input.profile!==undefined)fail("语法目录不使用固定模板profile");args=["-X","utf8",worker("h3_prompt_validator.py"),"--json","--grammar"];}
    else {
      const prompt = text(input, "text"); if (prompt.length > 100000) fail("提示词过长：ACP工具输入预算100000字符，并非模型官方上限");
      args = ["-X", "utf8", worker("h3_prompt_validator.py"), "--json", "--text", prompt, "--prompt-format", String(promptFormat)];
      if(input.duration_seconds!==undefined){if(typeof input.duration_seconds!=="number"||!Number.isFinite(input.duration_seconds)||input.duration_seconds<=0)fail("duration_seconds须为正有限数");args.push("--duration",String(input.duration_seconds));}
      if(input.include_ast===true)args.push("--ast");
      if(input.language_policy!==undefined){if(!["review","official_en"].includes(String(input.language_policy)))fail("language_policy无效");args.push("--language-policy",String(input.language_policy));}
      if(input.strict===true)args.push("--strict");
      let counts=input.reference_counts;
      if(input.profile==="h3-rgb-four-ref"){
        const {H3MotionPromptResources}=await import("@acp/contract");const r=H3MotionPromptResources.parse(input.resources??{});
        const derived={Picture:Number(r.first_frame)+Number(r.character_card),Video:Number(r.reference_video),Audio:Number(r.original_audio)};
        if(counts!==undefined&&JSON.stringify(counts)!==JSON.stringify(derived)){
          // Order of JSON keys is irrelevant; values must agree with the fixed role slots.
          if(!counts||typeof counts!=="object"||Array.isArray(counts)||Object.keys(counts).length!==3||Object.entries(derived).some(([k,v])=>(counts as any)[k]!==v))fail("固定模板素材数量与resources不一致");
        }
        counts=derived;
      }
      if(counts!==undefined)args.push("--reference-counts",JSON.stringify(counts));
      if(input.source_dialogues!==undefined)args.push("--source-dialogues",JSON.stringify(input.source_dialogues));
    }
  } else {
    if (!root) fail("媒体/文件工具必须指定job-root");
    const base = realpathSync(root);
    if (tool === "preflight") {
      const contract = productionFile(base, text(input, "contract"));
      args = ["-X", "utf8", worker("segment_consistency_guard.py"), "--mode", "preflight", "--contract", contract, "--project-root", base];
      identity = { contract_sha256: mediaFileSHA(contract), scope: "structural_preflight_not_media_acceptance" };
    } else if (tool === "probe") {
      const source = productionFile(base, text(input, "source"));
      command = "ffprobe"; args = ["-v", "error", "-show_streams", "-show_format", "-of", "json", source];
      identity = { source_sha256: mediaFileSHA(source), scope: "container_probe_not_full_decode_or_semantic_review" };
    } else {
      const output = resolve(base, text(input, "output"));
      if (!output.startsWith(base + sep)) fail("输出必须处于job-root内");
      // Existing ancestors must also stay inside root, including symlink/junction paths.
      let ancestor = output; while (!existsSync(ancestor)) { const parent = resolve(ancestor, ".."); if (parent === ancestor) fail("输出路径无有效父目录"); ancestor = parent; }
      const actual = realpathSync(ancestor); if (actual !== base && !actual.startsWith(base + sep)) fail("输出路径链接越界");
      const core = fileURLToPath(new URL("../../../../scripts/motion_keyframes.py", import.meta.url));
      if (tool === "verify-frames") args = ["-X", "utf8", core, "verify", "--output", output];
      else {
        const source = productionFile(base, text(input, "source"));
        const mode = input.mode ?? "uniform"; if (!["uniform", "timestamps", "adaptive"].includes(String(mode))) fail("非法抽帧模式");
        args = ["-X", "utf8", core, "extract", "--input", source, "--output", output, "--mode", String(mode)];
        if (input.interval !== undefined) { if (typeof input.interval !== "number" || !Number.isFinite(input.interval) || input.interval <= 0) fail("interval必须为正有限数"); args.push("--interval", String(input.interval)); }
        if (input.timestamps !== undefined) { if (!Array.isArray(input.timestamps) || !input.timestamps.length || input.timestamps.some(v => typeof v !== "number" || !Number.isFinite(v) || v < 0)) fail("timestamps必须为有限非负时码数组"); args.push("--timestamps", input.timestamps.join(",")); }
        for(const [key,flag,maximum] of [["max_frames_per_sheet","--max-frames-per-sheet",64],["max_sheets","--max-sheets",8]] as const){const v=input[key];if(v!==undefined){if(typeof v!=="number"||!Number.isInteger(v)||v<1||v>maximum)fail(`${key}预算无效`);args.push(flag,String(v));}}
        if(input.balanced_pages!==undefined){if(typeof input.balanced_pages!=="boolean")fail("balanced_pages须布尔值");if(input.balanced_pages)args.push("--balanced-pages");}
        if(input.analysis_fps!==undefined){if(typeof input.analysis_fps!=="number"||!Number.isFinite(input.analysis_fps)||input.analysis_fps<=0||input.analysis_fps>240)fail("analysis_fps无效");args.push("--analysis-fps",String(input.analysis_fps));}
        if (mode === "timestamps" && input.timestamps === undefined) fail("timestamps模式必须提供时间戳");
        identity = { source_sha256: mediaFileSHA(source), scope: "sampled_frames_and_contact_sheets_not_semantic_review" };
      }
    }
  }
  let stdout: string, exitCode = 0;
  try { ({ stdout } = await execute(command, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })); }
  catch (error) { const e = error as { stdout?: string; stderr?: string; code?: number }; stdout = e.stdout ?? ""; exitCode = typeof e.code === "number" ? e.code : 1; if (!stdout.trim()) fail(`制作工具执行失败：${(e.stderr ?? "worker不可用").slice(-1500)}`); }
  let result: unknown; try { result = JSON.parse(stdout); } catch { fail("worker没有返回合法JSON"); }
  if(tool==="check-prompt"&&input.profile==="h3-rgb-four-ref"){
    const r=result as Record<string,any>;
    const templateMatched=text(input,"text").replaceAll("\r\n","\n").trim()===buildH3RGBMotionPrompt(input.duration_seconds===undefined?10:Number(input.duration_seconds),input.resources as any);
    const errors=[...(r.errors??[]),...(templateMatched?[]:[{code:"FIXED_TEMPLATE_MISMATCH",message:"四素材简化提示词与固定模板不同"}])];
    result={...r,profile:input.profile,template_matched:templateMatched,passed:r.passed===true&&templateMatched,error_count:errors.length,errors,scope:"fixed_template_and_ast_no_media_acceptance"};
    if(!(result as any).passed)exitCode=1;
  }
  return { tool, execution_status: exitCode === 0 ? "succeeded" : "failed", worker_exit_code: exitCode, ...identity, result };
}

