import type { FastifyInstance } from 'fastify';
import { DramaSopStage, SopQualityReport, PlatformError } from '@acp/contract';
import type { DramaSopService } from '../../sop/service.ts';
import { responseContract } from '../../api/response-validation.ts';

export function registerSopQualityReportRoutes(app: FastifyInstance, sop?: DramaSopService) {
  app.get('/projects/:projectId/sop-runs/:runId/quality-report', async req => {
    if (!sop) throw new PlatformError('ADAPTER_UNAVAILABLE', 'SOP评分来源服务未配置', '部署正式SOP服务后查询。', 503);
    const { projectId, runId } = req.params as { projectId: string; runId: string };
    const query = req.query as { stage?: string };
    const stage = DramaSopStage.safeParse(query.stage ?? sop.get(projectId, runId).current_stage);
    if (!stage.success) throw new PlatformError('VALIDATION_FAILED', '评分阶段无效', '使用B0到D1的正式阶段ID。', 400);
    return responseContract(SopQualityReport, await sop.qualityReport(projectId, runId, stage.data));
  });
}
