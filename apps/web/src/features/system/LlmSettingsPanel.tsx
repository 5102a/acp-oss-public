import { useEffect, useRef, useState } from 'react';
import type { LlmSettings, SaveLlmSettings } from '@acp/contract/system';
import { formatApiError } from '../../runtime-api.ts';
import { llmSettingsApi } from './llm-settings-api.ts';
import { FormSection, Stack, FormGrid, ActionBar, Alert, Button, Checkbox, Field, Input, Loading, Section, Select, Textarea } from '../../design-system/index.ts';

type Provider = Omit<SaveLlmSettings['providers'][number], 'models'> & { models_text: string; has_api_key: boolean; clear_key: boolean };
const models = (provider: Provider) => provider.models_text.split(/\r?\n/).map(value => value.trim()).filter(Boolean);

export function LlmSettingsPanel(): JSX.Element {
  const [settings, setSettings] = useState<LlmSettings | null>(null), [providers, setProviders] = useState<Provider[]>([]);
  const [selected, setSelected] = useState(''), [model, setModel] = useState('');
  const [busy, setBusy] = useState('读取'), [dirty, setDirty] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const request = useRef(0);
  const apply = (next: LlmSettings) => {
    setSettings(next); setSelected(next.default_provider); setModel(next.default_model);
    setProviders(next.providers.map(provider => ({ ...provider, api_key: '', clear_key: false, models_text: provider.models.join('\n') })));
    setDirty(false);
  };
  const load = async () => {
    const ticket = ++request.current; setBusy('读取'); setError(''); setMessage('');
    try { const next = await llmSettingsApi.getLlmSettings(); if (ticket === request.current) apply(next); }
    catch (cause) { if (ticket === request.current) setError(formatApiError(cause)); }
    finally { if (ticket === request.current) setBusy(''); }
  };
  useEffect(() => { void load(); return () => { request.current++; }; }, []);
  const change = (id: string, patch: Partial<Provider>) => {
    setProviders(items => items.map(item => item.id === id ? { ...item, ...patch } : item)); setDirty(true); setMessage('');
  };
  const save = async () => {
    if (!settings) return;
    const ticket = ++request.current; setBusy('保存'); setError(''); setMessage('');
    try {
      const next = await llmSettingsApi.saveLlmSettings({ revision: settings.revision, default_provider: selected, default_model: model,
        providers: providers.map(({ models_text, has_api_key, clear_key, api_key, ...provider }) => ({ ...provider,
          models: models({ ...provider, models_text, has_api_key, clear_key }), ...(clear_key ? { api_key: null } : api_key ? { api_key } : {}) })) });
      if (ticket === request.current) { apply(next); setMessage('已保存，下一次请求使用新的默认模型。'); }
    } catch (cause) { if (ticket === request.current) setError(formatApiError(cause)); }
    finally { if (ticket === request.current) setBusy(''); }
  };
  const test = async () => {
    const ticket = ++request.current; setBusy('测试'); setError(''); setMessage('');
    try {
      const result = await llmSettingsApi.testLlm();
      if (ticket === request.current) setMessage(`连接成功 · 请求模型：${result.requested_model}；网关返回模型：${result.reported_model ?? '未提供'}。`);
    } catch (cause) { if (ticket === request.current) setError(formatApiError(cause)); }
    finally { if (ticket === request.current) setBusy(''); }
  };
  return <Section title="LLM 与 API" description="配置普通 Agent 对话、资产 AI 润色与差分提示词使用的模型。音视频独立评审沿用各自的受控配置。">
    <Stack className="llm-settings">
      {busy && <Loading label={`正在${busy} LLM 配置…`} />}
      {error && <Alert tone="danger">{error}</Alert>}
      {message && <Alert tone="ok">{message}</Alert>}
      {settings && <FormSection title="默认模型与 Provider" disabled={!!busy}>
        <FormGrid className="llm-settings-grid">
          <Field label="默认 Provider"><Select value={selected} onValueChange={id => { setSelected(id); setModel(models(providers.find(item => item.id === id)!)[0] ?? ''); setDirty(true); setMessage(''); }}>
            {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name || '未命名 Provider'}</option>)}
          </Select></Field>
          <Field label="默认模型"><Select value={model} onValueChange={value => { setModel(value); setDirty(true); setMessage(''); }}>
            {[...new Set(models(providers.find(item => item.id === selected) ?? providers[0]!))].map(value => <option key={value} value={value}>{value}</option>)}
          </Select></Field>
        </FormGrid>
        {providers.map(provider => <FormSection key={provider.id} title={provider.name || "未命名 Provider"}>
            <FormGrid className="llm-settings-grid">
              <Field label="Provider 名称"><Input maxLength={100} value={provider.name} onChange={event => change(provider.id, { name: event.target.value })} /></Field>
              <Field label="接口协议"><Select value={provider.protocol} onValueChange={value => change(provider.id, { protocol: value as Provider['protocol'] })}>
                <option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic 兼容</option>
              </Select></Field>
            </FormGrid>
            <Field label="API 地址" hint={provider.protocol === 'openai' ? '填写到 API 根路径，例如 http://127.0.0.1:4000/v1。' : '填写服务地址，例如 http://127.0.0.1:4000 或以 /v1 结尾的地址。'}>
              <Input type="url" maxLength={2000} value={provider.base_url} onChange={event => change(provider.id, { base_url: event.target.value })} />
            </Field>
            <Field label="API 密钥" hint={provider.has_api_key ? '已配置。留空保留原密钥；更换地址或协议时请重新填写。' : '无需认证的网关可留空。密钥只保存在本机 Runtime，不会回传。'}>
              <Input type="password" autoComplete="new-password" maxLength={4096} disabled={provider.clear_key} value={provider.api_key ?? ''} onChange={event => change(provider.id, { api_key: event.target.value })} />
            </Field>
            {provider.has_api_key && <Checkbox label="清除已保存的密钥" checked={provider.clear_key} onCheckedChange={checked => change(provider.id, { clear_key: !!checked, api_key: '' })} />}
            <Field label="可用模型" hint="每行一个模型 ID，按网关实际提供的名称填写。可添加 Gemini、Claude、Qwen 等模型。">
              <Textarea rows={3} value={provider.models_text} onChange={event => change(provider.id, { models_text: event.target.value })} />
            </Field>
            <div><Button size="sm" disabled={providers.length === 1 || selected === provider.id} onClick={() => { setProviders(items => items.filter(item => item.id !== provider.id)); setDirty(true); }}>移除 Provider</Button></div>
        </FormSection>)}
        <div><Button disabled={providers.length >= 20} onClick={() => { setProviders(items => [...items, { id: `provider-${crypto.randomUUID()}`, name: '新 Provider', protocol: 'openai', base_url: '', models_text: '', api_key: '', has_api_key: false, clear_key: false }]); setDirty(true); }}>添加 Provider</Button></div>
      </FormSection>}
      <ActionBar className="llm-settings-actions">
        <Button disabled={!!busy} onClick={() => void load()}>重新读取</Button>
        {settings && <><Button disabled={!!busy || dirty} onClick={() => void test()}>测试已保存的默认模型</Button>
          <Button variant="primary" busy={busy === '保存'} disabled={!!busy || !dirty} onClick={() => void save()}>保存 LLM 配置</Button></>}
      </ActionBar>
      <p className="ds-hint">测试连接会发送一次简短模型请求，可能产生 API 用量。已有请求继续使用提交时的配置。</p>
    </Stack>
  </Section>;
}
