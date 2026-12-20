import type { FastifyInstance } from 'fastify';
import { PlatformError, ResolveMusicLyricsRequest, ResolveMusicLyricsResponse } from '@acp/contract';
import type { MusicLyricsResolutionService } from '../music-lyrics-resolution-service.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerMusicLyricsResolutionRoutes(app: FastifyInstance, service: MusicLyricsResolutionService): void {
  app.post('/music/evaluation/lyrics-resolve', async req => {
    const credential = req.headers.authorization;
    if (!credential?.startsWith('Bearer ') || !credential.slice(7).trim()) throw new PlatformError('VALIDATION_FAILED', '缺少可信人工鉴权', '使用目标Runtime的HumanIdentityProvider身份；source字符串不能代替鉴权。', 403);
    return responseContract(ResolveMusicLyricsResponse, await service.resolve(coerce(ResolveMusicLyricsRequest, parseBody(req.body)), credential.slice(7)));
  });
}
