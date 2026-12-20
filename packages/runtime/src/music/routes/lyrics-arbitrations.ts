import type { FastifyInstance } from 'fastify';
import { LyricsArbitrationReceipt,LyricsArbitrationReceipts } from '@acp/contract';
import type { LyricsArbitrationService } from '../lyrics-arbitration-service.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerLyricsArbitrationRoutes(app:FastifyInstance,service:LyricsArbitrationService){
 app.get<{Params:{song_id:string;version_id:string;arbitration_id:string}}>('/songs/:song_id/versions/:version_id/lyrics-arbitrations/:arbitration_id',async req=>responseContract(LyricsArbitrationReceipt,service.get(req.params.song_id,req.params.version_id,req.params.arbitration_id)));
 app.get<{Params:{song_id:string;version_id:string}}>('/songs/:song_id/versions/:version_id/lyrics-arbitrations',async req=>responseContract(LyricsArbitrationReceipts,{arbitrations:service.list(req.params.song_id,req.params.version_id)}));
}
