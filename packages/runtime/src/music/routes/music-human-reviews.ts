import type { FastifyInstance } from 'fastify';
import { MusicHumanReviewResult, PlatformError, RecordMusicHumanReviewInput } from '@acp/contract';
import type { MusicHumanReviewService } from '../music-human-review-service.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerMusicHumanReviewRoutes(app: FastifyInstance, service: MusicHumanReviewService): void {
  app.post('/music/evaluation/human-record', async req => {
    const credential = req.headers.authorization;
    if (!credential?.startsWith('Bearer ') || !credential.slice(7).trim()) throw new PlatformError('VALIDATION_FAILED', '缺少可信人工鉴权', '使用目标Runtime既有HumanIdentityProvider身份；请求体不能自报身份。', 403);
    return responseContract(MusicHumanReviewResult, await service.record(coerce(RecordMusicHumanReviewInput, parseBody(req.body)), credential.slice(7)));
  });
}
