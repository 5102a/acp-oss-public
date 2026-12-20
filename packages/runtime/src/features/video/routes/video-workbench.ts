import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AdoptedVideoFinal, ApproveVideoSampleInput, CreateVideoWorkspaceInput, PlatformError, PrepareVideoCandidateInput, PreparedVideoCandidate, PrepareVideoFinalInput, PrepareVideoRetryInput, PrepareVideoMotionInput, SelectVideoCandidateInput, VideoBindingCatalog, VideoMotionWorkspace, VideoSampleApproval, VideoWorkspaceAttempts, VideoWorkspaceList, VideoWorkspaceView } from '@acp/contract';
import { HUMAN_TOKEN_HEADER, sameHumanToken } from '../../../api/human-only.ts';
import type { VideoWorkspaceService } from '../workbench/video-workspace-service.ts';
import { responseContract } from '../../../api/response-validation.ts';
import { coerce, parseBody } from '../../../api/validation.ts';
import { DepthMotionBindings, DepthMotionWorkspace, PrepareDepthMotionInput, PreparedDepthMotion } from '@acp/contract';

/**
 * `webHumanToken` is the web credential of this server (null = none configured). The sample approval is the user's decision on the video page: a request without the
 * credential is refused with 403 HUMAN_ONLY, exactly like the other human-only routes (this route guards itself because the shared route list belongs to another module).
 */
export function registerVideoWorkbenchRoutes(app: FastifyInstance, service: VideoWorkspaceService, webHumanToken: string | null = null): void {
  const id = (req: { params: unknown }) => (req.params as { id: string }).id;
  const modes = (req: FastifyRequest) => req.headers['x-acp-video-modes'] === 'v1';
  const humanOnly = (req: FastifyRequest) => {
    if (webHumanToken !== null && sameHumanToken(req.headers[HUMAN_TOKEN_HEADER], webHumanToken)) return;
    throw new PlatformError('HUMAN_ONLY', '只有用户能在页面上认可视频样片', webHumanToken === null ? '请用户在视频页面点按钮；Agent 不能代点。（此 Runtime 没有配置网页专用凭证，所有这类决定都被拒绝。）' : '请用户在视频页面点按钮；Agent 不能代点。', 403);
  };
  const vary = (reply: FastifyReply) => reply.header('vary', [reply.getHeader('vary'), 'x-acp-video-modes'].filter(Boolean).join(', '));
  const legacyView = (view: VideoWorkspaceView) => {
    if (view.candidates.some(c => c.source === null || c.input_mode === 'reference_video') || view.prepared.some(p => p.input_mode === 'text' || p.input_mode === 'reference_video'))
      throw new PlatformError('GRAPH_CONFLICT', '该作品包含纯文本或多参考动作视频，需要支持输入方式的客户端', '升级SDK/Web，读取时发送 x-acp-video-modes: v1；原作品与任务不变。', 409);
    return { ...view, candidates: view.candidates.map(({ input_mode: _, ...value }) => value), prepared: view.prepared.map(({ input_mode: _, ...value }) => value) };
  };
  const viewReply = (req: FastifyRequest, reply: FastifyReply, value: VideoWorkspaceView) => {
    vary(reply); const view = responseContract(VideoWorkspaceView, value); return modes(req) ? view : legacyView(view);
  };
  app.get('/workbench/videos/bindings', async (req, reply) => {
    vary(reply); const catalog = responseContract(VideoBindingCatalog, await service.catalog());
    return modes(req) ? catalog : { bindings: catalog.bindings.filter(b => b.input_mode === 'first_frame')
      .map(({ input_mode: _, fixed_sample: __, ...binding }) => binding) };
  });
  app.get('/workbench/videos', async () => responseContract(VideoWorkspaceList, service.list()));
  app.post('/workbench/videos', async (req, reply) => viewReply(req, reply, service.create(coerce(CreateVideoWorkspaceInput, parseBody(req.body)))));
  app.get('/workbench/videos/:id', async (req, reply) => viewReply(req, reply, service.get(id(req))));
  app.get('/workbench/videos/:id/attempts', async req => responseContract(VideoWorkspaceAttempts, await service.attempts(id(req))));
  app.post('/workbench/videos/:id/retry', async req => responseContract(PreparedVideoCandidate, await service.retry(id(req), coerce(PrepareVideoRetryInput, parseBody(req.body)))));
  app.get('/workbench/videos/:id/motion', async req => responseContract(VideoMotionWorkspace, service.motion(id(req))));
  app.post('/workbench/videos/:id/motion', async req => responseContract(VideoMotionWorkspace, service.prepareMotion(id(req), coerce(PrepareVideoMotionInput, parseBody(req.body)))));
  app.get('/workbench/videos/motion/cloud-bindings', async () => responseContract(DepthMotionBindings, await service.depthBindings()));
  app.get('/workbench/videos/:id/motion/cloud', async req => responseContract(DepthMotionWorkspace, service.depthMotion(id(req))));
  app.post('/workbench/videos/:id/motion/cloud', async req => responseContract(PreparedDepthMotion, await service.prepareDepthMotion(id(req), coerce(PrepareDepthMotionInput, parseBody(req.body)))));
  // The user's approval of one sample (web credential only), then the final: the approved sample (~1MP already) is adopted as the final, nothing is generated or paid.
  app.post('/workbench/videos/:id/samples/:attempt/approve', async req => {
    humanOnly(req);
    return responseContract(VideoSampleApproval, await service.approveSample(id(req), (req.params as { attempt: string }).attempt, coerce(ApproveVideoSampleInput, parseBody(req.body ?? {}))));
  });
  app.post('/workbench/videos/:id/finals', async req => responseContract(AdoptedVideoFinal, service.adoptFinal(id(req), coerce(PrepareVideoFinalInput, parseBody(req.body)))));
  app.post('/workbench/videos/:id/candidates', async req => responseContract(PreparedVideoCandidate, await service.prepare(id(req), coerce(PrepareVideoCandidateInput, parseBody(req.body)))));
  app.post('/workbench/videos/:id/selection', async (req, reply) => {
    if (!modes(req)) legacyView(service.get(id(req)));
    return viewReply(req, reply, service.select(id(req), coerce(SelectVideoCandidateInput, parseBody(req.body))));
  });
}
