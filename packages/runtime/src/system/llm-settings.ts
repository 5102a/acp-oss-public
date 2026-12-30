import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LlmSettings, SaveLlmSettings, PlatformError } from '@acp/contract';
import type { Store } from '../db.ts';
import { queueAgentAdapter } from '../execution/generation-queue.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { RealAnthropicAgentAdapter, type GatewayAgentRoute } from '@acp/adapter-agent-omp';

/** Credentials stay in the Runtime secrets directory; public views never contain them. */
export class LlmSettingsService {
  private readonly file: string;
  constructor(dataDir: string, private readonly env: NodeJS.ProcessEnv = process.env, private readonly fetchImpl?: typeof fetch, private readonly store?: Store) {
    this.file = join(dataDir, 'secrets', 'llm-providers.json');
  }

  private read(): SaveLlmSettings {
    let bytes: string;
    try { bytes = readFileSync(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PlatformError('ADAPTER_UNAVAILABLE', 'LLM 配置无法读取', '检查 Runtime 配置文件权限。', 503);
      const base = (this.env.ACP_LLM_BASE_URL ?? this.env.ANTHROPIC_BASE_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
      const model = this.env.ACP_REAL_AGENT_MODEL ?? 'default-model';
      return { revision: 0, default_provider: 'local-gateway', default_model: model, providers: [{ id: 'local-gateway', name: 'Configured LLM Gateway',
        protocol: 'openai', base_url: base.endsWith('/v1') ? base : `${base}/v1`, models: [model], api_key: this.env.ANTHROPIC_API_KEY ?? null }] };
    }
    try { return SaveLlmSettings.parse(JSON.parse(bytes)); }
    catch { throw new PlatformError('ADAPTER_UNAVAILABLE', 'LLM 配置文件无效', '修复配置文件；不会自动覆盖或回退其他模型。', 503); }
  }

  get(): LlmSettings {
    const current = this.read();
    return LlmSettings.parse({ ...current, providers: current.providers.map(({ api_key, ...provider }) => ({ ...provider, has_api_key: !!api_key })) });
  }

  save(raw: unknown): LlmSettings {
    const input = SaveLlmSettings.parse(raw), current = this.read();
    if (input.revision !== current.revision) throw new PlatformError('GRAPH_CONFLICT', 'LLM 配置已被其他页面修改', '重新读取配置后再保存。', 409);
    const providers = input.providers.map(provider => {
      const old = current.providers.find(item => item.id === provider.id);
      const sameTarget = old && old.base_url.replace(/\/+$/, '') === provider.base_url.replace(/\/+$/, '') && old.protocol === provider.protocol;
      if (provider.api_key === undefined && old?.api_key && !sameTarget) throw new PlatformError('VALIDATION_FAILED', '更换 API 地址或协议时需要重新填写密钥', '填写新密钥；无需密钥的网关可勾选清除密钥。', 400);
      return { ...provider, api_key: provider.api_key === undefined ? old?.api_key ?? null : provider.api_key };
    });
    const next = { ...input, providers, revision: current.revision + 1 };
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.file);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return this.get();
  }

  route(model?: string): GatewayAgentRoute {
    assertZeroPaidAllowed("llm_gateway", "LlmSettingsService.route", this.env);
    const settings = this.read(), providers = [...settings.providers].sort((a, b) => Number(b.id === settings.default_provider) - Number(a.id === settings.default_provider));
    const provider = model ? providers.find(item => item.models.includes(model)) : providers.find(item => item.id === settings.default_provider);
    if (!provider) throw new PlatformError('ADAPTER_UNAVAILABLE', '未配置所需模型：' + model, '在LLM配置的Provider中登记该精确模型；不会改用默认模型。', 503);
    return { provider: provider.id, baseUrl: provider.base_url, apiKey: provider.api_key ?? '', model: model ?? settings.default_model, protocol: provider.protocol };
  }

  adapter(maxTokens = 32768): RealAnthropicAgentAdapter {
    assertZeroPaidAllowed("llm_gateway", "LlmSettingsService.adapter", this.env);
    const adapter = new RealAnthropicAgentAdapter({ ...this.route(), maxTokens, fetchImpl: this.fetchImpl, resolveRoute: () => this.route() });
    return this.store ? queueAgentAdapter(adapter, this.store) : adapter;
  }

  async test() {
    assertZeroPaidAllowed("llm_gateway", "LlmSettingsService.test", this.env);
    // Snapshot this test so a concurrent settings save cannot change its target mid-request.
    const route = this.route(), adapter = new RealAnthropicAgentAdapter({ ...route, maxTokens: 2048, fetchImpl: this.fetchImpl });
    if (this.store) queueAgentAdapter(adapter, this.store);
    const session = await adapter.createSession('llm-connection-test');
    await adapter.step({ sessionId: session.session_id, projectId: session.project_id, input: { text: '只回复 OK。', read_only: true } });
    return { provider: route.provider!, requested_model: route.model, reported_model: (session.messages.at(-1)?.metadata.reported_model as string | undefined) ?? null };
  }
}
