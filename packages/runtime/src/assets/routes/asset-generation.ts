import type { FastifyInstance } from 'fastify';
import { AssetImageVersions, AssetAppearanceGuide, AssetAppearanceGuideInput, AssetCandidateGeneration, AssetGenerationView, CreateAssetGenerationInput, GenerateAssetCandidatesInput, PlatformError, SubjectDeleteResponse } from '@acp/contract';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
import { AssetGenerationService } from '../asset-generation-service.ts';
import type { SingerCandidateGenerationService } from '../singer-candidate-generation.ts';
import type { SingerAppearanceGuideService } from '../singer-appearance-guide.ts';
import { CandidatePreferenceInput, CandidatePreferenceResult, VoiceAudition, VoiceAuditionView } from '@acp/contract';
import type { VoiceAuditionService } from '../voice-audition-service.ts';

export function registerAssetGenerationRoutes(app: FastifyInstance, assets: AssetGenerationService, guide: SingerAppearanceGuideService, generation?: SingerCandidateGenerationService, singers?: SingerCandidateGenerationService, auditions?: VoiceAuditionService) {
  app.post('/asset-generations', async req => {
    const input = coerce(CreateAssetGenerationInput, parseBody(req.body));
    // 生成音色: checked first, then designed once (a replay of the same key returns the profile it made, without designing again).
    AssetGenerationService.checkVoiceRequest(input);
    const designed = input.generate_voice && !assets.hasRequestKey(input.idempotency_key) ? await guide.designVoice(input, input.generate_voice) : undefined;
    return responseContract(AssetGenerationView, assets.create(input, designed));
  });
  app.get<{ Params: { id: string } }>('/asset-generations/:id', async req => responseContract(AssetGenerationView, assets.get(req.params.id)));
  app.get<{ Params: { id: string } }>('/asset-generations/:id/image-versions',async req=>responseContract(AssetImageVersions,assets.imageVersions(req.params.id)));
  app.post<{ Params: { id: string } }>('/asset-generations/:id/image-versions/select',async req=>responseContract(AssetImageVersions,assets.selectImageVersion(req.params.id,parseBody(req.body))));
  app.post<{ Params: { id: string } }>('/asset-generations/:id/preference-guide', async req => {
    const view = assets.get(req.params.id);
    return responseContract(CandidatePreferenceResult, await guide.preferences(view.asset_id, () => assets.get(view.asset_id).candidate_set,
      coerce(CandidatePreferenceInput, parseBody(req.body)), view.category));
  });
  app.post<{ Params: { id: string } }>('/asset-generations/:id/appearance-guide', async req => {
    const view = assets.get(req.params.id);
    return responseContract(AssetAppearanceGuide, await guide.guide(view.asset_id, view.voice, coerce(AssetAppearanceGuideInput, parseBody(req.body)), view.category));
  });
  app.post<{ Params: { id: string } }>('/asset-generations/:id/candidate-generations', async req => {
    const input = coerce(GenerateAssetCandidatesInput, parseBody(req.body)), view = assets.get(req.params.id), engine = assets.usesLegacyCandidates(view.asset_id) ? singers : generation;
    if (!engine) throw new PlatformError('ADAPTER_UNAVAILABLE', '候选生成服务不可用', '启用图片工作区与图任务服务。', 503);
    assets.ensure(view.asset_id);
    // Every batch on a debug profile is debug: its images stay 7 days and are never registered as candidates.
    return responseContract(AssetCandidateGeneration, engine.start(view.asset_id, view.output_purpose === 'debug' ? { ...input, output_purpose: 'debug' } : input));
  });
  // 音色试听: the clips of a person's designed voice, and one more (paid, one cloud task).
  const voiceAuditions = (): VoiceAuditionService => {
    if (!auditions) throw new PlatformError('ADAPTER_UNAVAILABLE', '声音试听服务不可用', '启用图任务服务后重试；没有提交任何任务。', 503);
    return auditions;
  };
  app.get<{ Params: { id: string } }>('/asset-generations/:id/voice-auditions', async req => responseContract(VoiceAuditionView, voiceAuditions().view(assets.get(req.params.id).asset_id)));
  app.post<{ Params: { id: string } }>('/asset-generations/:id/voice-auditions', async req => {
    const view = assets.get(req.params.id);
    return responseContract(VoiceAudition, await voiceAuditions().start(view.asset_id, parseBody(req.body)));
  });
  app.post<{ Params: { id: string } }>('/asset-generations/:id/image-confirmations', async req => responseContract(AssetGenerationView, assets.confirm(req.params.id, parseBody(req.body))));
  app.delete<{ Params: { id: string } }>('/asset-generations/:id', async req => { assets.remove(req.params.id); return responseContract(SubjectDeleteResponse, { ok: true, deleted: req.params.id }); });
  app.post<{ Params: { id: string } }>('/asset-generations/:id/restore', async req => { assets.restore(req.params.id); return responseContract(AssetGenerationView, assets.get(req.params.id)); });
}
