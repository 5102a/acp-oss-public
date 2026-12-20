import type { FastifyInstance, FastifyRequest } from "fastify";
import { CreateSingerInput, RegisterSingerCandidatesInput, SingerCandidateSet, SingerCard, SingerCardInput, SingerImageConfirmation, SingerListResponse, SingerView, SubjectDeleteResponse } from "@acp/contract";
import type { SingerService } from "../singer-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import { GenerateSingerCandidatesInput, SingerCandidateGeneration, PlatformError } from '@acp/contract';
import type { SingerCandidateGenerationService } from '../singer-candidate-generation.ts';
import { SingerAppearanceGuide, SingerAppearanceGuideInput } from '@acp/contract';
import type { SingerAppearanceGuideService } from '../singer-appearance-guide.ts';
import type { AssetGenerationService } from '../asset-generation-service.ts';
import { CandidatePreferenceInput, CandidatePreferenceResult } from '@acp/contract';

type IdParams = { id: string };

/**
 * The singer library (docs/product-spec.md 3.2). POST /singers/:id/image-confirmations is the user's 「确认歌手形象」: it is on the human-only list (api/human-only.ts),
 * so it needs the web credential, and the Runtime writes the fixed page identity (the body carries only the set and the picked candidate the user saw).
 */
export function registerSingerRoutes(app: FastifyInstance, service: SingerService, generation?: SingerCandidateGenerationService, guide?: SingerAppearanceGuideService, shared?: { assets: AssetGenerationService; generation?: SingerCandidateGenerationService }): void {
  const id = (req: FastifyRequest) => (req.params as IdParams).id;
  app.get("/singers", async () => responseContract(SingerListResponse, { singers: service.list() }));
  app.get("/singers/deleted", async () => responseContract(SingerListResponse, { singers: service.listDeleted() }));
  app.get("/singers/:id", async req => responseContract(SingerView, service.get(id(req))));
  app.post('/singers/:id/preference-guide', async req => {
    const singer = service.get(id(req));
    if (!guide) throw new PlatformError('ADAPTER_UNAVAILABLE', '图片偏好分析暂不可用', '检查已配置模型的看图能力。', 503);
    return responseContract(CandidatePreferenceResult, await guide.preferences(singer.subject_id, () => service.get(singer.subject_id).candidate_set,
      coerce(CandidatePreferenceInput, parseBody(req.body))));
  });
  app.post('/singers/:id/appearance-guide', async req => {
    const singer = service.get(id(req)), input = coerce(SingerAppearanceGuideInput, parseBody(req.body));
    if (!guide) throw new PlatformError('ADAPTER_UNAVAILABLE', 'AI 润色暂不可用', '请检查文本模型连接。', 503);
    return responseContract(SingerAppearanceGuide, await guide.guide(singer.subject_id, singer.voice, input));
  });
  app.post('/singers/:id/candidate-generations', async req => {
    service.get(id(req));
    const engine = shared && !shared.assets.usesLegacyCandidates(id(req)) ? shared.generation : generation;
    if (!engine) throw new PlatformError('ADAPTER_UNAVAILABLE', '候选生成服务不可用', '启用图片工作区与图任务服务。', 503);
    shared?.assets.ensure(id(req));
    return responseContract(SingerCandidateGeneration, engine.start(id(req), coerce(GenerateSingerCandidatesInput, parseBody(req.body))));
  });
  app.post("/singers", async req => responseContract(SingerView, service.create(coerce(CreateSingerInput, parseBody(req.body)))));
  app.post("/singers/:id/candidates", async req => {
    service.get(id(req));
    const input = coerce(RegisterSingerCandidatesInput, parseBody(req.body));
    if (shared && !shared.assets.usesLegacyCandidates(id(req))) { shared.assets.ensure(id(req)); return responseContract(SingerCandidateSet,shared.assets.registerCandidates(id(req),input)); }
    return responseContract(SingerCandidateSet,service.registerCandidates(id(req),input));
  });
  app.post("/singers/:id/image-confirmations", async req => responseContract(SingerImageConfirmation, service.confirmImage(id(req), parseBody(req.body))));
  app.put("/singers/:id/card", async req => responseContract(SingerCard, service.putCard(id(req), coerce(SingerCardInput, parseBody(req.body)))));
  app.delete("/singers/:id", async req => { service.deleteSinger(id(req)); return responseContract(SubjectDeleteResponse, { ok: true, deleted: id(req) }); });
  app.post("/singers/:id/restore", async req => responseContract(SingerView, service.restoreSinger(id(req))));
}
