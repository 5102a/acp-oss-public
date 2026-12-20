import type { FastifyInstance } from 'fastify';
import { MusicListeningReviewRequest, MusicListeningReviewResult, MusicLyricsAlignmentRequest, MusicLyricsAlignmentResponse, MusicCreativeOmpRequest, MusicCreativeOmpResponse } from '@acp/contract';
import type { MusicModelBoundaryService } from '../music-model-boundary.ts';
import type { MusicLyricsAlignmentService } from '../lyrics-alignment-boundary.ts';
import type { MusicCreativeOmpService } from '../creative-omp-boundary.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerMusicModelBoundaryRoutes(app: FastifyInstance, service: MusicModelBoundaryService): void {
  app.post('/music/evaluation/listen', async req => responseContract(MusicListeningReviewResult,
    await service.listen(coerce(MusicListeningReviewRequest, parseBody(req.body)))));
}
export function registerMusicLyricsAlignmentRoutes(app: FastifyInstance, service: MusicLyricsAlignmentService): void {
  app.post('/music/evaluation/lyrics-align', async req => responseContract(MusicLyricsAlignmentResponse,
    await service.align(coerce(MusicLyricsAlignmentRequest, parseBody(req.body)))));
}
export function registerMusicCreativeOmpRoutes(app: FastifyInstance, service: MusicCreativeOmpService): void {
  app.post('/music/creative/omp', async req => responseContract(MusicCreativeOmpResponse,
    await service.run(coerce(MusicCreativeOmpRequest, parseBody(req.body)))));
}
