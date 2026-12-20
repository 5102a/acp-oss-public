import type {FastifyInstance} from 'fastify';
import {PlatformError} from '@acp/contract';
import {SelectLyricsDisputePolicyV2} from '@acp/contract/music';
import type {LyricsDisputeReviewV2Service} from '../lyrics-dispute-review-v2-service.ts';
/** No evidence IDs, windows, text, paths, overrides or acceptance supplied by HTTP. */
export function registerLyricsDisputeReviewV2Routes(app:FastifyInstance,service:LyricsDisputeReviewV2Service|null){
 const requireService=()=>{if(!service)throw new PlatformError('ADAPTER_UNAVAILABLE','未安装v2歌词policy','完成根审查、独立迁移和operator配置。',503);return service;};
 const input=(v:unknown)=>{const p=SelectLyricsDisputePolicyV2.safeParse(v);if(!p.success)throw new PlatformError('VALIDATION_FAILED','仅允许policy_id','不能提交自由窗口、词稿、证据或通过标记。',422);return p.data;};
 app.get<{Params:{policy_id:string}}>('/lyrics-dispute-reviews/v2/:policy_id',async req=>{const selected=input(req.params);return requireService().get(selected);});
}
