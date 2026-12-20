import { z } from 'zod';
import { MVDirectionPlanV2 } from './mv-direction.ts';
import { MVAssemblyRequest } from './mv-assembly.ts';
import { MVQCReport, MVSubtitleMap } from './mv-run.ts';
import { MusicMvCandidateSummary, MusicPipelineRun } from '../music/music-pipeline.ts';
import { SongMaterialIdentity } from '../music/song.ts';
import { SongMVConfirmation } from './mv-confirmation.ts';
import { MediaRelativePath } from '../schemas/production-media.ts';

export const SongMVProposalInput = z.object({
  version_id:z.string().min(1).max(160), mv_project_id:z.string().min(1).max(160), assembly:z.number().int().min(1).max(999),
  selection:z.enum(['auto','chosen']), source_run:z.string().min(1).max(500),
  plan:MVDirectionPlanV2, request:MVAssemblyRequest,
  files:z.array(SongMaterialIdentity.extend({path:MediaRelativePath}).strict()).min(1).max(400),
  outputs:z.object({mv:SongMaterialIdentity,clean:SongMaterialIdentity,cover:SongMaterialIdentity}).strict(),
  source_srt:SongMaterialIdentity, subtitle_srt:SongMaterialIdentity.optional(), subtitle_map:MVSubtitleMap,
  review_node_run_ids:z.array(z.string().min(1).max(160)).max(3).default([]),
  dry_run:z.boolean().default(false),
}).strict().superRefine((value,ctx)=>{
  if(new Set(value.files.map(f=>f.path.toLowerCase())).size!==value.files.length)ctx.addIssue({code:'custom',path:['files'],message:'输入路径映射必须唯一'});
  if(new Set(value.review_node_run_ids).size!==value.review_node_run_ids.length)ctx.addIssue({code:'custom',path:['review_node_run_ids'],message:'审核运行必须唯一'});
  if(value.request.audio.samples>48000*600)ctx.addIssue({code:'custom',path:['request','audio'],message:'受控CPU提议核验目前最多10分钟'});
});
export type SongMVProposalInput=z.infer<typeof SongMVProposalInput>;
export const SongMVProposalResponse=z.object({
  request_sha256:z.string().regex(/^[a-f0-9]{64}$/),status:z.enum(['awaiting_human_confirmation','confirmed','user_rejected','dry_run']),
  summary:MusicMvCandidateSummary,qc_report:MVQCReport,review_report_sha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  evidence:SongMaterialIdentity.nullable(),confirmation:SongMVConfirmation.nullable(),run:MusicPipelineRun.nullable(),
}).strict();
export type SongMVProposalResponse=z.infer<typeof SongMVProposalResponse>;
