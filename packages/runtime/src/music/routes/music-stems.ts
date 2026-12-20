import type { FastifyInstance } from 'fastify';
import { PrepareMusicStemsInput, PreparedMusicStems } from '@acp/contract/music';
import type { MusicStemsService } from '../music-stems-service.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerMusicStemsRoutes(app: FastifyInstance, service: MusicStemsService): void {
  app.post('/audio/stems/prepare', async req => responseContract(PreparedMusicStems, await service.prepare(coerce(PrepareMusicStemsInput, parseBody(req.body)))));
}
