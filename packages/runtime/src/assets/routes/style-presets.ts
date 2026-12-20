import type { FastifyInstance } from 'fastify';
import { SaveStyleStackInput, StyleDraftInput, StyleDraftResult, StylePresetCopyInput, StylePresetCreateInput, StylePresetHistory, StylePresetListResponse, StylePresetSummary, StylePresetUpdateInput, StylePresetView, StylePresetWriteResult,
  StyleResolution, StyleResolveInput, StyleStackDeleteResponse, StyleStackListResponse, StyleStackView, StylePresetExample, StylePresetExampleList, SetStylePresetExampleInput, PlatformError } from '@acp/contract';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
import type { StylePresetService } from '../style-presets/service.ts';
import type { StylePresetExampleService } from '../style-presets/examples.ts';

/**
 * 风格预设库 routes. Reading and checking (phase 1) are not human-only and cost nothing: choosing presets is not a decision only the user can make, and the one paid
 * step (a batch with presets) stays `POST /asset-generations/:id/candidate-generations` behind the paid gate. `resolve` answers 200 with `ok:false` and a structured
 * conflict list when a selection cannot stack, so an agent reads what to remove without a failing exit code.
 *
 * Phase 2 adds the writes of custom presets, the on/off and archive switches, the version history, the AI draft (an external-model call that saves nothing) and the
 * 常用组合. None of them is human-only either: a preset is a recipe, not a decision; the batch that uses it is still paid through the gate.
 */
export function registerStylePresetRoutes(app: FastifyInstance, service: StylePresetService, examples?: StylePresetExampleService): void {
  // 风格示例图: reading is free; setting one copies the pictures into durable materials (a plain write, no model call, no cost).
  // Without a RuntimeService (no material store) the routes still exist and answer 503, so the declared boundary is the same on every host.
  const exampleService = () => { if (!examples) throw new PlatformError('ADAPTER_UNAVAILABLE', '风格示例图需要素材存储', '在完整的 Runtime 上读取或设置示例图。', 503); return examples; };
  app.get('/style-presets/examples', async req => responseContract(StylePresetExampleList, exampleService().list(req.query)));
  app.put<{ Params: { id: string } }>('/style-presets/:id/example', async req => responseContract(StylePresetExample, exampleService().set(req.params.id, coerce(SetStylePresetExampleInput, parseBody(req.body)))));
  app.get('/style-presets', async req => responseContract(StylePresetListResponse, service.list(req.query)));
  app.post('/style-presets/resolve', async req => responseContract(StyleResolution, service.resolve(coerce(StyleResolveInput, parseBody(req.body)))));
  app.post('/style-presets/draft', async req => responseContract(StyleDraftResult, await service.draft(coerce(StyleDraftInput, parseBody(req.body)))));
  app.post('/style-presets', async (req, reply) => {
    const result = service.create(coerce(StylePresetCreateInput, parseBody(req.body)));
    reply.code(result.saved ? 201 : 200);
    return responseContract(StylePresetWriteResult, result);
  });
  app.get<{ Params: { id: string } }>('/style-presets/:id', async req => responseContract(StylePresetView, service.get(req.params.id, req.query)));
  app.get<{ Params: { id: string } }>('/style-presets/:id/history', async req => responseContract(StylePresetHistory, service.history(req.params.id)));
  app.put<{ Params: { id: string } }>('/style-presets/:id', async req => responseContract(StylePresetWriteResult, service.update(req.params.id, coerce(StylePresetUpdateInput, parseBody(req.body)))));
  app.post<{ Params: { id: string } }>('/style-presets/:id/copy', async (req, reply) => {
    const result = service.copy(req.params.id, coerce(StylePresetCopyInput, parseBody(req.body ?? {})));
    reply.code(result.saved ? 201 : 200);
    return responseContract(StylePresetWriteResult, result);
  });
  app.post<{ Params: { id: string } }>('/style-presets/:id/disable', async req => responseContract(StylePresetSummary, service.setDisabled(req.params.id, true)));
  app.post<{ Params: { id: string } }>('/style-presets/:id/enable', async req => responseContract(StylePresetSummary, service.setDisabled(req.params.id, false)));
  app.post<{ Params: { id: string } }>('/style-presets/:id/archive', async req => responseContract(StylePresetSummary, service.setArchived(req.params.id, true)));
  app.post<{ Params: { id: string } }>('/style-presets/:id/restore', async req => responseContract(StylePresetSummary, service.setArchived(req.params.id, false)));

  app.get('/style-stacks', async req => responseContract(StyleStackListResponse, service.listStacks(req.query)));
  app.post('/style-stacks', async req => responseContract(StyleStackView, service.saveStack(coerce(SaveStyleStackInput, parseBody(req.body)))));
  app.delete<{ Params: { id: string } }>('/style-stacks/:id', async req => responseContract(StyleStackDeleteResponse, service.deleteStack(req.params.id)));
}
