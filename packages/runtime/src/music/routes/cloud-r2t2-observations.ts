import type { FastifyInstance } from 'fastify';
import { CloudR2T2Observations } from '@acp/contract';
import type { CloudR2T2ObservationService } from '../cloud-r2t2-observation-service.ts';
import { responseContract } from '../../api/response-validation.ts';
export function registerCloudR2T2ObservationRoutes(app:FastifyInstance,service:CloudR2T2ObservationService){
 app.get<{Params:{song_id:string;version_id:string}}>('/songs/:song_id/versions/:version_id/cloud-r2t2-observations',async req=>responseContract(CloudR2T2Observations,{observations:await service.listAsync(req.params.song_id,req.params.version_id)}));
}
