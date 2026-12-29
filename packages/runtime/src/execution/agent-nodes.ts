import { createHash } from "node:crypto";
import { ScreenwritingService } from "../features/screenwriting/service.ts";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PlatformError, type AgentMentionRef, type GraphNode } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { SubjectService } from "../assets/subject-service.ts";
import type { AgentService } from "../agent/agent-service.ts";
import { downloadPublicMedia, publicMediaSource, searchCommons } from "../media/browser-collector.ts";
import { intParam, mediaInfo, mimeExtension } from "./deterministic-tools.ts";
import type { PortMaterial } from "./node-execution.ts";
import type { NodeOutputs } from "./node-execution.ts";
import { StylistCliRunner } from "./stylist-cli-runner.ts";
import { NativeStylistRunner } from "./native-stylist-runner.ts";
import { readStylistOutputs, type StylistEvidence, type StylistOption } from "./stylist-outputs.ts";
import { executeNativeAVReview } from "../media/native-av-review.ts";
import type { OmniGatewayReviewer } from "../media/omni-gateway-reviewer.ts";
import { assertZeroPaidAllowed } from "./zero-paid-guard.ts";

const execFileAsync = promisify(execFile);
export type JudgeAgentRoute={agent:AgentService;adapterIdentity:string;beforeModel:()=>Promise<void>|void;canObserve:(mime:string)=>boolean;omni?:OmniGatewayReviewer};
/** `mode` is passed only for native_av judges; an "all"-scoped review route serves only that mode. */
export type JudgeAgentResolver=(projectId:string,mode?:'native_av')=>JudgeAgentRoute|undefined;

/** Agent interaction/structured evidence; no graph material commits happen here. */
export class AgentNodeExecutor {
  private judgeAgentResolver?:JudgeAgentResolver;
  setJudgeAgentResolver(resolver:JudgeAgentResolver):void{this.judgeAgentResolver=resolver;}
  constructor(private readonly runtime: RuntimeService, private readonly subjects: SubjectService, private readonly agent: AgentService | undefined,
    private readonly previousRun: (projectId: string, node: GraphNode) => { outputs_json: string } | undefined, private readonly stylistCli?: StylistCliRunner,
    private readonly nativeStylist?: NativeStylistRunner) {}

