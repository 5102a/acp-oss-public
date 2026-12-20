import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
export const LlmProvider = z.object({
  id: text(80).regex(/^[a-zA-Z0-9_-]+$/), name: text(100),
  protocol: z.enum(['openai', 'anthropic']),
  base_url: text(2000).url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, 'API 地址只能使用 HTTP(S)，不能包含凭据、查询参数或片段'),
  models: z.array(text(160)).min(1).max(100).refine(items => new Set(items).size === items.length, '模型不可重复'),
}).strict();
const selection = { default_provider: text(80), default_model: text(160) };
function validSelection(value: { providers: z.infer<typeof LlmProvider>[]; default_provider: string; default_model: string }) {
  return new Set(value.providers.map(p => p.id)).size === value.providers.length
    && !!value.providers.find(p => p.id === value.default_provider)?.models.includes(value.default_model);
}
export const LlmSettings = z.object({
  revision: z.number().int().nonnegative(), ...selection,
  providers: z.array(LlmProvider.extend({ has_api_key: z.boolean() })).min(1).max(20),
}).strict().refine(validSelection, '默认模型必须属于唯一的 Provider');
export const SaveLlmSettings = z.object({
  revision: z.number().int().nonnegative(), ...selection,
  providers: z.array(LlmProvider.extend({ api_key: z.string().max(4096).refine(value => !/[\r\n]/.test(value)).nullable().optional() })).min(1).max(20),
}).strict().refine(validSelection, '默认模型必须属于唯一的 Provider');
export const LlmTestResult = z.object({ provider: text(80), requested_model: text(160), reported_model: text(160).nullable() }).strict();
export type LlmSettings = z.infer<typeof LlmSettings>;
export type SaveLlmSettings = z.infer<typeof SaveLlmSettings>;
export type LlmTestResult = z.infer<typeof LlmTestResult>;
