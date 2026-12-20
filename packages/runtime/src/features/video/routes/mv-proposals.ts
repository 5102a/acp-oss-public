import type { FastifyInstance } from 'fastify';
import { SongMVProposalInput, SongMVProposalResponse } from '@acp/contract';
import type { SongMVProposalService } from '../services/mv-proposal-service.ts';
import { coerce, parseBody } from '../../../api/validation.ts';
import { responseContract } from '../../../api/response-validation.ts';

export function registerSongMVProposalRoutes(app:FastifyInstance,service:SongMVProposalService):void {
  app.post<{Params:{song_id:string}}>('/songs/:song_id/mv-proposals',async req=>responseContract(SongMVProposalResponse,await service.propose(req.params.song_id,coerce(SongMVProposalInput,parseBody(req.body)))));
}
