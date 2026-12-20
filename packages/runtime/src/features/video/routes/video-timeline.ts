import type { FastifyInstance } from 'fastify';
import { ExportVideoTimelineInput, PrepareVideoTimelineInput, VideoTimelineList, VideoTimelineView } from '@acp/contract';
import type { VideoTimelineService } from '../workbench/video-timeline-service.ts';
import { responseContract } from '../../../api/response-validation.ts';
import { coerce, parseBody } from '../../../api/validation.ts';

/** Timelines of a video work: prepare (never renders), list, reopen, and export through the existing GraphJob path. */
export function registerVideoTimelineRoutes(app: FastifyInstance, service: VideoTimelineService): void {
  const params = (req: { params: unknown }) => req.params as { id: string; timelineId: string };
  app.get('/workbench/videos/:id/timelines', async req => responseContract(VideoTimelineList, service.list(params(req).id)));
  app.post('/workbench/videos/:id/timelines', async req => responseContract(VideoTimelineView, await service.prepare(params(req).id, coerce(PrepareVideoTimelineInput, parseBody(req.body)))));
  app.get('/workbench/videos/:id/timelines/:timelineId', async req => responseContract(VideoTimelineView, await service.get(params(req).id, params(req).timelineId)));
  app.post('/workbench/videos/:id/timelines/:timelineId/exports', async req =>
    responseContract(VideoTimelineView, await service.export(params(req).id, params(req).timelineId, coerce(ExportVideoTimelineInput, parseBody(req.body)))));
}
