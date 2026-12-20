import type { FastifyInstance } from 'fastify';
import { SongMVAttachmentInput, SongMVAttachmentResponse } from '@acp/contract';
import type { SongMVAttachmentService } from '../services/mv-attachment-service.ts';
import { coerce, parseBody } from '../../../api/validation.ts';
import { responseContract } from '../../../api/response-validation.ts';

export function registerSongMVAttachmentRoutes(app: FastifyInstance, service: SongMVAttachmentService): void {
  app.post<{ Params: { song_id: string } }>('/songs/:song_id/mv-attachments', req => responseContract(SongMVAttachmentResponse,
    service.attach(req.params.song_id, coerce(SongMVAttachmentInput, parseBody(req.body)))));
}
