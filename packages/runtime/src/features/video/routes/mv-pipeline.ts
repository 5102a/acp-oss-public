import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  MvAspectView, MvClipSelection, MvClipSetView, MvDraft, MvDraftListResponse, MvPipelineView, MvSampleConfirmation, MvSampleView, MvStoryboardConfirmation, MvStoryboardEdits, MvStoryboardView, PlatformError,
} from "@acp/contract";
import type { MvPipelineService } from "../services/mv-pipeline-service.ts";
import { parseBody } from "../../../api/validation.ts";
import { responseContract } from "../../../api/response-validation.ts";
import { availableSubtitleFonts, subtitleStylePreview } from '../media/subtitle-style-preview.ts';
import { SubtitlePositionPreviewQuery } from '@acp/contract/video';
import { MvCastConfirmation } from '@acp/contract/video';

type Params = { song_id: string; aspect: string };
const missing = (what: string): never => { throw new PlatformError("TASK_NOT_FOUND", `这个画幅还没有${what}`, "由 Agent 先完成上一步（acp mv status 看进度）。", 404); };

/**
 * The full-MV pipeline (docs/product-spec.md section 3, 2.6, 7.2). `:aspect` is `9x16` (Douyin) or `16x9` (Bilibili); each aspect is its own MV.
 *   Agent writes: PUT progress, PUT storyboard, PUT sample, PUT clips, POST drafts, POST closures (ends a run on the user's instruction).
 *   The user's decisions (human-only, api/human-only.ts): POST storyboard-confirmations (确认分镜), PUT storyboard-edits (the page's per-shot lip-sync switches and notes; the Agent
 *   replans and the next PUT storyboard turns them `applied`; confirmation is refused 409 while they are pending), sample-confirmations (确认样片 / 不认可样片),
 *   clip-selections (勾选短视频). The MV itself is confirmed through POST /songs/:song_id/versions/:version_id/mv-confirmations.
 *   Reads: GET /songs/:song_id/mv (both aspects with their seven stages), and each record by aspect (GET storyboard-edits is the Agent's read of the user's edits).
 */