  async executeBrowserAgent(node: GraphNode, inputs: Record<string, PortMaterial>): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    assertZeroPaidAllowed("image_search", "AgentNodeExecutor.executeBrowserAgent");
    const request = (inputs.target_url?.bytes.toString("utf8") ?? String(node.params.search_query ?? node.params.target_url ?? "")).trim();
    if (!request) throw new PlatformError("VALIDATION_FAILED", "素材采集缺少网址或搜索词", "连接目标文本，填写 Commons 搜索词或公共媒体直链。", 422);
    const direct = request.startsWith("https://");
    let directTitle = "公共素材";
    const source = direct ? publicMediaSource(request) : null;
    if (direct) {
      try { directTitle = decodeURIComponent(new URL(request).pathname.split("/").at(-1) || directTitle); }
      catch { throw new PlatformError("VALIDATION_FAILED", "素材网址无效", "使用真实公共媒体 URL。", 422); }
    }
    const candidates = direct ? [{ id: createHash("sha256").update(request).digest("hex").slice(0, 16), title: directTitle, source_page: source!.sourcePage, media_url: request, preview_url: request, mime_type: "", size_bytes: 0, source_sha1: "" }] : await searchCommons(request);
    const selectedUrl = String(node.params.selected_candidate_url ?? "").trim();
    if (selectedUrl && !candidates.some((entry) => entry.media_url === selectedUrl)) throw new PlatformError("GRAPH_CONFLICT", "选中素材不在当前搜索结果中", "重新搜索并选择列表中的候选素材。", 409);
    const chosen = direct ? candidates[0] : candidates.find((entry) => entry.media_url === selectedUrl);
    const output: Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }> = {};
    if (chosen) {
      const asset = await downloadPublicMedia(chosen.media_url);
      chosen.mime_type = asset.mime;
      chosen.size_bytes = asset.bytes.length;
      output[asset.mime.startsWith("image/") ? "media_image" : "media_video"] = { bytes: asset.bytes, mime: asset.mime, metadata: { source_page: chosen.source_page, source_url: chosen.media_url, source_sha1: chosen.source_sha1, source_sha256: asset.sha256, collector: source?.source ?? "wikimedia_commons", title: chosen.title } };
    }
    const manifest = { schema_version: 1, source: source?.source ?? "wikimedia_commons", request, searched_at: new Date().toISOString(), selected_candidate_url: chosen?.media_url ?? null, candidates };
    output.candidates = { bytes: Buffer.from(JSON.stringify(manifest, null, 2)), mime: "application/vnd.acp.browser-candidates+json", metadata: { collector: source?.source ?? "wikimedia_commons", candidate_count: candidates.length, selected_candidate_url: chosen?.media_url ?? null } };
    return output;
  }

  async executeWriterAgent(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>): Promise<Record<string, { bytes: Buffer; mime: string; metadata: Record<string, unknown> }>> {
    assertZeroPaidAllowed("llm_gateway", "AgentNodeExecutor.executeWriterAgent");
    if (process.env.ACP_REAL_ONLY !== "1" || !this.agent) throw new PlatformError("ADAPTER_UNAVAILABLE", "编剧节点需要真实 Agent 模型", "配置真实模型网关后运行。", 503);
    return new ScreenwritingService(this.runtime).runBound({ projectId, kind: "short_video", key: `canvas:${node.id}:${createHash("sha256").update(JSON.stringify({ params: node.params, theme: inputs.theme?.material_id, previous: this.previousRun(projectId, node) })).digest("hex")}`, title: node.title, stage: "script", prompt: inputs.theme?.bytes.toString("utf8") ?? "" },
      prompt => this.writeScript(projectId, node, inputs, prompt === (inputs.theme?.bytes.toString("utf8") ?? "") ? "" : prompt), outputs => outputs.script!.bytes.toString("utf8"));
  }
  private async writeScript(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, policy: string): Promise<Record<string, { bytes: Buffer; mime: string; metadata: Record<string, unknown> }>> {
    type WriterShot = { id: string; duration_seconds: number; scene: string; action: string; dialogue: string };
    type WriterScript = { title: string; outline: string; shots: WriterShot[] };
    const theme = inputs.theme?.bytes.toString("utf8").trim() ?? "";
    if (!theme || theme.length > 4000) throw new PlatformError("VALIDATION_FAILED", "编剧主题须为 1–4000 字", "连接有实际正文的主题文本节点。", 422);
    const duration = intParam(node, "duration_seconds", 30, 5, 300);
    const instruction = String(node.params.revision_instruction ?? "").trim();
    if (instruction.length > 2000) throw new PlatformError("VALIDATION_FAILED", "分段修改要求不能超过 2000 字", "缩短修改要求。", 422);
    const refs: AgentMentionRef[] = [];
    const subjectId = String(node.params.subject_id ?? "").trim();
    if (subjectId) {
      const subject = this.subjects.getSubject(subjectId);
      refs.push({ ref_type: "subject", subject_id: subjectId, label: subject.name, kind: subject.kind });
    }
    const referenceIds = node.params.reference_material_ids;
    if (referenceIds !== undefined && (!Array.isArray(referenceIds) || referenceIds.length > 5 || referenceIds.some((id) => typeof id !== "string"))) {
      throw new PlatformError("VALIDATION_FAILED", "编剧参考素材最多 5 个且须为素材 ID", "从资产库选择实际参考素材。", 422);
    }
    for (const id of (referenceIds ?? []) as string[]) {
      const asset = this.runtime.getMaterialV2(id);
      refs.push({ ref_type: "material", material_id: id, label: String(asset.metadata_json?.name ?? id), kind: asset.type_id });
    }
    let previous = "";
    let previousScript: WriterScript | null = null;
    let previousMaterialId: string | null = null;
    let targetIndex = -1;
    if (instruction) {
      const prior = this.previousRun(projectId, node);
      if (!prior) throw new PlatformError("TASK_NOT_RUNNABLE", "尚无可分段修改的前一版剧本", "先生成第一版剧本。", 422);
      const outputs = JSON.parse(prior.outputs_json) as Record<string, string>;
      if (!outputs.script) throw new PlatformError("GRAPH_INVALID", "前一版没有剧本输出", "先运行编剧节点。", 422);
      previousMaterialId = outputs.script;
      const savedScript = this.runtime.getMaterialV2(outputs.script).metadata_json?.structured_script as WriterScript | undefined;
      if (!savedScript || !Array.isArray(savedScript.shots) || !savedScript.shots.length) throw new PlatformError("GRAPH_INVALID", "前一版缺少结构化剧本", "先用当前编剧节点重新生成第一版。", 422);
      previousScript = savedScript;
      const target = instruction.match(/第\s*([一二三四五六七八1-8])\s*(?:个)?镜头|shot[_\s-]*0?([1-8])/i);
      const ordinal = target?.[1] ?? target?.[2];
      const numeric = ordinal && /\d/.test(ordinal) ? Number(ordinal) : ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8 } as Record<string, number>)[ordinal ?? ""];
      targetIndex = numeric ? numeric - 1 : -1;
      if (targetIndex < 0 || targetIndex >= savedScript.shots.length) throw new PlatformError("VALIDATION_FAILED", "分段修改须明确第几个镜头", "例如填写“只修改第二镜头：……”。", 422);
      previous = JSON.stringify(savedScript).slice(0, 12000);
    }
    const message = [policy,
      "你是中文短剧编剧。请根据真实主题与显式引用生成可拍摄、动作具体的分镜剧本。",
      `主题：${theme}`,
      `目标时长：${duration} 秒。`,
      `制作要求：${String(node.params.goal_template ?? "").slice(0, 1200)}`,
      previous ? `前一版结构化剧本：\n${previous}\n本次只修改镜头 ${targetIndex + 1}，其他镜头会由平台锁定，不允许你改动。修改要求：${instruction}` : "",
      '只输出一个可被 JSON.parse 解析的 JSON 对象，不要 Markdown 代码围栏。键名必须为 title、outline、shots；shots 是 2–8 个对象，每个对象含 id、duration_seconds、scene、action、dialogue。duration_seconds 必须是数字，dialogue 可为空字符串，其他字段须为非空字符串。所有叙事中的引号用中文书名号或单引号，不要在 JSON 字符串中使用未转义的双引号。',
      "outline 是有起承转合的完整故事大纲；每个镜头动作可执行、台词可读。镜头总时长尽量贴近目标时长。",
    ].filter(Boolean).join("\n\n");
    const session = await this.agent!.createSession(projectId, `编剧节点 ${node.id}`);
    let response = await this.agent!.stepSession(session.session_id, { text: message, refs });
    let script: { title?: unknown; outline?: unknown; shots?: unknown } = {};
    let parsed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = response.reply_text.trim();
      const opening = raw.indexOf("{");
      const closing = raw.lastIndexOf("}");
      if (opening >= 0 && closing > opening) {
        try { script = JSON.parse(raw.slice(opening, closing + 1)) as typeof script; parsed = true; break; }
        catch { /* Ask the same real model to repair its own serialization. */ }
      }
      if (attempt < 2) response = await this.agent!.stepSession(session.session_id, { text: "你上一条输出不是合法 JSON。请保持故事内容和镜头完全不变，只修复 JSON 语法：转义字符串内的双引号，duration_seconds 用数字。只输出完整合法 JSON 对象。" });
    }
    if (!parsed) throw new PlatformError("GRAPH_INVALID", "真实编剧模型连续返回无法解析的 JSON", "缩短主题或调整编剧要求后重试。", 502);
    const shots = script!.shots;
    if (typeof script!.title !== "string" || !script!.title.trim() || typeof script!.outline !== "string" || !script!.outline.trim() || !Array.isArray(shots) || shots.length < 2 || shots.length > 8 || shots.some((shot) => !shot || typeof shot !== "object" || typeof shot.id !== "string" || !shot.id.trim() || !Number.isFinite(Number(shot.duration_seconds)) || Number(shot.duration_seconds) <= 0 || typeof shot.scene !== "string" || !shot.scene.trim() || typeof shot.action !== "string" || !shot.action.trim() || typeof shot.dialogue !== "string")) {
      throw new PlatformError("GRAPH_INVALID", "真实编剧模型剧本缺少大纲或有效镜头字段", "重试或缩小编剧任务。", 502);
    }
    let typedShots = (shots as Array<{ id: string; duration_seconds: number | string; scene: string; action: string; dialogue: string }>).map((shot) => ({ ...shot, duration_seconds: Number(shot.duration_seconds) }));
    if (previousScript) {
      const baseShot = previousScript.shots[targetIndex]!;
      let changedShot = typedShots.find((shot) => shot.id === baseShot.id) ?? typedShots[targetIndex];
      const changed = (shot: WriterShot | undefined) => Boolean(shot && (shot.scene !== baseShot.scene || shot.action !== baseShot.action || shot.dialogue !== baseShot.dialogue));
      if (!changed(changedShot)) {
        response = await this.agent!.stepSession(session.session_id, { text: `你刚才没有修改第 ${targetIndex + 1} 镜头。请只输出这个镜头的 JSON 对象，字段 id、duration_seconds、scene、action、dialogue。id 保持 ${baseShot.id}，时长保持 ${baseShot.duration_seconds} 秒。旧镜头：${JSON.stringify(baseShot)}。修改要求：${instruction}。action 或 dialogue 必须体现实质变化，不要输出其他镜头。` });
        for (let attempt = 0; attempt < 2; attempt++) {
          const raw = response.reply_text;
          try {
            const replacement = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as WriterShot;
            if (replacement.id === baseShot.id && typeof replacement.scene === "string" && typeof replacement.action === "string" && typeof replacement.dialogue === "string" && changed(replacement)) { changedShot = replacement; break; }
          } catch { /* Ask the same real model to repair serialization. */ }
          if (attempt === 0) response = await this.agent!.stepSession(session.session_id, { text: `只返回一个合法 JSON 镜头对象，不要包含未转义双引号。务必按要求改写 ${baseShot.id}：${instruction}` });
        }
      }
      if (!changed(changedShot)) throw new PlatformError("GRAPH_INVALID", "真实编剧模型未按要求修改指定镜头", "明确修改目标并重试。", 502);
      typedShots = previousScript.shots.map((shot, index) => index === targetIndex ? { ...changedShot!, id: baseShot.id, duration_seconds: baseShot.duration_seconds } : shot);
      script = { ...previousScript, shots: typedShots };
    } else {
      script!.shots = typedShots;
    }
    const totalDuration = typedShots.reduce((sum, shot) => sum + shot.duration_seconds, 0);
    if (Math.abs(totalDuration - duration) > Math.max(10, duration * 0.5)) throw new PlatformError("GRAPH_INVALID", "真实剧本镜头时长与目标差距过大", "让编剧按指定时长重新规划。", 502);
    const finalScript = script as WriterScript;
    const markdown = [`# ${finalScript.title.trim()}`, "", "## 故事大纲", finalScript.outline.trim(), "", ...typedShots.flatMap((shot) => [`## 镜头 ${shot.id} · ${shot.duration_seconds} 秒`, `场景：${shot.scene}`, `动作：${shot.action}`, `台词：${shot.dialogue || "（无）"}`, ""])].join("\n");
    const saved = this.agent!.getSession(session.session_id);
    const assistantMessage = saved?.messages.filter((item) => item.role === "assistant").at(-1);
    return { script: { bytes: Buffer.from(markdown, "utf8"), mime: "text/markdown", metadata: {
      adapter: "anthropic-local-gateway", agent_session_id: session.session_id,
      provider_request_id: assistantMessage?.metadata?.provider_request_id ?? null,
      model: assistantMessage?.metadata?.model ?? null,
      theme_material_id: inputs.theme!.material_id,
      subject_id: subjectId || null, reference_material_ids: (referenceIds ?? []) as string[],
      duration_seconds: totalDuration, revision_instruction: instruction || null,
      revision_base_material_id: previousMaterialId, changed_shot_id: previousScript ? previousScript.shots[targetIndex]?.id : null,
      structured_script: finalScript,
    } } };
  }

  async executeDirectorAgent(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>): Promise<Record<string, { bytes: Buffer; mime: string; metadata: Record<string, unknown> }>> {
    type Task = { id: string; role: string; description: string; depends_on: string[]; output_type: string; estimated_gpu_minutes: number };
    type Plan = { goal_summary: string; deliverable: string; visual_prompt: string; tasks: Task[]; risks: string[] };
    if (process.env.ACP_REAL_ONLY !== "1" || !this.agent) throw new PlatformError("ADAPTER_UNAVAILABLE", "总控导演需要真实 Agent 模型", "配置真实模型网关。", 503);
    const instruction = inputs.instruction?.bytes.toString("utf8").trim() ?? "";
    if (!instruction || instruction.length > 5000) throw new PlatformError("VALIDATION_FAILED", "导演任务须为 1–5000 字真实文本", "连接明确的创作目标文本。", 422);
    const duration = intParam(node, "duration_seconds", 30, 5, 300);
    const subjectId = String(node.params.subject_id ?? "").trim();
    const refs: AgentMentionRef[] = [];
    if (subjectId) { const subject = this.subjects.getSubject(subjectId); refs.push({ ref_type: "subject", subject_id: subjectId, label: subject.name, kind: subject.kind }); }
    const session = await this.agent.createSession(projectId, `总控导演节点 ${node.id}`);
    const prompt = `你是 AI 短片总控导演。请给出可执行任务依赖与 GPU 时间估算，不要宣称尚未执行的工作已完成。目标：${instruction}\n时长 ${duration} 秒。要求：${String(node.params.goal_template ?? "").slice(0, 500)}\n只输出一行简短合法 JSON，总长度尽量低于 1800 字符。对象字段：goal_summary（20字内）、deliverable（20字内）、visual_prompt（50–100词英文产品首帧提示词）、tasks（恰好6项，role 顺序为 writer、stylist、image、video、timeline、judge）、risks（最多2条，每条30字内）。每个 task 的字段固定为 id（T1至T6）、role、description（40字内）、depends_on（任务 ID 数组）、output_type（简短英文）、estimated_gpu_minutes（非负数字）。不要写具体长篇镜头，不要解释，不要代码围栏。预算是估算。`;
    let reply = await this.agent.stepSession(session.session_id, { text: prompt, refs });
    let plan: Plan | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = reply.reply_text;
      try {
        const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Plan;
        if (typeof parsed.goal_summary === "string" && parsed.goal_summary.trim() && typeof parsed.deliverable === "string" && parsed.deliverable.trim() && typeof parsed.visual_prompt === "string" && parsed.visual_prompt.trim().length >= 20 && parsed.visual_prompt.length <= 1800 && Array.isArray(parsed.tasks) && parsed.tasks.length >= 5 && parsed.tasks.length <= 12 && Array.isArray(parsed.risks) && parsed.risks.every((risk) => typeof risk === "string") && parsed.tasks.every((task) => task && typeof task.id === "string" && typeof task.role === "string" && typeof task.description === "string" && typeof task.output_type === "string" && Array.isArray(task.depends_on) && task.depends_on.every((id) => typeof id === "string") && Number.isFinite(task.estimated_gpu_minutes) && task.estimated_gpu_minutes >= 0) && ["writer", "image", "video", "timeline", "judge"].every((role) => parsed.tasks.some((task) => task.role === role)) && new Set(parsed.tasks.map((task) => task.id)).size === parsed.tasks.length) { plan = parsed; break; }
      } catch { /* Repair via the same real model session. */ }
      if (attempt < 2) reply = await this.agent.stepSession(session.session_id, { text: "上一条被截断或不是合法 JSON。请大幅压缩内容，生成全新完整 JSON，少于 1600 字符；6个任务各描述20字内，risks最多2条。务必闭合所有括号和引号，只输出 JSON。" });
    }
    if (!plan) throw new PlatformError("GRAPH_INVALID", "真实导演模型未返回有效任务规划", "缩短创作目标后重试。", 502);
    const taskIds = new Set(plan.tasks.map((task) => task.id));
    if (plan.tasks.some((task) => task.depends_on.some((id) => !taskIds.has(id) || id === task.id))) throw new PlatformError("GRAPH_INVALID", "导演任务依赖指向无效节点", "重新规划任务依赖。", 502);
    const subWriter: GraphNode = { id: `${node.id}:writer-subtask`, kind: "agent", title: "导演分派编剧", params: { type_id: "agent.writer", duration_seconds: duration, goal_template: plan.goal_summary, ...(subjectId ? { subject_id: subjectId } : {}) }, ports: [{ name: "theme", kind: "scalar.text", direction: "in", required: true }, { name: "script", kind: "scalar.text", direction: "out", required: false }] };
    const writer = await this.executeWriterAgent(projectId, subWriter, { theme: inputs.instruction! });
    const script = writer.script!;
    const structured = script.metadata.structured_script as { title: string; shots: Array<{ id: string; duration_seconds: number; scene: string; action: string; dialogue: string }> };
    let at = 0;
    const clips = structured.shots.map((shot) => { const clip = { id: `shot-${shot.id}`, text: `${shot.scene}｜${shot.action}${shot.dialogue ? `｜台词：${shot.dialogue}` : ""}`, at_seconds: at, duration_seconds: shot.duration_seconds }; at += shot.duration_seconds; return clip; });
    const timeline = { schema_version: 1, title: structured.title, draft_requires_video: true, tracks: [{ id: "director-storyboard", kind: "subtitle", clips }], duration_seconds: at, source_instruction_material_id: inputs.instruction!.material_id };
    const saved = this.agent.getSession(session.session_id);
    const modelMessage = saved?.messages.filter((item) => item.role === "assistant").at(-1);
    const planRecord = { ...plan, schema_version: 1, estimated_total_gpu_minutes: Number(plan.tasks.reduce((sum, task) => sum + task.estimated_gpu_minutes, 0).toFixed(2)), budget_is_estimate: true, executed_subtasks: [{ role: "writer", status: "succeeded", agent_session_id: script.metadata.agent_session_id, provider_request_id: script.metadata.provider_request_id, output_sha256: createHash("sha256").update(script.bytes).digest("hex") }], pending_roles: plan.tasks.filter((task) => task.role !== "writer").map((task) => task.role), source_instruction_material_id: inputs.instruction!.material_id, director_agent_session_id: session.session_id, director_provider_request_id: modelMessage?.metadata?.provider_request_id ?? null };
    return {
      plan: { bytes: Buffer.from(JSON.stringify(planRecord, null, 2), "utf8"), mime: "application/vnd.acp.director+json", metadata: { adapter: "anthropic-local-gateway", agent_session_id: session.session_id, provider_request_id: planRecord.director_provider_request_id, writer_provider_request_id: script.metadata.provider_request_id, estimated_gpu_minutes: planRecord.estimated_total_gpu_minutes, structured_plan: planRecord } },
      script: { bytes: script.bytes, mime: "text/markdown", metadata: { ...script.metadata, director_node_id: node.id, director_agent_session_id: session.session_id, director_provider_request_id: planRecord.director_provider_request_id } },
      timeline: { bytes: Buffer.from(JSON.stringify(timeline, null, 2), "utf8"), mime: "application/vnd.acp.timeline+json", metadata: { director_node_id: node.id, source_script_sha256: createHash("sha256").update(script.bytes).digest("hex"), draft_requires_video: true, clip_count: clips.length, duration_seconds: at } },
    };
  }

  async executeStylistAgent(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, runId: string, signal?: AbortSignal): Promise<NodeOutputs> {
    type Option = StylistOption;
    if (!this.nativeStylist) throw new PlatformError("ADAPTER_UNAVAILABLE", "ACP原生造型执行器未接入", "完成Runtime原生执行器配置后重试。", 503);
    if (process.env.ACP_REAL_ONLY !== "1" || !this.agent) throw new PlatformError("ADAPTER_UNAVAILABLE", "造型总监需要真实 Agent 模型", "配置真实模型网关。", 503);
    const subjectId = String(node.params.subject_id ?? "").trim();
    const subjectVersion = node.params.subject_version == null || node.params.subject_version === "" ? null : Number(node.params.subject_version);
    if (subjectVersion !== null && (!Number.isInteger(subjectVersion) || subjectVersion < 1)) throw new PlatformError("VALIDATION_FAILED", "造型参考主体版本无效", "选择已有主体版本。", 422);
    const subject = subjectId ? subjectVersion === null ? this.subjects.getSubject(subjectId) : this.subjects.getSubjectVersion(subjectId, subjectVersion) : null;
    const character = inputs.character?.bytes.toString("utf8").trim() ?? "";
    if (!character && !subject) throw new PlatformError("PAUSE_MISSING_MATERIAL", "造型总监缺少人物设定", "连接角色文本或选择主体。", 422);
    const model = String(node.params.model ?? "krea");
    if (!(["krea"] as string[]).includes(model)) throw new PlatformError("VALIDATION_FAILED", "资产模型只支持 krea", "选择已注册的模型。", 422);
    const refs: AgentMentionRef[] = [];
    if (subject && subjectVersion === null) refs.push({ ref_type: "subject", subject_id: subject.subject_id, label: subject.name, kind: subject.kind });
    if (subject?.cover_material_id && subjectVersion !== null) refs.push({ ref_type: "material", material_id: subject.cover_material_id, label: `${subject.name} v${subject.version} 主参考`, kind: "image" });
    if (inputs.ref_image) refs.push({ ref_type: "material", material_id: inputs.ref_image.material_id, label: "造型参考图", kind: "image" });
    const session = await this.agent.createSession(projectId, `造型总监节点 ${node.id}`);
    const brief = [character, subject ? `主体：${subject.name}；${subject.description}；特征：${subject.traits.join("、")}` : "", String(node.params.goal_template ?? "")].filter(Boolean).join("\n").slice(0, 5000);
    const instruction = `你是专业服装及发型造型总监。请根据人物设定动态设计四个明显不同的资产方案：前两个是服装，后两个是发型。\n人物设定：${brief}\n只输出合法 JSON 对象，键 options 是恰好四个对象的数组，顺序为 costume、costume、hairstyle、hairstyle。每项必须有 type、name、prompt、tags、category 字符串。prompt 用具体英文描述版型、面料、颜色或发色、卷度与结构，不要空泛形容；tags 用英文逗号分隔。服装必须展示于无面专业服装人台；发型必须展示于无面素体发模头雕。商业棚拍、白色背景、竖屏9:16。不要真人模特或可识别五官，不要代码围栏。`;
    let answer = await this.agent.stepSession(session.session_id, { text: instruction, refs });
    let options: Option[] | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = answer.reply_text;
      try {
        const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { options?: Option[] };
        if (Array.isArray(parsed.options) && parsed.options.length === 4 && parsed.options.every((item, index) => item?.type === (index < 2 ? "costume" : "hairstyle") && [item.name, item.prompt, item.tags, item.category].every((value) => typeof value === "string" && value.trim().length >= 3) && item.prompt.length <= 1600)) { options = parsed.options; break; }
      } catch { /* Ask the same real model to repair malformed serialization. */ }
      if (attempt < 2) answer = await this.agent.stepSession(session.session_id, { text: "刚才不是符合要求的 JSON。请保持设计内容，修复 JSON 语法，并确保 options 为前两项 costume、后两项 hairstyle，五个字段均为非空字符串。只输出完整 JSON 对象。" });
    }
    if (!options) throw new PlatformError("GRAPH_INVALID", "真实造型模型未返回四个有效方案", "缩短人物设定后重试。", 502);
    signal?.throwIfAborted();
    await this.runtime.ensureLocalGpuReady(signal);
    signal?.throwIfAborted();
    const saved = this.agent.getSession(session.session_id);
    const assistantMessage = saved?.messages.filter((item) => item.role === "assistant").at(-1);
    const evidence: StylistEvidence = { options, subject_id: subjectId || null, subject_version: subject?.version ?? null,
      character, project_id: projectId, ref_image_material_id: inputs.ref_image?.material_id ?? null,
      ref_image_sha256: inputs.ref_image ? createHash("sha256").update(inputs.ref_image.bytes).digest("hex") : null,
      agent_session_id: session.session_id, provider_request_id: assistantMessage?.metadata?.provider_request_id ?? null };
    const outputs = await this.nativeStylist.run(runId, evidence, signal);
    signal?.throwIfAborted();
    return outputs;
  }

  async recoverStylistAgent(runId: string): Promise<NodeOutputs | null> {
    if (this.nativeStylist?.owns(runId)) return this.nativeStylist.recover(runId);
    if (!this.stylistCli) throw new PlatformError("ADAPTER_UNAVAILABLE", "造型 CLI 持久执行器未接入", "核对 Runtime 执行器配置。", 503);
    const context = await this.stylistCli.recover(runId);
    return context ? readStylistOutputs(context.output_dir, context.evidence as unknown as StylistEvidence) : null;
  }

  async executeJudgeAgent(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, runId?: string): Promise<Record<string, { bytes: Buffer; mime: string; metadata: Record<string, unknown> }>> {
    const nativeAV=node.params.review_mode==='native_av';
    const reviewRoute=nativeAV?this.judgeAgentResolver?.(projectId,'native_av'):this.judgeAgentResolver?.(projectId),judgeAgent=reviewRoute?.agent??this.agent;
    if (nativeAV) return executeNativeAVReview(this.runtime, this.subjects, reviewRoute, projectId, node, inputs, runId);
    if (process.env.ACP_REAL_ONLY !== "1" || !judgeAgent) throw new PlatformError("ADAPTER_UNAVAILABLE", "Judge 节点需要真实 Agent 模型", "配置本项目独立真实评审执行器。", 503);
    const candidate = inputs.candidate;
    if (!candidate || !/^(image|video|audio)\//.test(candidate.mime_type)) throw new PlatformError("VALIDATION_FAILED", "Judge 必须连接真实图片、视频或音频", "连接可解码候选素材。", 422);
    if(reviewRoute){await reviewRoute.beforeModel();if(!reviewRoute.canObserve(candidate.mime_type))throw new PlatformError('ADAPTER_UNAVAILABLE','cannot_judge：OMP评审执行器未具备候选音视频的完整实际观察能力','保留原媒体与代码核验，升级可信用户裁决；不回退其他模型或宣称机器通过。',503);}
    // shortcut: generic references contain only ASR/frames; admit audio/video only after complete source-bound observation receipts are integrated.
    if (/^(audio|video)\//.test(candidate.mime_type)) throw new PlatformError('ADAPTER_UNAVAILABLE', 'cannot_judge：普通 Judge 缺少完整音视频实际观察证据，转写或抽帧不能代替完整听审与观看', '保留不可判断结果；如需完整音画审核，请显式选择已有 native_av 模式，不自动切换模型或路由。', 503);
    const criteria = (inputs.criteria?.bytes.toString("utf8") ?? String(node.params.criteria_text ?? "检查媒体规格、明显画质/音质问题和主体一致性。")).trim();
    if (!criteria || criteria.length > 4000) throw new PlatformError("VALIDATION_FAILED", "质检标准须为 1–4000 字", "填写可判断的标准。", 422);
    const temp = mkdtempSync(join(tmpdir(), "acp-node-tool-"));
    let measured: Record<string, unknown>;
    try {
      const path = join(temp, `candidate${mimeExtension(candidate.mime_type)}`);
      writeFileSync(path, candidate.bytes);
      const { stdout } = await execFileAsync("python", [fileURLToPath(new URL("../media/judge-probe.py", import.meta.url)), path, candidate.mime_type], { timeout: 90_000, maxBuffer: 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
      measured = JSON.parse(stdout) as Record<string, unknown>;
    } catch (error) {
      const detail = String((error as { stderr?: string | Buffer })?.stderr ?? error).trim().split(/\r?\n/).at(-1) ?? "媒体探测失败";
      throw new PlatformError("VALIDATION_FAILED", `Judge 不能解析候选媒体：${detail.slice(0, 200)}`, "连接真实可解码图片、视频或音频。", 422);
    } finally {
      const safeRoot = resolve(tmpdir()) + sep;
      const safeTarget = resolve(temp);
      if (safeTarget.startsWith(safeRoot) && basename(safeTarget).startsWith("acp-node-tool-")) rmSync(safeTarget, { recursive: true, force: true });
    }
    const refs: AgentMentionRef[] = [{ ref_type: "material", material_id: candidate.material_id, label: "待质检候选素材", kind: candidate.mime_type.split("/")[0]! }];
    const subjectId = String(node.params.subject_id ?? "").trim();
    if (subjectId) {
      const subject = this.subjects.getSubject(subjectId);
      refs.push({ ref_type: "subject", subject_id: subjectId, label: subject.name, kind: subject.kind });
    }
    const message = [
      "你是媒体质检 Judge。请根据本次显式附带的真实媒体、主体参考及本机实测规格进行证据式判断，不要凭空声称听到或看到未提供的信息。",
      `候选素材 MIME：${candidate.mime_type}。本机实测：${JSON.stringify(measured)}。`,
      `质检标准：${criteria}`,
      subjectId ? "请单独评价候选与主体参考的一致性；有足够有效参考时给出 0–100 分，参考失效或证据不足时设为 null，并在 findings 中说明不能评估的原因。" : "没有绑定主体时，subject_consistency_score 使用 null。",
      '只输出可由 JSON.parse 解析的 JSON 对象，不要代码围栏。字段必须为 score（0–100 数字）、verdict（pass/review/fail）、summary（非空中文字符串）、subject_consistency_score（0–100 数字或 null）、findings（数组）。每个 finding 必须有 category、severity（low/medium/high）、location、evidence、recommendation 字符串；可没有问题，但不得编造证据。字符串中不要使用未转义的双引号。',
    ].join("\n\n");
    const session = await judgeAgent.createSession(projectId, `Judge 节点 ${node.id}`);
    if(reviewRoute&&session.execution_mode!=='real_model')throw new PlatformError('ADAPTER_UNAVAILABLE','OMP Judge不能使用preview会话','使用实际OMP执行器。',503);
    let response = await judgeAgent.stepSession(session.session_id, { text: message, refs, ...(reviewRoute?{read_only:true,trusted_before_step:reviewRoute.beforeModel}:{} ) });
    let result: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = response.reply_text.trim();
      const start = raw.indexOf("{"); const end = raw.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try { result = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>; break; }
        catch { /* Correct serialization through the same real model. */ }
      }
      if (attempt < 2) response = await judgeAgent.stepSession(session.session_id, { text: "你上一条质检报告不是合法 JSON。保持观察与分数不变，只修复 JSON 语法和内部引号，输出完整 JSON 对象。",...(reviewRoute?{read_only:true,trusted_before_step:reviewRoute.beforeModel}:{}) });
    }
    if (!result) throw new PlatformError("GRAPH_INVALID", "真实 Judge 模型未返回合法 JSON 报告", "缩短标准并重试。", 502);
    const score = Number(result.score);
    const consistency = result.subject_consistency_score === null ? null : Number(result.subject_consistency_score);
    const findings = result.findings;
    if (!Number.isFinite(score) || score < 0 || score > 100 || !["pass", "review", "fail"].includes(String(result.verdict)) || typeof result.summary !== "string" || !result.summary.trim() || !Array.isArray(findings) || findings.length > 12 || findings.some((item) => !item || typeof item !== "object" || typeof item.category !== "string" || !["low", "medium", "high"].includes(item.severity) || typeof item.location !== "string" || typeof item.evidence !== "string" || typeof item.recommendation !== "string") || (consistency !== null && (!Number.isFinite(consistency) || consistency < 0 || consistency > 100)) || (subjectId && consistency === null && !findings.some((item) => /主体|参考|一致/i.test(String(item.category) + String(item.evidence))))) {
      throw new PlatformError("GRAPH_INVALID", "真实 Judge 报告缺少评分、位置或依据", "调整质检标准并重试。", 502);
    }
    const saved = judgeAgent.getSession(session.session_id);
    const assistantMessage = saved?.messages.filter((item) => item.role === "assistant").at(-1);
    const report = { schema_version: 1, candidate_material_id: candidate.material_id, candidate_sha256: createHash("sha256").update(candidate.bytes).digest("hex"), mime_type: candidate.mime_type, criteria, subject_id: subjectId || null, measured, score, verdict: result.verdict, summary: result.summary, subject_consistency_score: consistency, subject_consistency_status: !subjectId ? "not_requested" : consistency === null ? "unassessable" : "assessed", findings, provider_request_id: assistantMessage?.metadata?.provider_request_id ?? null, model: assistantMessage?.metadata?.model ?? null };
    const adapterIdentity=assistantMessage?.metadata?.adapter??assistantMessage?.metadata?.provider_identity_kind??(reviewRoute&&report.provider_request_id?reviewRoute.adapterIdentity:null);
    return { verdict: { bytes: Buffer.from(JSON.stringify(report, null, 2), "utf8"), mime: "application/vnd.acp.judge+json", metadata: { adapter: adapterIdentity, agent_session_id: session.session_id, provider_request_id: report.provider_request_id, candidate_material_id: candidate.material_id, subject_id: subjectId || null, score, verdict: report.verdict, measured } } };
  }

}
