import type { FastifyInstance } from 'fastify';
import { PlatformError } from '@acp/contract';
import type { ImageWorkspaceService } from './workspace-service.ts';
import type { RegionEditInline } from './region-edit-inline.ts';
import type { ImagePromptEnhancer } from './prompt-enhance.ts';
import { ImageRegionEditBindingCatalog, PrepareImageRegionEditInput, PreparedImageCandidate } from '@acp/contract/image';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
/** `regionEdits` (optional) adds the inline route to the region edit: the workspace alone prepares the saved-workflow route only. */
export function registerImageWorkbenchRoutes(app: FastifyInstance, service: ImageWorkspaceService, regionEdits?: RegionEditInline, enhancer?: ImagePromptEnhancer): void {
  app.get('/workbench/images/bindings', async () => service.catalog());
  app.get('/workbench/images/region-edit-bindings', async () => responseContract(ImageRegionEditBindingCatalog, await (regionEdits ? regionEdits.bindings() : service.regionEditBindings())));
  app.get('/workbench/images', async () => service.list());
  app.post('/workbench/images', async req => service.create(req.body));
  app.get('/workbench/images/:id', async req => service.get((req.params as { id: string }).id));
  app.post('/workbench/images/:id/candidates', async req => service.prepare((req.params as { id: string }).id, req.body));
  app.post('/workbench/images/:id/enhance-prompt', async req => {
    if (!enhancer) throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 润色暂不可用', '检查文本模型配置；原提示词保留。', 503);
    return enhancer.enhance((req.params as { id: string }).id, req.body);
  });
  app.post('/workbench/images/:id/region-edits', async req => {
    const id = (req.params as { id: string }).id, body = coerce(PrepareImageRegionEditInput, parseBody(req.body));
    if (regionEdits) return responseContract(PreparedImageCandidate, await regionEdits.prepare(id, body));
    // Without the inline route wired in, only the saved-workflow route exists.
    const { submit_mode: mode, ...saved } = body;
    if (mode === 'inline' || mode === 'inline_probe') throw new PlatformError('ADAPTER_UNAVAILABLE', '这个 Runtime 没有接入区域编辑的内联路线', '去掉 submit_mode 或设为 saved_id。', 503);
    return responseContract(PreparedImageCandidate, await service.prepareRegionEdit(id, saved));
  });
  app.post('/workbench/images/:id/selection', async req => service.select((req.params as { id: string }).id, req.body));
}
