import { randomUUID } from "node:crypto";
import type {
  AgentAdapter,
  AgentStepContext,
} from "@acp/sdk";
import type {
  AgentDecisionRecord,
  AgentMessage,
  AgentRole,
  AgentSession,
  AgentStepResponse,
  GraphEdge,
  GraphNode,
  GraphPatch,
  GraphPatchOp,
  SubAgentDispatchTask,
} from "@acp/contract";
import { ROLE_PROMPTS } from "./prompts.ts";
import { DramaH3Engine } from "./skills/drama-h3/index.ts";
import { AssetForgeEngine } from "./skills/asset-forge/index.ts";

export interface OmpAdapterOptions {
  /** Optional mock responses or dispatch delegates */
  subAgentHandler?: (
    sessionId: string,
    task: SubAgentDispatchTask,
  ) => Promise<SubAgentDispatchTask>;
}

const OMP_WHITESPACE = /\s/;
const CHINESE_SHOT_NUMERALS = "一二两三四五六七八九十";
const TOPIC_BREAK_CHARS = new Set(["，", ",", "。", "！", "？", "\n"]);
const TOPIC_TRIGGERS = ["制作", "生成", "设计", "创建", "做"] as const;
const TOPIC_SUFFIXES = ["短片", "视频", "动画", "电影", "宣传片", "故事"] as const;

function isOmpWhitespace(ch: string): boolean {
  return OMP_WHITESPACE.test(ch);
}

function shotSuffixAt(text: string, start: number): boolean {
  const length = text.length;
  let index = start;
  while (index < length && isOmpWhitespace(text[index]!)) index++;
  if (text[index] === "个") index++;
  return text.startsWith("镜头", index);
}

/** Linear first match for /([0-9]+|一|二|两|三|四|五|六|七|八|九|十)\s*个?镜头/. */
function findShotCountToken(text: string): string | null {
  const length = text.length;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code >= 48 && code <= 57) {
      let end = index + 1;
      while (end < length) {
        const next = text.charCodeAt(end);
        if (next < 48 || next > 57) break;
        end++;
      }
      if (shotSuffixAt(text, end)) return text.slice(index, end);
      index = end;
      continue;
    }
    const ch = text[index]!;
    if (CHINESE_SHOT_NUMERALS.includes(ch) && shotSuffixAt(text, index + 1)) return ch;
    index++;
  }
  return null;
}

function topicSuffixLengthAt(text: string, index: number, segmentEnd: number): number {
  for (const suffix of TOPIC_SUFFIXES) {
    if (index + suffix.length <= segmentEnd && text.startsWith(suffix, index)) return suffix.length;
  }
  return 0;
}

function topicTriggerLengthAt(text: string, index: number): number {
  for (const trigger of TOPIC_TRIGGERS) {
    if (text.startsWith(trigger, index)) return trigger.length;
  }
  return 0;
}

/**
 * Linear equivalent of /(?:制作|生成|设计|创建|做)(?:一个)?([^，,。！？\n]+?(?:短片|视频|动画|电影|宣传片|故事))/:
 * returns the lazy capture of the leftmost match, or null.
 */
function extractTopicCapture(text: string): string | null {
  const length = text.length;
  let segmentStart = 0;
  while (segmentStart < length) {
    let segmentEnd = segmentStart;
    while (segmentEnd < length && !TOPIC_BREAK_CHARS.has(text[segmentEnd]!)) segmentEnd++;
    let suffixScan = segmentStart;
    let suffixPos = -1;
    const nextSuffixAtOrAfter = (minimum: number): number => {
      if (suffixPos >= minimum) return suffixPos;
      let cursor = Math.max(minimum, suffixScan);
      while (cursor < segmentEnd) {
        if (topicSuffixLengthAt(text, cursor, segmentEnd) > 0) {
          suffixPos = cursor;
          suffixScan = cursor + 1;
          return suffixPos;
        }
        cursor++;
      }
      suffixScan = segmentEnd;
      return -1;
    };
    let trigger = segmentStart;
    while (trigger < segmentEnd) {
      const triggerLength = topicTriggerLengthAt(text, trigger);
      if (triggerLength > 0) {
        const captureStart = trigger + triggerLength;
        if (text.startsWith("一个", captureStart)) {
          const consumedStart = captureStart + 2;
          const consumedMinimum = consumedStart + 1;
          const suffixStart = nextSuffixAtOrAfter(consumedMinimum);
          if (suffixStart >= 0) return text.slice(consumedStart, suffixStart + topicSuffixLengthAt(text, suffixStart, segmentEnd));
          // The greedy optional `(?:一个)?` backtracks when consuming it leaves no suffix at least one char ahead.
          for (const candidate of [consumedMinimum - 2, consumedMinimum - 1]) {
            const suffixLength = topicSuffixLengthAt(text, candidate, segmentEnd);
            if (suffixLength > 0) return text.slice(captureStart, candidate + suffixLength);
          }
        } else {
          const minimum = captureStart + 1;
          const suffixStart = nextSuffixAtOrAfter(minimum);
          if (suffixStart >= 0) return text.slice(captureStart, suffixStart + topicSuffixLengthAt(text, suffixStart, segmentEnd));
        }
      }
      trigger++;
    }
    if (segmentEnd >= length) break;
    segmentStart = segmentEnd + 1;
  }
  return null;
}

