import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import {
  PlatformError,
  type AgentRunView,
  type StartAgentRunInput,
  type AgentDecisionRecord,
  type GraphPatch,
  type ProjectGraph,
  type GraphNode,
  type ImpactAnalysis,
  type AgentSession,
  type AgentStepResponse,
  type SubAgentDispatchTask,
  type AgentMentionRef,
  type AgentRole,
  type AgentBinding,
  DEFAULT_AGENT_BINDINGS,
  DEFAULT_SKILLS,
  type Subject,
  CAPABILITY_CATALOG,
  WORKFLOW_IMPLEMENTATIONS,
  type SkillRouteContext,
} from "@acp/contract";
import { analyzeImpact, type AgentAdapter, type AgentStepContext } from "@acp/sdk";
import { OmpAgentAdapter, ROLE_PROMPTS,issueTrustedOmpCheckpointAdmission, NATIVE_VIDEO_MAX_SOURCE_BYTES } from "@acp/adapter-agent-omp";
import { createSkillRouter, type SkillRouter, parseSlashCommand } from "./skills-router.ts";
import { verifySkillExecutionSnapshot } from "./skill-instructions.ts";
import { Store } from "../db.ts";
import { queueAgentAdapter } from "../execution/generation-queue.ts";
import { assertProjectWritable, beginProjectWork } from "../projects/write-guard.ts";
import { GraphService } from "../graph-service.ts";
import { WorkflowService } from "../workflows/workflow-service.ts";
import { SubjectService } from "../assets/subject-service.ts";
import { prepareAgentReference } from "../media/agent-reference.ts";
import { readSubjectNodeReference } from "../assets/agent-node-subject.ts";

/**
 * v0.3 Increment B — constrained single-Agent orchestrator.
 *
 * Four phases: Plan -> Execute -> Review -> Recover -> Done.
 * The Agent may ONLY mutate the project graph through a typed GraphPatch
 * (via GraphService.applyGraphPatch). It never touches SQL/shell/provider
 * node ids/model paths. Every decision is persisted as an auditable
 * AgentDecisionRecord. Auto mode requires a one-time confirmation; afterwards
 * Stage Gates advance by structural/quality policy. The run pauses and asks
 * a human only on: unrecoverable error, budget exceeded, missing required
 * material, or a needed locked-baseline change.
 *
 * Execution here drives the graph's `pipeline` nodes through an injectable
 * executor (default deterministic MOCK). This is explicitly Mock E2E; no real
 * media generation is performed in this increment.
 */

export type NodeExecutor = (
  node: GraphNode,
  inputs: { upstreamOutputs: Record<string, string> },
) => { outputMaterialId: string; cost: number } | { recoverableError: string };

function now(): string {
  return new Date().toISOString();
}

/** Default mock executor: deterministic fake output; never calls a provider. */
export const mockNodeExecutor: NodeExecutor = (node) => {
  if (node.params?.["__force_fail"] === true) {
    return { recoverableError: "RECOVERABLE_GENERATION_ERROR" };
  }
  const out = `mat_${node.id}_${Buffer.from(node.id + (node.params?.["text"] ?? "")).toString("hex").slice(0, 12)}`;
  return { outputMaterialId: out, cost: 1.0 };
};

export class AgentService {
  private readonly adapter: AgentAdapter;
  private readonly workflow: WorkflowService;
  private readonly subjects: SubjectService;
  private readonly sessionProjectMap = new Map<string, string>();
  private skillRouter: SkillRouter;

  constructor(
    private readonly store: Store,
    private readonly graph: GraphService,
    private readonly executor: NodeExecutor = mockNodeExecutor,
    adapter?: AgentAdapter,
    workflow?: WorkflowService,
    skillRouter?: SkillRouter,
    private readonly materialReader?: (materialId: string) => { bytes: Buffer; mime: string },
  ) {
    this.adapter = queueAgentAdapter(adapter ?? new OmpAgentAdapter(), store, adapter?.id.includes("native") || adapter?.id.includes("codex") ? "local" : "api");
    this.workflow = workflow ?? new WorkflowService(store);
    this.subjects = new SubjectService(store);
    this.skillRouter = skillRouter ?? createSkillRouter({ store, materialReader });
  }

  setSkillRouter(router: SkillRouter): void {
    this.skillRouter = router;
  }

  getSkillRouter(): SkillRouter {
    return this.skillRouter;
  }

  getStore(): Store {
    return this.store;
  }

  getBindings(): AgentBinding[] {
    const rows = this.store.listAgentBindings();
    if (rows.length === 0) {
      const now = new Date().toISOString();
      this.store.saveAgentBindings(
        DEFAULT_AGENT_BINDINGS.map((b) => ({
          role: b.role,
          omp_agent: b.omp_agent,
          label: b.label,
          blurb: b.blurb,
          tools_json: b.tools ? JSON.stringify(b.tools) : null,
          model_hint: b.model_hint ?? null,
          updated_at: now,
        })),
      );
      return [...DEFAULT_AGENT_BINDINGS];
    }
    return rows.map((r) => ({
      role: r.role,
      omp_agent: r.omp_agent,
      label: r.label,
      blurb: r.blurb,
      tools: r.tools_json ? JSON.parse(r.tools_json) : undefined,
      model_hint: r.model_hint ?? undefined,
    }));
  }

  updateBindings(bindings: AgentBinding[]): AgentBinding[] {
    const now = new Date().toISOString();
    const rows = bindings.map((b) => ({
      role: b.role,
      omp_agent: b.omp_agent,
      label: b.label,
      blurb: b.blurb,
      tools_json: b.tools ? JSON.stringify(b.tools) : null,
      model_hint: b.model_hint ?? null,
      updated_at: now,
    }));
    this.store.saveAgentBindings(rows);
    return this.getBindings();
  }
  // ---- public surface -----------------------------------------------------