export function registerMvPipelineRoutes(app: FastifyInstance, service: MvPipelineService, automatic?: { schedule(songId: string, tag: string, retry?: boolean): void; scheduleSubtitleStyle?(songId: string, tag: string, input: unknown): void }): void {
  app.get('/subtitle-styles/fonts', async () => ({ fonts: availableSubtitleFonts() }));
  app.get('/subtitle-styles/preview', async (req, reply) => {
    const png = await subtitleStylePreview(req.query);
    return reply.header('Cache-Control', 'private, max-age=60').type('image/png').send(png);
  });
  app.get('/subtitle-styles/position-preview', async (req, reply) => {
    const { aspect, text, format, ...appearance } = SubtitlePositionPreviewQuery.parse(req.query);
    const preview = await subtitleStylePreview(appearance, { aspect: aspect === '9x16' ? '9:16' : '16:9', text, format });
    return reply.header('Cache-Control', 'private, max-age=60').type(format === 'mp4' ? 'video/mp4' : 'image/png').send(preview);
  });
  const body = (req: FastifyRequest) => parseBody(req.body);
  const at = (req: FastifyRequest) => { const params = req.params as Params; return [params.song_id, params.aspect] as const; };
  app.get<{ Params: { song_id: string } }>("/songs/:song_id/mv", async req => responseContract(MvPipelineView, service.pipeline(req.params.song_id)));
  app.put<{ Params: Params }>("/songs/:song_id/mv/:aspect/progress", async req => responseContract(MvAspectView, service.putProgress(...at(req), body(req))));

  app.get<{ Params: Params }>("/songs/:song_id/mv/:aspect/storyboard", async req => responseContract(MvStoryboardView, service.storyboard(...at(req)) ?? missing("分镜")));
  app.put<{ Params: Params }>("/songs/:song_id/mv/:aspect/storyboard", async req => responseContract(MvStoryboardView, service.putStoryboard(...at(req), body(req))));
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/storyboard-confirmations", async req => {
    const record = service.confirmStoryboard(...at(req), body(req));
    automatic?.schedule(...at(req));
    return responseContract(MvStoryboardConfirmation, record);
  });
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/cast-confirmations", async req => responseContract(MvCastConfirmation, service.confirmCast(...at(req), body(req))));
  // The user's per-shot changes of the pushed storyboard (lip-sync toggle, notes): the PUT is a page button (human-only); the agent reads them and replans (acp mv storyboard-edits).
  app.get<{ Params: Params }>("/songs/:song_id/mv/:aspect/storyboard-edits", async req => responseContract(MvStoryboardEdits, service.storyboardEdits(...at(req)) ?? missing("分镜修改")));
  app.put<{ Params: Params }>("/songs/:song_id/mv/:aspect/storyboard-edits", async req => responseContract(MvStoryboardEdits, service.putStoryboardEdits(...at(req), body(req))));

  app.get<{ Params: Params }>("/songs/:song_id/mv/:aspect/sample", async req => responseContract(MvSampleView, service.sample(...at(req)) ?? missing("样片")));
  app.put<{ Params: Params }>("/songs/:song_id/mv/:aspect/sample", async req => responseContract(MvSampleView, service.registerSample(...at(req), body(req))));
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/sample-confirmations", async req => {
    const record = service.confirmSample(...at(req), body(req));
    automatic?.schedule(...at(req));
    return responseContract(MvSampleConfirmation, record);
  });

  app.get<{ Params: Params }>("/songs/:song_id/mv/:aspect/clips", async req => responseContract(MvClipSetView, service.clipSet(...at(req)) ?? missing("短视频")));
  app.put<{ Params: Params }>("/songs/:song_id/mv/:aspect/clips", async req => responseContract(MvClipSetView, service.registerClips(...at(req), body(req))));
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/clip-selections", async req => {
    const record = service.confirmClipSelection(...at(req), body(req));
    automatic?.schedule(...at(req));
    return responseContract(MvClipSelection, record);
  });

  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/continue", async req => {
    if (Object.keys(body(req)).length) throw new PlatformError('VALIDATION_FAILED', '继续原运行不接受参数', '刷新页面后重试。', 422);
    if (!automatic) throw new PlatformError('ADAPTER_UNAVAILABLE', '当前服务未启用 MV 自动执行', '由原执行器按已有确认继续。', 503);
    if (!service.storyboard(...at(req))?.confirmation) throw new PlatformError('TASK_NOT_RUNNABLE', '请先在页面确认当前分镜和费用估算', '核对分镜后再继续。', 409);
    automatic.schedule(...at(req), true);
    return responseContract(MvPipelineView, service.pipeline(req.params.song_id));
  });
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/subtitle-style", async req => {
    if (!automatic?.scheduleSubtitleStyle) throw new PlatformError('ADAPTER_UNAVAILABLE', '当前服务未启用字幕合成', '使用已启用自动执行的 Runtime。', 503);
    automatic.scheduleSubtitleStyle(...at(req), body(req));
    return responseContract(MvPipelineView, service.pipeline(req.params.song_id));
  });

  app.get<{ Params: Params }>("/songs/:song_id/mv/:aspect/drafts", async req => responseContract(MvDraftListResponse, service.listDrafts(...at(req))));
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/drafts", async req => responseContract(MvDraft, service.recordDraft(...at(req), body(req))));
  // The agent ends a run that will not be finished, on the user's instruction (docs/product-spec.md 3.11): one append-only record; later work on the aspect reopens it.
  app.post<{ Params: Params }>("/songs/:song_id/mv/:aspect/closures", async req => responseContract(MvAspectView, service.closeRun(...at(req), body(req))));
}