/**
 * Oh My Pi (OMP) Multi-Agent Adapter.
 *
 * Implements Director-led orchestration:
 * 1. Understands high-level user natural language commands.
 * 2. Decomposes tasks and dispatches to sub-agents (Storyboarder, Stylist, Dispatcher, Reviewer).
 * 3. Assembles GraphPatch operations (nodes, edges, param bindings) to modify the ProjectGraph canvas.
 */
export class OmpAgentAdapter implements AgentAdapter {
  readonly id = "omp";
  readonly supportedRoles: readonly AgentRole[] = [
    "director",
    "storyboarder",
    "stylist",
    "dispatcher",
    "reviewer",
  ] as const;

  private sessions = new Map<string, AgentSession>();
  private options: OmpAdapterOptions;

  constructor(options: OmpAdapterOptions = {}) {
    this.options = options;
  }

  async createSession(projectId: string, title?: string): Promise<AgentSession> {
    const sessionId = `omp_sess_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const session: AgentSession = {
      session_id: sessionId,
      project_id: projectId,
      title: title ?? "OMP Creative Session",
      active_role: "director",
      execution_mode: this.options.subAgentHandler ? "delegated" : "deterministic_preview",
      messages: [
        {
          message_id: `msg_${randomUUID().slice(0, 8)}`,
          role: "system",
          agent_role: "director",
          content: ROLE_PROMPTS.director.systemPrompt,
          refs: [],
          metadata: { initial: true },
          created_at: now,
        },
      ],
      current_graph_revision: 0,
      created_at: now,
      updated_at: now,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  restoreSession(session: AgentSession): void {
    this.sessions.set(session.session_id, session);
  }

  async dispatchSubAgent(
    sessionId: string,
    task: SubAgentDispatchTask,
  ): Promise<SubAgentDispatchTask> {
    if (this.options.subAgentHandler) {
      return this.options.subAgentHandler(sessionId, task);
    }

    // Default built-in mock deterministic execution for OMP sub-agents
    const now = new Date().toISOString();
    const updated: SubAgentDispatchTask = {
      ...task,
      status: "completed",
    };

    switch (task.target_role) {
      case "storyboarder": {
        const shotCount = Number(task.context["shot_count"]) || 1;
        const topic = String(task.context["topic"] || "creative shot");
        const beats = (task.context["shot_beats"] as Array<any>) || undefined;

        // Use DramaH3Engine to plan cinematic shots conforming to Base 3-field and camera vocabulary
        const planResult = DramaH3Engine.planShots({
          storylineTitle: topic,
          summary: String(task.context["summary"] || task.instruction || topic),
          shotBeats: beats || Array.from({ length: shotCount }, (_, idx) => ({
            beatIndex: idx + 1,
            description: `${topic} - Shot ${idx + 1}`,
            intendedMovement: idx === 0 ? "push_in" : "pan_right",
            intendedScale: idx === 0 ? "medium_shot" : "close_up",
            durationSec: 5,
          })),
        });

        const shots = planResult.shots.map((planned) => ({
          shot_index: planned.shotNumber,
          description: planned.visualSummary,
          pipeline: "text-to-image",
          camera: planned.camera,
          duration: planned.durationSeconds,
          h3_bundle: planned.h3PromptBundle,
          h3_prompt: planned.h3PromptBundle.fullPromptText,
        }));

        updated.output = {
          shots,
          summary: `Generated ${shots.length} storyboard shots for ${topic}.`,
          director_notes: planResult.directorNotes,
          total_duration_seconds: planResult.totalDurationSeconds,
          executed_at: now,
        };
        break;
      }
      case "dispatcher": {
        const targetBackends = (task.context["target_backends"] as Record<string, string>) || {};
        updated.output = {
          routing: targetBackends,
          local_vram_status: "not_checked",
          runninghub_status: "not_checked",
          executed_at: now,
        };
        break;
      }
      case "stylist": {
        const characterIntent = String(task.context["character"] || task.instruction || "Default character");
        const wardrobeIntent = String(task.context["wardrobe"] || characterIntent);
        const hairstyleIntent = String(task.context["hairstyle"] || characterIntent);

        // Generate four-layer anti-contamination specs for wardrobe & hairstyle
        const wardrobeSpec = AssetForgeEngine.generateWardrobeSpec(wardrobeIntent);
        const hairstyleSpec = AssetForgeEngine.generateHairstyleSpec(hairstyleIntent);

        // Optional character dressing assembly if character anchor is provided
        const charAnchor = {
          idOrName: String(task.context["character_name"] || "character_01"),
          subject: String(task.context["character_subject"] || "1girl, protagonist"),
          facialFeatures: String(task.context["facial_features"] || "delicate facial features, clear skin, 8k portrait"),
        };
        const assemblyResult = AssetForgeEngine.assembleCharacterOutfit(charAnchor, {
          wardrobe: wardrobeSpec,
          hairstyle: hairstyleSpec,
          sceneBackground: String(task.context["scene_background"] || "cinematic photography backdrop"),
        });

        updated.output = {
          character_concept: characterIntent,
          wardrobe: wardrobeSpec,
          hairstyle: hairstyleSpec,
          assembly: assemblyResult,
          asset_status: "spec_only",
          executed_at: now,
        };
        break;
      }
      case "reviewer": {
        updated.output = {
          qa_status: "not_run",
          spec_checked: null,
          executed_at: now,
        };
        break;
      }
      default: {
        updated.output = {
          role: task.target_role,
          note: `Completed task: ${task.instruction}`,
          executed_at: now,
        };
      }
    }

    return updated;
  }

  async step(ctx: AgentStepContext): Promise<AgentStepResponse> {
    let session = this.sessions.get(ctx.sessionId);
    if (!session) {
      session = await this.createSession(ctx.projectId);
      session.session_id = ctx.sessionId;
      this.sessions.set(ctx.sessionId, session);
    }

    const now = new Date().toISOString();
    const userText = ctx.input.text.trim();
    const originalUserText = typeof ctx.input.context?.original_user_text === "string" ? ctx.input.context.original_user_text.trim() : userText;

    // 1. Record incoming user message
    const userMsg: AgentMessage = {
      message_id: `msg_${randomUUID().slice(0, 8)}`,
      role: ctx.input.role ?? "user",
      content: originalUserText,
      refs: ctx.input.refs ?? [],
      metadata: ctx.input.context ?? {},
      created_at: now,
    };
    session.messages.push(userMsg);

    const replyWithoutPatch = (replyText: string): AgentStepResponse => {
      session.messages.push({
        message_id: `msg_${randomUUID().slice(0, 8)}`,
        role: "assistant",
        agent_role: "director",
        content: replyText,
        refs: [],
        metadata: { no_graph_change: true },
        created_at: now,
      });
      session.updated_at = now;
      return {
        session_id: session.session_id,
        reply_text: replyText,
        proposed_patches: [],
        dispatched_tasks: [],
        decisions: [],
        updated_graph_revision: ctx.currentGraphRevision ?? session.current_graph_revision ?? 0,
        status: "succeeded",
      };
    };

    if (ctx.input.read_only === true) {
      return replyWithoutPatch("当前连接的是确定性预览 Agent，仅记录本次策划请求与引用，不调用模型、修改作品或派发生成。需要创作建议时，请配置实际 Agent 后继续此对话。");
    }

    // A confirmation or inspection request must not turn into a new film graph.
    // The deterministic preview adapter otherwise assumes every message is a creation brief.
    if (/(?:不|不要|无需|别|勿)(?:再)?(?:修改|改动|变更|新增|创建|添加|删除)(?:当前)?(?:画布|节点|图谱)/u.test(originalUserText)) {
      return replyWithoutPatch("已收到消息和引用信息。本次按要求不修改画布。");
    }

    const hasNodeReference = (ctx.input.refs ?? []).some((ref) => ref.ref_type === "node");
    const requestsFilmPlan = /(?:制作|生成|创建|规划|编排).{0,24}(?:短片|视频|漫剧|分镜|镜头|流水线)/u.test(originalUserText);
    if (hasNodeReference && !requestsFilmPlan) {
      return replyWithoutPatch("已收到针对该节点的请求。当前预览 Agent 尚不支持通过对话直接修改节点参数，请使用手动配置或高级属性；画布未改变。");
    }

    // 2. Parse intent and decompose into sub-agent tasks
    const { shotCount, topic, cloudShots, needsStylist } = this.parseIntent(originalUserText);
    const dispatchedTasks: SubAgentDispatchTask[] = [];
    const decisions: AgentDecisionRecord[] = [];
    const proposedPatches: GraphPatch[] = [];

    // Director decision to invoke storyboarder
    const storyboardTaskId = `task_sb_${randomUUID().slice(0, 6)}`;
    const storyboardTask: SubAgentDispatchTask = {
      task_id: storyboardTaskId,
      target_role: "storyboarder",
      instruction: `为主题【${topic}】拆解 ${shotCount} 个镜头序列`,
      context: {
        topic,
        shot_count: shotCount,
      },
      status: "pending",
    };
    const executedSbTask = await this.dispatchSubAgent(ctx.sessionId, storyboardTask);
    dispatchedTasks.push(executedSbTask);

    decisions.push({
      decision_id: `dec_${randomUUID().slice(0, 8)}`,
      agent_run_id: `run_${ctx.sessionId}`,
      project_id: ctx.projectId,
      agent_role: "director",
      instance_id: "omp_director_main",
      phase: "plan",
      input_facts: { userText, shotCount, topic },
      chosen_strategy: `拆分为 ${shotCount} 个镜头分镜与算力调度`,
      patch: null,
      budget_impact: { cost_delta: 0, egress_mb_delta: 0 },
      affected_node_ids: [],
      result: { dispatched_task_id: storyboardTaskId },
      created_at: now,
    });

    let stylistWardrobe: any = undefined;
    let stylistHairstyle: any = undefined;

    // Director decision to invoke stylist for character & wardrobe design when relevant or requested
    if (needsStylist) {
      const stylistTaskId = `task_sty_${randomUUID().slice(0, 6)}`;
      const stylistTask: SubAgentDispatchTask = {
        task_id: stylistTaskId,
        target_role: "stylist",
        instruction: `为【${topic}】打造专属角色服装人台与发型资产规范`,
        context: {
          character: topic,
          wardrobe: topic,
          hairstyle: topic,
        },
        status: "pending",
      };
      const executedStyTask = await this.dispatchSubAgent(ctx.sessionId, stylistTask);
      dispatchedTasks.push(executedStyTask);
      stylistWardrobe = executedStyTask.output?.["wardrobe"] as any;
      stylistHairstyle = executedStyTask.output?.["hairstyle"] as any;
    }

    // Extract shots from storyboarder execution
    const plannedShots = (executedSbTask.output?.["shots"] as Array<{
      shot_index: number;
      description: string;
      h3_prompt?: string;
      camera?: any;
    }>) || [];
    // 3. Storyboarder creates GraphPatch (material, pipeline shots, assembly)
    const patchOps: GraphPatchOp[] = [];
    const createdNodeIds: string[] = [];

    // Material node (prompt / reference)
    const materialNodeId = `mat_script_${randomUUID().slice(0, 6)}`;
    const materialNode: GraphNode = {
      id: materialNodeId,
      kind: "material",
      title: `剧本设定: ${topic}`,
      ports: [{ name: "text", kind: "scalar.text", direction: "out", required: false }],
      params: { content: topic },
    };
    patchOps.push({ op: "add_node", node: materialNode });
    createdNodeIds.push(materialNodeId);

    // Pipeline nodes for each shot
    const pipelineNodeIds: string[] = [];
    for (let i = 1; i <= shotCount; i++) {
      const pNodeId = `pipe_shot_${i}_${randomUUID().slice(0, 6)}`;
      const shotData = plannedShots[i - 1];
      const h3Prompt = shotData?.h3_prompt || `${topic}, shot ${i}, cinematic lighting, high quality`;
      const cameraSpec = shotData?.camera;

      const pNode: GraphNode = {
        id: pNodeId,
        kind: "pipeline",
        title: `${topic} - 镜头 ${i}`,
        pipeline_id: "text-to-image",
        ports: [
          { name: "text", kind: "scalar.text", direction: "in", required: true },
          { name: "image", kind: "material.image", direction: "out", required: false },
        ],
        params: {
          prompt: h3Prompt,
          camera: cameraSpec,
          wardrobe_spec: stylistWardrobe?.name,
        },
      };
      patchOps.push({ op: "add_node", node: pNode });
      createdNodeIds.push(pNodeId);
      pipelineNodeIds.push(pNodeId);
      const edgeToShot: GraphEdge = {
        id: `edge_${materialNodeId}_to_${pNodeId}`,
        from_node: materialNodeId,
        from_port: "text",
        to_node: pNodeId,
        to_port: "text",
      };
      patchOps.push({
        op: "add_edge",
        edge: edgeToShot,
      });
    }

    // Assembly / delivery node
    const assemblyNodeId = `asm_final_${randomUUID().slice(0, 6)}`;
    const assemblyNode: GraphNode = {
      id: assemblyNodeId,
      kind: "assembly",
      title: "成片汇聚剪辑",
      ports: [
        ...pipelineNodeIds.map(
          (id, idx): GraphNode["ports"][number] => ({
            name: `shot_${idx + 1}`,
            kind: "material.image",
            direction: "in",
            required: true,
          })
        ),
        { name: "video", kind: "material.video", direction: "out", required: false },
      ],
      params: { transition: "fade", fps: 24 },
    };
    patchOps.push({ op: "add_node", node: assemblyNode });
    createdNodeIds.push(assemblyNodeId);

    for (let i = 0; i < pipelineNodeIds.length; i++) {
      const fromNodeId = pipelineNodeIds[i]!;
      const edgeToAsm: GraphEdge = {
        id: `edge_${fromNodeId}_to_${assemblyNodeId}`,
        from_node: fromNodeId,
        from_port: "image",
        to_node: assemblyNodeId,
        to_port: `shot_${i + 1}`,
      };
      patchOps.push({
        op: "add_edge",
        edge: edgeToAsm,
      });
    }

    // 4. Dispatcher handles backend routing (e.g. runninghub for specified shots)
    const backendRouting: Record<string, string> = {};
    for (let i = 1; i <= shotCount; i++) {
      const pNodeId = pipelineNodeIds[i - 1]!;
      const isCloud = cloudShots.has(i) || cloudShots.has(-1); // -1 means all cloud
      const backend = isCloud ? "runninghub" : "comfyui";
      backendRouting[pNodeId] = backend;

      patchOps.push({
        op: "bind_param",
        node_id: pNodeId,
        param: "preferred_backend",
        value: backend,
      });
    }

    const dispatcherTaskId = `task_disp_${randomUUID().slice(0, 6)}`;
    const dispatcherTask: SubAgentDispatchTask = {
      task_id: dispatcherTaskId,
      target_role: "dispatcher",
      instruction: `调度 ${shotCount} 个镜头的算力环境，云端镜头: ${Array.from(cloudShots).join(",") || "无"}`,
      context: {
        target_backends: backendRouting,
      },
      status: "pending",
    };
    const executedDispTask = await this.dispatchSubAgent(ctx.sessionId, dispatcherTask);
    dispatchedTasks.push(executedDispTask);

    const generatedPatch: GraphPatch = {
      base_revision: ctx.currentGraphRevision ?? session.current_graph_revision ?? 0,
      note: `OMP Multi-Agent 生成 ${shotCount} 镜头短片流水线`,
      ops: patchOps,
    };
    proposedPatches.push(generatedPatch);

    decisions.push({
      decision_id: `dec_patch_${randomUUID().slice(0, 8)}`,
      agent_run_id: `run_${ctx.sessionId}`,
      project_id: ctx.projectId,
      agent_role: "storyboarder",
      instance_id: "omp_storyboarder_sub",
      phase: "plan",
      input_facts: { shotCount, createdNodeIds },
      chosen_strategy: "构建分镜头 pipeline 节点并由 assembly 节点汇聚",
      patch: generatedPatch,
      budget_impact: { cost_delta: cloudShots.size > 0 ? 10 : 0, egress_mb_delta: 50 },
      affected_node_ids: createdNodeIds,
      result: { patch_ops_count: patchOps.length },
      created_at: now,
    });

    // 5. Construct assistant reply text
    const cloudShotsList = Array.from(cloudShots).filter((n) => n > 0);
    const replyLines = [
      `总导演汇报：已为您规划【${topic}】的短片制作方案。`,
      ...(stylistWardrobe
        ? [`- 造型总监：已生成【${stylistWardrobe.name || "专属人台"}】和发型的设计规格，尚未生成图片资产。`]
        : []),
      `- 分镜编剧：成功切分 ${shotCount} 个分镜头，内置专业运镜与 Base 三字段转译，并构造了完整的流水线与成片汇聚节点。`,
      `- 算力调度：${
        cloudShotsList.length > 0
          ? `第 ${cloudShotsList.join("、")} 个镜头已标记为 RunningHub 云端算力，其余优先由本地 ComfyUI 驱动。`
          : "全部镜头优先由本地 ComfyUI 算力驱动。"
      }`,
      `已生成图补丁，包含 ${patchOps.length} 个操作。`,
    ];
    const replyText = replyLines.join("\n");

    const assistantMsg: AgentMessage = {
      message_id: `msg_${randomUUID().slice(0, 8)}`,
      role: "assistant",
      agent_role: "director",
      content: replyText,
      refs: [],
      metadata: {
        dispatched_count: dispatchedTasks.length,
        ops_count: patchOps.length,
      },
      created_at: now,
    };
    session.messages.push(assistantMsg);

    session.updated_at = now;

    return {
      session_id: session.session_id,
      reply_text: replyText,
      proposed_patches: proposedPatches,
      dispatched_tasks: dispatchedTasks,
      decisions,
      updated_graph_revision: (session.current_graph_revision ?? 0) + 1,
      status: "running",
    };
  }

  private parseIntent(text: string): {
    shotCount: number;
    topic: string;
    cloudShots: Set<number>;
    needsStylist: boolean;
  } {
    let shotCount = 3;
    const shotVal = findShotCountToken(text);
    if (shotVal) {
      const val = shotVal;
      const chineseNumMap: Record<string, number> = {
        一: 1,
        二: 2,
        两: 2,
        三: 3,
        四: 4,
        五: 5,
        六: 6,
        七: 7,
        八: 8,
        九: 9,
        十: 10,
      };
      shotCount = chineseNumMap[val] ?? parseInt(val, 10);
      if (isNaN(shotCount) || shotCount <= 0) shotCount = 3;
    }

    // Extract topic (e.g., "机甲少女短片", "赛博朋克短片", or default)
    let topic = "AI创意短片";
    const topicCapture = extractTopicCapture(text);
    if (topicCapture) {
      topic = topicCapture.replace(/^[0-9一二两三四五六七八九十]+个?镜头(?:的)?/, "").trim();
    } else {
      const firstSegment = text.split(/[，,。！？\n]/)[0];
      const fallbackTopic = (firstSegment ?? "").trim();
      if (fallbackTopic.length > 0 && fallbackTopic.length < 30) {
        topic = fallbackTopic;
      }
    }

    // Detect cloud dispatch: e.g. "第2个镜头需要高精渲染，请用云端RunningHub", "全部在云端RunningHub生成"
    const cloudShots = new Set<number>();
    if (text.includes("云端") || text.toLowerCase().includes("runninghub")) {
      // Check for "全部/都" -> all shots cloud
      if (/全部|都|所有/.test(text)) {
        for (let s = 1; s <= shotCount; s++) {
          cloudShots.add(s);
        }
      } else {
        // Match phrases like "第2个镜头", "镜头2", "第二个镜头"
        const specificMatches = text.matchAll(/(?:第\s*([0-9一二两三四五六七八九十]+)\s*个?镜头|镜头\s*([0-9一二两三四五六七八九十]+))/g);
        for (const m of specificMatches) {
          const val = m[1] || m[2];
          if (!val) continue;
          const numMap: Record<string, number> = {
            一: 1,
            二: 2,
            两: 2,
            三: 3,
            四: 4,
            五: 5,
            六: 6,
            七: 7,
            八: 8,
            九: 9,
            十: 10,
          };
          const parsed = numMap[val] ?? parseInt(val, 10);
          if (!isNaN(parsed)) cloudShots.add(parsed);
        }

        // If generic "放云端" with no specific index found, default to all shots
        if (cloudShots.size === 0) {
          for (let s = 1; s <= shotCount; s++) {
            cloudShots.add(s);
          }
        }
      }
    }

    const needsStylist = /造型|服装|穿搭|发型|打样|定妆|人台|衣着|装扮|stylist|wardrobe/i.test(text);

    return { shotCount, topic, cloudShots, needsStylist };
  }
}