  startRun(input: StartAgentRunInput): AgentRunView {
    if (process.env.ACP_REAL_ONLY === "1") {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "The graph Agent executor is still a deterministic preview and is disabled in real-only mode.", "Run supported nodes through a real adapter until the graph executor is connected.", 503);
    }
    const existing = this.store.listAgentRuns(input.project_id);
    const dup = existing.find((r) => r.goal === input.goal);
    if (dup) return this.toView(dup); // idempotent by (project, goal)
    assertProjectWritable(this.store, input.project_id);

    const runId = `ag_${randomUUID()}`;
    const ts = now();
    this.store.insertAgentRun({
      agent_run_id: runId,
      project_id: input.project_id,
      goal: input.goal,
      phase: "plan",
      status: "running",
      budget_used_cost: 0,
      budget_limit_cost: Number(process.env.ACP_AGENT_BUDGET ?? 10),
      paused_reason: "none",
      pause_detail: null,
      current_snapshot_id: null,
      auto_mode: input.auto_mode_confirm ? 1 : 0,
      created_at: ts,
      updated_at: ts,
    });

    try {
      this.runLoop(runId, input);
    } catch (e) {
      this.pause(runId, "unrecoverable_error", e instanceof Error ? e.message : String(e));
    }
    return this.getRun(runId);
  }

  getRun(agentRunId: string): AgentRunView {
    const row = this.store.getAgentRun(agentRunId);
    if (!row) throw new PlatformError("AGENT_NOT_FOUND", `Agent run '${agentRunId}' not found.`, "Start an agent run first.", 404);
    return this.toView(row);
  }

  listRuns(projectId: string): AgentRunView[] {
    return this.store.listAgentRuns(projectId).map((r) => this.toView(r));
  }

  listDecisions(agentRunId: string): AgentDecisionRecord[] {
    return this.store.listAgentDecisions(agentRunId).map((d) => ({
      decision_id: d.decision_id,
      agent_run_id: d.agent_run_id,
      project_id: d.project_id,
      phase: d.phase as AgentDecisionRecord["phase"],
      input_facts: JSON.parse(d.input_facts_json),
      chosen_strategy: d.chosen_strategy,
      patch: d.patch_json ? (JSON.parse(d.patch_json) as GraphPatch) : null,
      budget_impact: JSON.parse(d.budget_impact_json),
      affected_node_ids: JSON.parse(d.affected_json) as string[],
      result: JSON.parse(d.result_json),
      created_at: d.created_at,
    }));
  }

  nodeStates(agentRunId: string): { node_id: string; status: string; output_material_id: string | null; error_code: string | null; attempt: number }[] {
    return this.store.listAgentNodeStates(agentRunId).map((r) => ({
      node_id: r.node_id,
      status: r.status,
      output_material_id: r.output_material_id,
      error_code: r.error_code,
      attempt: r.attempt,
    }));
  }


  // ---- Multi-Agent Conversation Session Management ----

  async createSession(projectId: string, title?: string): Promise<AgentSession> {
    const finish = beginProjectWork(this.store, projectId);
    try {
      const session = await this.adapter.createSession(projectId, title);
      assertProjectWritable(this.store, projectId);
      this.sessionProjectMap.set(session.session_id, projectId);
      this.store.saveAgentSession(session.session_id, projectId, JSON.stringify(session));
      return session;
    } finally { finish(); }
  }

  getSession(sessionId: string): AgentSession | undefined {
    if (typeof (this.adapter as any).getSession === "function") {
      const active = (this.adapter as any).getSession(sessionId) as AgentSession | undefined;
      if (active) return active;
    }
    const saved = this.store.getAgentSession(sessionId);
    if (!saved) return undefined;
    const session = JSON.parse(saved) as AgentSession;
    if (typeof (this.adapter as any).restoreSession === "function") {
      (this.adapter as any).restoreSession(session);
    }
    this.sessionProjectMap.set(sessionId, session.project_id);
    return session;
  }

  assertCheckpointCapability(stage:'A1'|'E1'):void{if(this.adapter.id!=='omp_native_cli'||this.adapter.canObserveCheckpointNative?.(stage)!==true)throw Error('SOP_CHECKPOINT_NATIVE_CAPABILITY_UNAVAILABLE');}
  async stepSession(
    sessionId: string,
    input: { text: string; role?: "user" | "system"; refs?: AgentMentionRef[]; context?: Record<string, unknown>; read_only?: boolean; trusted_before_step?: () => Promise<void> | void },
  ): Promise<AgentStepResponse & { project_id?: string }> {
    let projectId = this.sessionProjectMap.get(sessionId);
    if (!projectId) {
      const existingSession = this.getSession(sessionId);
      if (existingSession?.project_id) {
        projectId = existingSession.project_id;
        this.sessionProjectMap.set(sessionId, projectId);
      }
    }
    if (!projectId) {
      throw new PlatformError("AGENT_NOT_FOUND", `Agent session '${sessionId}' not found.`, "Create a session before sending a step.", 404);
    }

    const finish = beginProjectWork(this.store, projectId);
    try {

    // Get current graph revision
    let currentRev = 0;
    try {
      const g = this.graph.getGraph(projectId);
      currentRev = g.revision;
    } catch {
      currentRev = 0;
    }

    // A node composer prefixes its target mention; the slash command still
    // belongs to the user's message and must reach the Skill router.
    const targetRef = input.refs?.find((ref) => ref.ref_type === "node");
    const targetPrefix = targetRef ? `@[${targetRef.label}]` : "";
    const skillText = targetPrefix && input.text.startsWith(targetPrefix)
      ? input.text.slice(targetPrefix.length).trimStart()
      : input.text;
    let skillBlock: string | null = null;
    let skillExecution: Record<string, unknown> | null = null;
    const matchedSkill = this.skillRouter.detect(skillText);

    if (matchedSkill && input.read_only !== true) {
      const parsed = parseSlashCommand(skillText);
      const rest = parsed?.rest ?? "";
      const graph = this.graph.getGraph(projectId);
      const target = targetRef?.surface === "graph" ? graph.nodes.find((node) => node.id === targetRef.node_id) : undefined;
      const params = target?.config ?? target?.params ?? {};
      const typeId = target?.type_id ?? target?.params.type_id;
      const mode = String(params.mode ?? "");
      const inferredCapability = typeId === "material.image" ? mode === "text_to_image" ? "image.text_to_image" : mode === "image_to_image" ? "image.image_to_image" : mode === "image_edit" ? String(params.image_edit_capability ?? "regular_edit") : "material.import"
        : typeId === "material.video" ? mode === "first_frame_to_video" ? "video.reference_to_video" : "material.import"
        : typeId === "material.audio" ? mode === "music" ? params.music_task === "remix" ? "audio.music_cover" : "audio.music" : mode === "tts" ? "audio.tts" : "material.import"
        : CAPABILITY_CATALOG.flatMap((category) => category.capabilities).find((capability) => capability.node_type_ids.includes(String(typeId)))?.capability_id;
      const imageIds = new Set<string>();
      for (const ref of input.refs ?? []) if (ref.ref_type === "material" && ref.kind.includes("image")) imageIds.add(ref.material_id);
      for (const key of ["first_frame", "image_material_id"]) if (typeof params[key] === "string" && params[key]) imageIds.add(String(params[key]));
      if (target) for (const edge of graph.edges.filter((edge) => edge.to_node === target.id && /^(image|first_frame|ref_image)/.test(edge.to_port))) {
        const source = graph.nodes.find((node) => node.id === edge.from_node);
        const id = source?.material_id ?? source?.params.material_id;
        if (typeof id === "string" && id && id !== "mat_pending") imageIds.add(id);
      }
      const explicitWorkflow = typeof params.workflow_id === "string" && WORKFLOW_IMPLEMENTATIONS.some((implementation) => implementation.workflow_id === params.workflow_id) ? params.workflow_id
        : mode === "first_frame_to_video" ? "h3_reference_video" : mode === "music" ? params.music_task === "remix" ? "mulacover" : "yue2" : mode === "tts" ? "windows.sapi" : undefined;
      const routeContext: Partial<SkillRouteContext> | undefined = inferredCapability && matchedSkill.capability_ids.includes(inferredCapability)
        ? { capability_id: inferredCapability, backend: params.backend_id === "runninghub" || params.preferred_backend === "runninghub" ? "cloud" : "local",
            scene: typeof params.edit_scene === "string" ? params.edit_scene : undefined, reference_count: imageIds.size,
            has_reference_audio: !!params.reference_audio_material_id || !!target && graph.edges.some((edge) => edge.to_node === target.id && edge.to_port === "reference_audio"),
            has_mask: !!params.mask_material_id || !!target && graph.edges.some((edge) => edge.to_node === target.id && edge.to_port === "mask"),
            ...(explicitWorkflow ? { explicit_workflow_id: explicitWorkflow } : {}) } : undefined;
      let snapshotMessageId: string | undefined;
      const runRes = await this.skillRouter.run(matchedSkill.entry, rest, routeContext, snapshot => {
        const frozen = verifySkillExecutionSnapshot(snapshot);
        const session = this.getSession(sessionId);
        if (!session) throw new PlatformError("AGENT_NOT_FOUND", "Skill 快照所属会话不存在", "恢复原会话后重新准备。", 404);
        const message = { message_id: `skill_snapshot_${randomUUID()}`, role: "system" as const,
          content: `Skill ${frozen.definition.skill_id} 的执行规范已冻结：${frozen.snapshot_sha256}`,
          refs: [], metadata: { skill_execution_snapshot: frozen }, created_at: now() };
        this.store.saveAgentSession(sessionId, projectId, JSON.stringify({ ...session, messages: [...session.messages, message], updated_at: message.created_at }));
        session.messages.push(message);
        session.updated_at = message.created_at;
        snapshotMessageId = message.message_id;
      });
      if (runRes.block) {
        skillBlock = runRes.block;
        skillExecution = { skill_id: matchedSkill.skill_id, entry: matchedSkill.entry, block_sha256: createHash("sha256").update(runRes.block).digest("hex"), block_length: runRes.block.length,
          sources: runRes.sources ?? [], route: runRes.route ?? null, execution: runRes.execution ?? null,
          snapshot_message_id: snapshotMessageId ?? null, snapshot_sha256: runRes.snapshot?.snapshot_sha256 ?? null,
          definition_sha256: runRes.snapshot?.instructions.definition_sha256 ?? null };
      }
    }

    const refs = input.refs ?? [];
    let finalText = input.text;

    const nodeRefs = refs.filter((r): r is Extract<AgentMentionRef, { ref_type: "node" }> => r.ref_type === "node");
    const matRefs = refs.filter((r): r is Extract<AgentMentionRef, { ref_type: "material" }> => r.ref_type === "material");
    const subjectRefs = refs.filter((r): r is Extract<AgentMentionRef, { ref_type: "subject" }> => r.ref_type === "subject");
    const roleRefs = refs.filter((r): r is Extract<AgentMentionRef, { ref_type: "agent" }> => r.ref_type === "agent");
    const blocks: string[] = [];
    const selectedSubjects: Array<{ source: string; subject: Subject }> = [];
    if (nodeRefs.length > 0) {
      const nodeLines: string[] = ["[引用节点]"];
      for (const ref of nodeRefs) {
        const summary = this.resolveNodeRefSummary(projectId, ref);
        const wfPart = ref.surface === "workflow" && ref.workflow_id ? `, workflow=${ref.workflow_id}` : "";
        nodeLines.push(`- ${ref.label} (${ref.kind}, ${ref.node_id}, surface=${ref.surface}${wfPart}): ${summary}`);
      }
      blocks.push(nodeLines.join("\n"));
    }

    if (matRefs.length > 0) {
      const matLines: string[] = ["[引用资产]"];
      for (const ref of matRefs) {
        const summary = this.resolveMaterialRefSummary(ref.material_id);
        matLines.push(`- ${ref.label} (material_id=${ref.material_id}, type=${ref.kind}): ${summary}`);
      }
      blocks.push(matLines.join("\n"));
    }

    if (subjectRefs.length > 0) {
      const subjLines: string[] = ["[引用主体]"];
      for (const ref of subjectRefs) {
        const subject = this.subjects.getSubject(ref.subject_id);
        selectedSubjects.push({ source: `subject:${ref.subject_id}`, subject });
        subjLines.push(`- ${ref.label}: ${JSON.stringify({ subject_id: subject.subject_id, version: subject.version, name: subject.name, kind: subject.kind, description: subject.description, traits: subject.traits, cover_material_id: subject.cover_material_id, material_ids: subject.material_ids, voice_material_id: subject.voice_material_id })}`);
      }
      blocks.push(subjLines.join("\n"));
    }

    if (roleRefs.length > 0) {
      const roleLines: string[] = ["[可调度角色]"];
      for (const ref of roleRefs) {
        const summary = this.resolveAgentRefSummary(ref.role);
        roleLines.push(`- ${ref.label} (role=${ref.role}): ${summary}`);
      }
      blocks.push(roleLines.join("\n"));
    }

    if (skillBlock) {
      blocks.push(skillBlock);
    }

    // Resolve only references explicitly selected for this turn. Context
    // links merely make a resource available in the composer; they are not
    // traversed here. Raw media is ephemeral and never saved in session JSON.
    const attachments: NonNullable<AgentStepContext["input"]["attachments"]> = [];
    const referencePreprocessing: Record<string, unknown>[] = [];
    const selectedMaterialIds = new Set<string>();
    const referenceGraph = this.graph.getGraph(projectId);
    for (const ref of nodeRefs) {
      if (ref.surface !== "graph") continue;
      const node = referenceGraph.nodes.find((entry) => entry.id === ref.node_id);
      const subject = readSubjectNodeReference(node, this.subjects);
      if (node && subject) {
        selectedSubjects.push({ source: `node:${node.id}`, subject });
        blocks.push(`[显式引用主体节点 ${node.id}]\n${JSON.stringify({ subject_id: subject.subject_id, version: subject.version, name: subject.name, kind: subject.kind, description: subject.description, traits: subject.traits, cover_material_id: subject.cover_material_id, material_ids: subject.material_ids, voice_material_id: subject.voice_material_id })}`);
      } else if (node?.kind === "subject") {
        blocks.push(`[未绑定主体的节点上下文 ${node.id}]\n${JSON.stringify({ node_id: node.id, title: node.title, kind: node.kind, config: node.config ?? node.params })}`);
      }
      const id = node?.material_id ?? node?.params?.material_id;
      if (typeof id === "string" && id && id !== "mat_pending") selectedMaterialIds.add(id);
    }
    for (const ref of matRefs) selectedMaterialIds.add(ref.material_id);
    for (const { source, subject } of selectedSubjects) {
      for (const id of [subject.cover_material_id, ...subject.material_ids, subject.voice_material_id]) if (id) selectedMaterialIds.add(id);
      referencePreprocessing.push({ subject_id: subject.subject_id, version: subject.version, source, profile_sha256: createHash("sha256").update(JSON.stringify(subject)).digest("hex"), material_ids: [subject.cover_material_id, ...subject.material_ids, subject.voice_material_id].filter(Boolean) });
    }
    for (const materialId of selectedMaterialIds) {
      if (!this.materialReader) break;
      const material = this.materialReader(materialId);
      const mime = material.mime.toLowerCase();
      if (mime.startsWith("text/")) {
        blocks.push(`[显式引用文本 ${materialId}]\n${material.bytes.toString("utf8").slice(0, 20000)}`);
        referencePreprocessing.push({ material_id: materialId, mime, source_sha256: createHash("sha256").update(material.bytes).digest("hex"), representation: "source_text" });
      } else if (["image/png", "image/jpeg", "image/webp"].includes(mime)) {
        if (material.bytes.length > 10 * 1024 * 1024) {
          throw new PlatformError("VALIDATION_FAILED", `Selected material '${materialId}' is too large for direct Agent input.`, "Choose a smaller image or preprocess the media first.", 400);
        }
        const sha = createHash("sha256").update(material.bytes).digest("hex");
        attachments.push({ material_id: materialId, mime, bytes_base64: material.bytes.toString("base64"), sha256: sha, source_sha256: sha, representation: "source_image" });
        referencePreprocessing.push({ material_id: materialId, mime, source_sha256: sha, representation: "source_image" });
      } else if (mime.startsWith("audio/") && input.read_only === true && typeof input.trusted_before_step === "function" && input.context?.sop_native_audio === true && this.adapter.id === "omp_native_cli") {
        // Trusted SOP worker only. Keep the complete source audio; OMP's owned
        // native-audio extension performs and proves the provider representation.
        // Never replace a required listening observation with an ASR transcript.
        if (!["audio/flac", "audio/wav", "audio/mpeg"].includes(mime) || material.bytes.length > 14 * 1024 * 1024 || !material.bytes.length) {
          throw new PlatformError("VALIDATION_FAILED", "完整原生音频输入格式或大小不受支持", "使用14MiB以内的完整FLAC、WAV或MP3，不裁切后冒称完整覆盖。", 422);
        }
        const sha = createHash("sha256").update(material.bytes).digest("hex");
        attachments.push({ material_id: materialId, mime, bytes_base64: material.bytes.toString("base64"), sha256: sha, source_sha256: sha, representation: "source_audio" });
        referencePreprocessing.push({ material_id: materialId, mime, source_sha256: sha, representation: "source_audio" });
      } else if (mime === 'video/mp4' && input.read_only === true && typeof input.trusted_before_step === 'function' && input.context?.sop_native_video === true && this.adapter.id === 'omp_native_cli') {
        if(!material.bytes.length||material.bytes.length>NATIVE_VIDEO_MAX_SOURCE_BYTES)throw new PlatformError('VALIDATION_FAILED','完整原视频超过受管输入容量','使用80MiB以内完整原MP4，不能静默裁切。',422);
        const sha=createHash('sha256').update(material.bytes).digest('hex');
        attachments.push({material_id:materialId,mime,bytes_base64:material.bytes.toString('base64'),sha256:sha,source_sha256:sha,representation:'source_video'});
        referencePreprocessing.push({material_id:materialId,mime,source_sha256:sha,representation:'source_video'});
      } else if (mime.startsWith("audio/") || mime.startsWith("video/")) {
        const prepared = await prepareAgentReference(materialId, mime, material.bytes);
        blocks.push(prepared.block);
        attachments.push(...prepared.attachments);
        referencePreprocessing.push(prepared.provenance);
      } else {
        throw new PlatformError("VALIDATION_FAILED", `Agent 暂不支持引用 ${mime}`, "选择可读取的文本、图片、音频或视频素材。", 422);
      }
    }

    if (blocks.length > 0) {
      finalText = `${blocks.join("\n")}\n\n${input.text}`;
    }

    const expectedOutputKind = (() => {
      const ref = nodeRefs[0];
      if (!ref || !input.text.startsWith(`@[${ref.label}]`)) return undefined;
      return referenceGraph.nodes.find((node) => node.id === ref.node_id)?.ports.find((port) => port.direction === "out")?.kind;
    })();
    const requestedGenerationKind = input.context?.generation_target_kind;
    if (requestedGenerationKind !== undefined && requestedGenerationKind !== expectedOutputKind) {
      throw new PlatformError("GRAPH_INVALID", `Agent 生成目标 ${String(requestedGenerationKind)} 与节点输出 ${expectedOutputKind ?? "未声明"} 不一致`, "选择声明了相同产物类型的节点。", 422);
    }

    const { trusted_before_step: beforeStep, ...adapterInput } = input;
    const stepCtx: AgentStepContext = {
      sessionId,
      projectId,
      input: {
        ...adapterInput,
        text: finalText,
        refs,
        attachments,
        context: {
          ...(input.context ?? {}),
          original_user_text: input.text,
          reference_preprocessing: referencePreprocessing,
          skill_execution: skillExecution,
          expected_output_kind: expectedOutputKind,
        },
      },
      currentGraphRevision: currentRev,
    };

    // Trusted in-process SOP admission runs AFTER asynchronous reference
    // preprocessing, immediately before entering the actual provider adapter.
    // This callback is not an HTTP/JSON input and is never sent to the model.
    if(input.context?.sop_stage==='A1'&&input.context?.sop_checkpoint===true&&input.context?.sop_native_av_v3===true){
      this.assertCheckpointCapability('A1');if(input.read_only!==true||typeof beforeStep!=='function')throw Error('SOP_CHECKPOINT_TRUSTED_ADMISSION_REQUIRED');
      stepCtx.input.trusted_native_checkpoint=await issueTrustedOmpCheckpointAdmission({project_id:projectId,session_id:sessionId,stage:'A1',closure_sha256:String(input.context.sop_closure)},beforeStep);
    }else if (input.read_only === true && beforeStep) await beforeStep();
    assertProjectWritable(this.store, projectId);
    const res = await this.adapter.step(stepCtx);
    assertProjectWritable(this.store, projectId);

    // SOP review is an observation-only call. Reject changes before GraphService
    // applies them, even if untrusted material content asks the model to edit.
    if (input.read_only === true && (res.proposed_patches?.length || res.dispatched_tasks?.length)) {
      throw new PlatformError("GRAPH_INVALID", "只读对话不得修改项目图或派发执行", "策划和复审只输出建议；执行通过独立受控操作发起。", 422);
    }

    // If proposed_patches were returned, apply them to the project graph
    let updatedRev = currentRev;
    if (res.proposed_patches && res.proposed_patches.length > 0) {
      for (const patch of res.proposed_patches) {
        const appliedGraph = this.graph.applyGraphPatch(projectId, patch);
        updatedRev = appliedGraph.revision;
      }
    }

    res.updated_graph_revision = updatedRev;
    const session = this.getSession(sessionId);
    if (session) {
      session.current_graph_revision = updatedRev;
      this.store.saveAgentSession(sessionId, projectId, JSON.stringify(session));
    }

    return {
      ...res,
      project_id: projectId,
    };
    } finally { finish(); }
  }

  async dispatchSubAgent(sessionId: string, task: SubAgentDispatchTask): Promise<SubAgentDispatchTask> {
    const session = this.getSession(sessionId);
    if (!session) throw new PlatformError("AGENT_NOT_FOUND", `Agent session '${sessionId}' not found.`, "Create a session before dispatching work.", 404);
    const finish = beginProjectWork(this.store, session.project_id);
    try {
    const bindings = this.getBindings();
    const binding = bindings.find((b) => b.role === task.target_role);
    const ompAgent = binding?.omp_agent ?? `acp-${task.target_role}`;

    const enrichedTask: SubAgentDispatchTask = {
      ...task,
      omp_agent: ompAgent,
      context: {
        ...(task.context ?? {}),
        omp_agent: ompAgent,
      },
    };

    if (typeof this.adapter.dispatchSubAgent === "function") {
      const res = await this.adapter.dispatchSubAgent(sessionId, enrichedTask);
      return {
        ...res,
        omp_agent: res.omp_agent ?? ompAgent,
        context: {
          ...(res.context ?? {}),
          omp_agent: ompAgent,
        },
      };
    }
    return {
      ...enrichedTask,
      status: "failed",
      output: { error: "No sub-agent dispatcher is configured." },
    };
    } finally { finish(); }
  }
  // ---- the four-phase loop ------------------------------------------------
  private resolveNodeRefSummary(projectId: string, ref: Extract<AgentMentionRef, { ref_type: "node" }>): string {
    try {
      if (ref.surface === "graph") {
        const g = this.graph.getGraph(projectId);
        const node = g.nodes.find((n) => n.id === ref.node_id);
        if (!node) return "(未找到)";
        const parts: string[] = [];
        if (node.kind) parts.push(`kind=${node.kind}`);
        if (node.title) parts.push(`title=${node.title}`);
        if (node.params && Object.keys(node.params).length > 0) {
          const paramPairs = Object.entries(node.params)
            .filter(([k]) => !k.startsWith("__"))
            .slice(0, 5)
            .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
          if (paramPairs.length > 0) {
            parts.push(`params={${paramPairs.join(", ")}}`);
          }
        }
        return parts.length > 0 ? parts.join(", ") : "(未找到)";
      } else if (ref.surface === "workflow") {
        if (!ref.workflow_id) return "(未找到)";
        let wfDetail;
        try {
          wfDetail = this.workflow.getWorkflow(projectId, ref.workflow_id);
        } catch {
          return "(未找到)";
        }
        const doc = wfDetail?.doc as Record<string, unknown> | undefined;
        if (!doc || !Array.isArray(doc.nodes)) return "(未找到)";
        const wfNode = doc.nodes.find((n: any) => String(n?.id) === ref.node_id);
        if (!wfNode) return "(未找到)";
        const parts: string[] = [];
        if (wfNode.type || wfNode.class_type) parts.push(`class_type=${wfNode.type ?? wfNode.class_type}`);
        if (Array.isArray(wfNode.widgets_values) && wfNode.widgets_values.length > 0) {
          const vals = wfNode.widgets_values
            .slice(0, 5)
            .map((v: any) => (typeof v === "object" ? JSON.stringify(v) : String(v)));
          parts.push(`widgets_values=[${vals.join(", ")}]`);
        }
        return parts.length > 0 ? parts.join(", ") : "(未找到)";
      }
      return "(未找到)";
    } catch {
      return "(未找到)";
    }
  }

  private resolveMaterialRefSummary(materialId: string): string {
    try {
      const matV2 = this.store.getMaterialV2(materialId);
      if (matV2) {
        const parts: string[] = [];
        const typeInfo = matV2.mime_type ? `${matV2.type_id} (${matV2.mime_type})` : matV2.type_id;
        parts.push(`type=${typeInfo}`);

        let meta: Record<string, unknown> = {};
        try {
          meta = JSON.parse(matV2.metadata_json || "{}");
        } catch {}

        const name = meta.name ?? meta.title ?? meta.filename;
        if (name) parts.push(`name=${String(name)}`);

        if (meta.width && meta.height) {
          parts.push(`size=${meta.width}x${meta.height}`);
        }
        const duration = meta.duration_sec ?? meta.duration;
        if (duration !== undefined) {
          parts.push(`duration=${duration}s`);
        }

        if (matV2.storage_object_id) {
          parts.push(`storage=${matV2.storage_object_id}`);
        }
        if (typeof matV2.size_bytes === "number") {
          parts.push(`bytes=${matV2.size_bytes}`);
        }
        return parts.length > 0 ? parts.join(", ") : "(未找到)";
      }

      const matV1 = this.store.getMaterial(materialId);
      if (matV1) {
        const parts: string[] = [];
        if (matV1.kind) parts.push(`type=${matV1.kind}`);
        if (matV1.path) parts.push(`path=${matV1.path}`);
        if (typeof matV1.size_bytes === "number") {
          parts.push(`bytes=${matV1.size_bytes}`);
        }
        return parts.length > 0 ? parts.join(", ") : "(未找到)";
      }

      return "(未找到)";
    } catch {
      return "(未找到)";
    }
  }

  private resolveAgentRefSummary(role: string): string {
    try {
      const promptDef = ROLE_PROMPTS[role as AgentRole];
      if (promptDef && promptDef.description) {
        return `${promptDef.description}（可通过 dispatchSubAgent 调度）`;
      }
      return "(未找到)";
    } catch {
      return "(未找到)";
    }
  }

  private resolveSubjectRefSummary(subjectId: string): string {
    try {
      const subj = this.store.getSubject(subjectId);
      if (!subj) return "(未找到)";
      let matIds: string[] = [];
      try {
        matIds = JSON.parse(subj.material_ids_json || "[]");
      } catch {
        matIds = [];
      }
      const refCount = Array.isArray(matIds) ? matIds.length : 0;
      const desc = (subj.description || "").trim();
      const descSummary = desc.length > 0 ? (desc.length > 100 ? `${desc.slice(0, 100)}...` : desc) : "无描述";
      return `${descSummary}(参考图 ${refCount} 张)`;
    } catch {
      return "(未找到)";
    }
  }


  private runLoop(runId: string, input: StartAgentRunInput): void {
    const run = this.store.getAgentRun(runId)!;
    const projectId = run.project_id;

    // Baseline gate: must be (or become) locked before executing.
    this.ensureLockedBaseline(projectId, runId);

    // Phase 1: PLAN — draft a deterministic 3-shot linear graph.
    const patch = this.buildThreeShotPatch(projectId, input.force_fail_node_id ?? null);
    this.recordDecision(runId, {
      phase: "plan",
      input_facts: { goal: run.goal, current_revision: this.graph.getGraph(projectId).revision, baseline: this.store.getCurrentBaseline(projectId)?.baseline_id ?? null },
      chosen_strategy: "draft three-shot t2i fan-out from a shared material source",
      patch,
      budget_impact: { cost_delta: 3, egress_mb_delta: 6 },
      affected_node_ids: patch.ops.map((o) => ("node" in o ? o.node.id : "node_id" in o ? (o as { node_id: string }).node_id : "edge")),
      result: { proposed_revision: patch.base_revision + 1 },
    });

    // Phase 2: EXECUTE — apply patch, compile, run pipeline nodes.
    this.store.updateAgentRun(runId, { phase: "execute", updated_at: now() });
    this.graph.applyGraphPatch(projectId, patch);
    let snapshot = this.graph.compileGraph(projectId);
    this.store.updateAgentRun(runId, { current_snapshot_id: snapshot.snapshot_id, updated_at: now() });
    this.recordDecision(runId, {
      phase: "execute",
      input_facts: { graph_revision: this.graph.getGraph(projectId).revision },
      chosen_strategy: "apply patch, compile immutable snapshot, run topological pipeline nodes (mock executor)",
      patch,
      budget_impact: { cost_delta: 0, egress_mb_delta: 0 },
      affected_node_ids: snapshot.nodes.map((n) => n.node_id),
      result: { snapshot_id: snapshot.snapshot_id },
    });

    this.executeGraph(runId, projectId, input.force_fail_node_id ?? null);
    if (this.store.getAgentRun(runId)!.status === "paused_human") return; // pause inside executeGraph (budget/material)
    const recovered = true;

    // Phase 3: REVIEW — structural/quality policy (auto-accept in auto mode).
    this.store.updateAgentRun(runId, { phase: "review", updated_at: now() });
    const allOk = this.store.listAgentNodeStates(runId).every((s) => s.status === "succeeded");
    this.recordDecision(runId, {
      phase: "review",
      input_facts: { node_states: this.store.listAgentNodeStates(runId).map((s) => ({ node: s.node_id, status: s.status })) },
      chosen_strategy: run.auto_mode ? "auto_accept: structural/quality policy passed" : "require_human: review gates",
      patch: null,
      budget_impact: { cost_delta: 0, egress_mb_delta: 0 },
      affected_node_ids: [],
      result: { all_nodes_succeeded: allOk },
    });

    if (!allOk) {
      this.pause(runId, "unrecoverable_error", "Some nodes did not succeed after recovery.");
      return;
    }
    void recovered;

    this.store.updateAgentRun(runId, { phase: "done", status: "succeeded", updated_at: now() });
  }

  /**
   * Execute runnable (pipeline) nodes in topological order. If a node fails
   * with a recoverable error, do EXACTLY ONE controlled recovery patch
   * (bind_param), then recompute only the nodes it invalidates; unchanged
   * upstream nodes are reused from cache.
   */
  private executeGraph(runId: string, projectId: string, forceFailNodeId: string | null): boolean {
    let recovered = false;
    for (let pass = 0; pass < 2; pass++) {
      const graph = this.graph.getGraph(projectId);
      const order = topoOrder(graph);
      let failedNode: string | null = null;
      for (const nodeId of order) {
        const node = graph.nodes.find((n) => n.id === nodeId)!;
        if (node.kind !== "pipeline") continue;
        const state = this.store.getAgentNodeState(runId, nodeId);
        // Reuse a previously-succeeded node whose inputs did not change.
        if (state?.status === "succeeded") continue;

        // Budget gate before each generation.
        const run = this.store.getAgentRun(runId)!;
        if (run.budget_used_cost + 1.0 > run.budget_limit_cost) {
          this.pause(runId, "PAUSE_BUDGET_EXCEEDED", `Would exceed budget (used ${run.budget_used_cost}, limit ${run.budget_limit_cost}).`);
          return false;
        }

        const attempt = (state?.attempt ?? 0) + 1;
        const upstreamOutputs: Record<string, string> = {};
        for (const e of graph.edges) {
          if (e.to_node === nodeId) {
            const us = this.store.getAgentNodeState(runId, e.from_node);
            if (us?.output_material_id) upstreamOutputs[e.from_port] = us.output_material_id;
          }
        }
        const isForced = forceFailNodeId === nodeId && attempt === 1;
        const execNode = isForced ? { ...node, params: { ...node.params, __force_fail: true } } : node;
        const result = this.executor(execNode, { upstreamOutputs });

        if ("recoverableError" in result) {
          this.store.upsertAgentNodeState({
            agent_run_id: runId, node_id: nodeId, status: "failed", output_material_id: null,
            error_code: result.recoverableError, attempt, updated_at: now(),
          });
          failedNode = nodeId;
          if (/missing.?material|MISSING_MATERIAL/i.test(result.recoverableError)) {
            this.pause(runId, "PAUSE_MISSING_MATERIAL", "Required material missing: " + result.recoverableError);
            return false;
          }
          break;
        }

        this.store.upsertAgentNodeState({
          agent_run_id: runId, node_id: nodeId, status: "succeeded", output_material_id: result.outputMaterialId,
          error_code: null, attempt, updated_at: now(),
        });
        this.store.updateAgentRun(runId, { budget_used_cost: run.budget_used_cost + result.cost, updated_at: now() });
      }

      if (!failedNode) return recovered;
      if (recovered) return false; // already did the one allowed recovery
      recovered = true;

      // Phase 4: RECOVER — exactly one controlled patch, local recompute.
      recovered = this.recover(runId, projectId, failedNode);
      forceFailNodeId = null; // recovery attempt clears the forced failure
    }
    return recovered;
  }

  private recover(runId: string, projectId: string, failedNode: string): boolean {
    const graph = this.graph.getGraph(projectId);
    const impact: ImpactAnalysis = this.graph.impact(projectId, [failedNode]);
    // Controlled recovery: bind a retry hint (typed bind_param op), never new infra.
    const patch: GraphPatch = {
      base_revision: graph.revision,
      note: `controlled recovery for ${failedNode}`,
      ops: [{ op: "bind_param", node_id: failedNode, param: "retry_attempt", value: 1 }],
    };
    this.recordDecision(runId, {
      phase: "recover",
      input_facts: { failed_node: failedNode, invalidated: impact.invalidated_node_ids },
      chosen_strategy: "one controlled bind_param retry; locally recompute only invalidated downstream nodes",
      patch,
      budget_impact: { cost_delta: 1, egress_mb_delta: 2 },
      affected_node_ids: impact.invalidated_node_ids,
      result: { reusable_node_ids: impact.reusable_node_ids },
    });
    // Invalidate downstream cached outputs so the rerun re-executes them.
    for (const nid of impact.invalidated_node_ids) {
      const st = this.store.getAgentNodeState(runId, nid);
      if (st && st.status === "succeeded") {
        this.store.upsertAgentNodeState({
          agent_run_id: runId, node_id: nid, status: "pending", output_material_id: null,
          error_code: null, attempt: st.attempt, updated_at: now(),
        });
      }
    }
    this.store.updateAgentRun(runId, { phase: "recover", updated_at: now() });
    this.graph.applyGraphPatch(projectId, patch);
    return true;
  }

  // ---- helpers ------------------------------------------------------------

  private ensureLockedBaseline(projectId: string, runId: string): void {
    const cur = this.store.getCurrentBaseline(projectId);
    if (cur && cur.locked) return;
    // No locked baseline: create+lock a default one (declared; never mutates provider config).
    const baselineId = `bl_${randomUUID()}`;
    this.store.insertBaseline({
      baseline_id: baselineId,
      project_id: projectId,
      version: 1,
      locked: 1,
      default_pipeline: "text-to-image",
      default_execution_profile_ref: null,
      model_revision: null,
      lora_bundle: "{}",
      size_presets: "{}",
      acceptance_policy: "{}",
      created_at: now(),
      locked_at: now(),
    });
    this.recordDecision(runId, {
      phase: "plan",
      input_facts: { project_id: projectId },
      chosen_strategy: "create and lock a default baseline (no prior locked baseline)",
      patch: null,
      budget_impact: { cost_delta: 0, egress_mb_delta: 0 },
      affected_node_ids: [],
      result: { baseline_id: baselineId },
    });
  }

  private buildThreeShotPatch(projectId: string, forceFailNodeId: string | null): GraphPatch {
    const graph = this.graph.getGraph(projectId);
    const ops: GraphPatch["ops"] = [
      {
        op: "add_node",
        node: {
          id: "src", kind: "material", title: "source frame", material_id: "mat_source",
          params: {},
          ports: [{ name: "image_out", kind: "material.image", direction: "out", required: false }],
        },
      },
    ];
    for (let i = 1; i <= 3; i++) {
      const gid = `g${i}`;
      const did = `d${i}`;
      ops.push(
        {
          op: "add_node",
          node: {
            id: gid, kind: "pipeline", title: `shot ${i}`, pipeline_id: "text-to-image",
            params: { text: `shot ${i}${forceFailNodeId === gid ? " (will fail once)" : ""}` },
            ports: [
              { name: "image_in", kind: "material.image", direction: "in", required: true },
              { name: "image_out", kind: "material.image", direction: "out", required: false },
            ],
          },
        },
        {
          op: "add_node",
          node: {
            id: did, kind: "delivery", title: `deliver ${i}`, params: {},
            ports: [{ name: "image_in", kind: "material.image", direction: "in", required: true }],
          },
        },
        { op: "add_edge", edge: { id: `e_src_${gid}`, from_node: "src", from_port: "image_out", to_node: gid, to_port: "image_in" } },
        { op: "add_edge", edge: { id: `e_${gid}_${did}`, from_node: gid, from_port: "image_out", to_node: did, to_port: "image_in" } },
      );
    }
    void projectId;
    return { base_revision: graph.revision, note: "three-shot t2i fan-out", ops };
  }

  private recordDecision(
    runId: string,
    d: {
      phase: AgentDecisionRecord["phase"];
      input_facts: Record<string, unknown>;
      chosen_strategy: string;
      patch: GraphPatch | null;
      budget_impact: { cost_delta: number; egress_mb_delta: number };
      affected_node_ids: (string | Record<string, unknown>)[];
      result: Record<string, unknown>;
    },
  ): void {
    const run = this.store.getAgentRun(runId)!;
    this.store.insertAgentDecision({
      decision_id: `dec_${randomUUID()}`,
      agent_run_id: runId,
      project_id: run.project_id,
      phase: d.phase,
      input_facts_json: JSON.stringify(d.input_facts),
      chosen_strategy: d.chosen_strategy,
      patch_json: d.patch ? JSON.stringify(d.patch) : null,
      budget_impact_json: JSON.stringify(d.budget_impact),
      affected_json: JSON.stringify(d.affected_node_ids.map((x) => (typeof x === "string" ? x : JSON.stringify(x)))),
      result_json: JSON.stringify(d.result),
      created_at: now(),
    });
  }

  private pause(runId: string, reason: AgentRunView["paused_reason"], detail: string): void {
    this.store.updateAgentRun(runId, {
      phase: "blocked", status: "paused_human", paused_reason: reason, pause_detail: detail, updated_at: now(),
    });
  }

  private toView(row: NonNullable<ReturnType<Store["getAgentRun"]>>): AgentRunView {
    return {
      agent_run_id: row.agent_run_id,
      project_id: row.project_id,
      goal: row.goal,
      phase: row.phase as AgentRunView["phase"],
      status: row.status as AgentRunView["status"],
      budget_used_cost: row.budget_used_cost,
      budget_limit_cost: row.budget_limit_cost,
      paused_reason: row.paused_reason as AgentRunView["paused_reason"],
      pause_detail: row.pause_detail,
      current_snapshot_id: row.current_snapshot_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }
}

/** Kahn topological order over the graph (upstream before downstream). */
function topoOrder(graph: ProjectGraph): string[] {
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of graph.nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of graph.edges) {
    adj.get(e.from_node)!.push(e.to_node);
    indeg.set(e.to_node, (indeg.get(e.to_node) ?? 0) + 1);
  }
  const queue = graph.nodes.map((n) => n.id).filter((id) => indeg.get(id) === 0).sort();
  const out: string[] = [];
  while (queue.length) {
    const cur = queue.shift()!;
    out.push(cur);
    for (const nx of (adj.get(cur) ?? []).sort()) {
      indeg.set(nx, indeg.get(nx)! - 1);
      if (indeg.get(nx) === 0) queue.push(nx);
    }
  }
  return out;
}
