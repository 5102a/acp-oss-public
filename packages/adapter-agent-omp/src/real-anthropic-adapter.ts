import { randomUUID } from "node:crypto";
import { PlatformError, type AgentRole, type AgentSession, type AgentStepResponse } from "@acp/contract";
import type { AgentAdapter, AgentStepContext } from "@acp/sdk";

type AnthropicBlock = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export type GatewayAgentRoute = { provider?: string; baseUrl: string; apiKey: string; model: string; protocol?: 'openai' | 'anthropic' };

/** Compatible Messages / Chat Completions adapter; route is snapshotted per request. */
export class RealAnthropicAgentAdapter implements AgentAdapter {
  readonly id = "anthropic-local-gateway";
  readonly supportedRoles: readonly AgentRole[] = ["director", "storyboarder", "stylist", "dispatcher", "reviewer", "custom"];
  private readonly sessions = new Map<string, AgentSession>();

  constructor(private readonly options: GatewayAgentRoute & { maxTokens?: number; fetchImpl?: typeof fetch; resolveRoute?: () => GatewayAgentRoute }) {
    if (!options.baseUrl || !options.model) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "Real Agent requires a configured gateway, model and credential.", "Configure ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY and ACP_REAL_AGENT_MODEL.", 503);
    }
    if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > 128000)) throw new PlatformError("VALIDATION_FAILED", "Operator maxTokens must be an integer between 1 and 128000.", "Set an explicit supported output token cap.", 422);
  }

  async createSession(projectId: string, title?: string): Promise<AgentSession> {
    const at = new Date().toISOString();
    const session: AgentSession = {
      session_id: `real_sess_${randomUUID()}`,
      project_id: projectId,
      title: title || "真实模型创作对话",
      active_role: "director",
      execution_mode: "real_model",
      messages: [],
      current_graph_revision: 0,
      created_at: at,
      updated_at: at,
    };
    this.sessions.set(session.session_id, session);
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined { return this.sessions.get(sessionId); }
  restoreSession(session: AgentSession): void { this.sessions.set(session.session_id, session); }

  async step(ctx: AgentStepContext): Promise<AgentStepResponse> {
    const session = this.sessions.get(ctx.sessionId);
    if (!session || session.project_id !== ctx.projectId) {
      throw new PlatformError("AGENT_NOT_FOUND", "Real Agent session is unavailable.", "Create or restore a session before sending messages.", 404);
    }
    const attachments = ctx.input.attachments ?? [];
    const content: AnthropicBlock[] = [{ type: "text", text: ctx.input.text }];
    for (const attachment of attachments) {
      if (!["image/png", "image/jpeg", "image/webp"].includes(attachment.mime)) {
        throw new PlatformError("VALIDATION_FAILED", `The configured Agent model cannot read ${attachment.mime} directly.`, "Convert the selected resource to a supported image or text representation before sending.", 400);
      }
      content.push({ type: "image", source: { type: "base64", media_type: attachment.mime, data: attachment.bytes_base64 } });
    }
    const history = session.messages.filter((message) => message.role === "user" || message.role === "assistant").slice(-12).map((message) => ({
      role: message.role,
      content: message.content,
    }));
    const system = [
      "你是 ACP 创作平台的真实模型助手。只根据本次显式引用的素材及用户消息回答；未选择的画布参考线不可当作输入。",
      "请用中文回答。你不能假称已修改画布、生成图片、执行工作流或发布内容。节点变更必须由平台显式应用。",
      typeof ctx.input.context?.expected_output_kind === "string" ? `当前节点目标产物类型：${ctx.input.context.expected_output_kind}。` : "",
      typeof ctx.input.context?.generation_target_kind === "string" ? `本次仅为 ${ctx.input.context.generation_target_kind} 的真实执行准备提示词。结合用户要求、明确引用的素材与 Skill 输出，只返回一段可直接交给生成模型的具体提示词，不要解释、不要声称已生成产物；平台随后会运行并校验实际产物。` : "",
    ].filter(Boolean).join("\n");
    const ceiling = this.options.maxTokens ?? 1800;
    const requested = ctx.input.context?.sop_review_max_tokens;
    if (requested !== undefined && (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < 1 || requested > ceiling)) throw new PlatformError("VALIDATION_FAILED", "Review output token budget is invalid or exceeds the operator cap.", "Use an integer output budget within the configured cap.", 422);
    const maxTokens = typeof requested === "number" ? requested : ceiling;
    const route = this.options.resolveRoute?.() ?? this.options, openai = route.protocol === 'openai';
    const base = route.baseUrl.replace(/\/+$/, '');
    const endpoint = openai ? `${base}/chat/completions` : `${base.replace(/\/v1$/, '')}/v1/messages`;
    const messages = [...history, { role: 'user', content: openai ? content.map(part => part.type === 'text' ? part : {
      type: 'image_url', image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
    }) : content }];
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(endpoint, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', ...(route.apiKey ? openai ? { authorization: `Bearer ${route.apiKey}` } : { 'x-api-key': route.apiKey } : {}),
          ...(!openai ? { 'anthropic-version': '2023-06-01' } : {}) },
        body: JSON.stringify({ model: route.model, max_tokens: maxTokens,
          ...(openai ? { messages: [{ role: 'system', content: system }, ...messages],
            ...(ctx.input.context?.expected_json === true ? { response_format: { type: 'json_object' } } : {}) } : { system, messages }) }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new PlatformError('ADAPTER_UNAVAILABLE', '文本模型连接失败或超时', '检查 Agent 设置中的 API 地址和网关状态；本次请求不会自动重试。', 503);
    }
    if (!response.ok) {
      throw new PlatformError('ADAPTER_UNAVAILABLE', `文本模型请求失败（HTTP ${response.status}）`, '检查 Agent 设置中的模型、密钥及网关账号状态。', 503);
    }
    type Usage = Record<string, unknown>;
    let result: { id?: string; model?: string; usage?: Usage; stop_reason?: string; content?: Array<{ type: string; text?: string }>;
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }> };
    try { result = await response.json() as typeof result; }
    catch { throw new PlatformError('ADAPTER_UNAVAILABLE', '文本模型返回了无效的响应格式', '检查所选接口协议是否与 API 地址一致。', 502); }
    if (!result || typeof result !== 'object' || (openai ? !Array.isArray(result.choices) : !Array.isArray(result.content))) {
      throw new PlatformError('ADAPTER_UNAVAILABLE', '文本模型响应与所选协议不符', '检查 Agent 设置中的接口协议和 API 地址。', 502);
    }
    const stop = openai ? result.choices?.[0]?.finish_reason : result.stop_reason;
    if (stop === 'length' || stop === 'max_tokens') throw new PlatformError('ADAPTER_UNAVAILABLE', '文本模型输出达到长度上限，结果被截断', '缩短描述后重新请求；你的输入和选择已保留。', 502);
    const usage = result.usage;
    const counter = (key: string) => typeof usage?.[key] === 'number' && Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null;
    const providerUsage = usage && typeof usage === 'object' && !Array.isArray(usage) ? { input_tokens: counter(openai ? 'prompt_tokens' : 'input_tokens'), output_tokens: counter(openai ? 'completion_tokens' : 'output_tokens'), cache_creation_input_tokens: counter('cache_creation_input_tokens'), cache_read_input_tokens: counter('cache_read_input_tokens') } : null;
    const text = openai ? result.choices?.[0]?.message?.content : (result.content ?? []).filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
    const reply = typeof text === 'string' ? text.trim() : '';
    if (!reply) throw new PlatformError('ADAPTER_UNAVAILABLE', '文本模型没有返回文本', '检查网关响应与模型能力后重新请求。', 502);
    const at = new Date().toISOString();
    session.messages.push({
      message_id: `msg_${randomUUID()}`, role: "user", content: String(ctx.input.context?.original_user_text ?? ctx.input.text), refs: ctx.input.refs ?? [],
      metadata: { attached_materials: attachments.map((item) => ({ material_id: item.material_id, sha256: item.sha256, source_sha256: item.source_sha256 ?? item.sha256, mime: item.mime, representation: item.representation ?? "source_image", time_seconds: item.time_seconds ?? null })), reference_preprocessing: ctx.input.context?.reference_preprocessing ?? [], skill_execution: ctx.input.context?.skill_execution ?? null, expected_output_kind: ctx.input.context?.expected_output_kind ?? null, generation_target_kind: ctx.input.context?.generation_target_kind ?? null }, created_at: at,
    });
    session.messages.push({
      message_id: `msg_${randomUUID()}`, role: "assistant", content: reply, refs: [],
      metadata: { provider_request_id: typeof result.id === 'string' ? result.id : null, model: typeof result.model === 'string' ? result.model : route.model, reported_model: typeof result.model === 'string' ? result.model : null, requested_model: route.model, provider: route.provider ?? null, protocol: route.protocol ?? 'anthropic', provider_usage: providerUsage, request_max_tokens: maxTokens }, created_at: at,
    });
    session.updated_at = at;
    return { session_id: session.session_id, reply_text: reply, proposed_patches: [], dispatched_tasks: [], decisions: [], updated_graph_revision: ctx.currentGraphRevision ?? session.current_graph_revision, status: "succeeded" };
  }
}
