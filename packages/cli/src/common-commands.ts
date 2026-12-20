import { openAsBlob, readFileSync } from 'node:fs';
import { PlatformError, R2T2ImportWorkflowRequest } from '@acp/contract';
import { RegisterBinaryMaterialQuery } from '@acp/contract/assets';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import { runMusicWorkspace } from './music/run.ts';
import { runLeaseCommand } from './leases/commands.ts';
import { runRunsCommand } from './runs/commands.ts';
import { runAutopilotCommand } from './autopilot/commands.ts';

export type CommandContext = { api: HttpCreativePlatformApi; positional: string[]; flags: Record<string,string|boolean>; body: () => Record<string,unknown> };
type Command = { usage?: string; description?: string; run: (c: CommandContext) => unknown | Promise<unknown> };
const id = (c: CommandContext, i=0): string => {
  const v=c.positional[i]; if(!v) throw new PlatformError('VALIDATION_FAILED','缺少位置参数','运行 acp help <命令组> 查询位置参数。',400); return v;
};
const flag = (c: CommandContext, name:string, required=false):string|undefined => {
  const v=c.flags[name]; if(typeof v==='string'&&v) return v;
  if(required||v!==undefined) throw new PlatformError('VALIDATION_FAILED',`--${name} 需要值`,'运行 acp help 查看参数。',400);
  return undefined;
};
const integer = (c:CommandContext,name:string):number|undefined => {
  const v=flag(c,name);if(v===undefined)return undefined;
  if(!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))) throw new PlatformError('VALIDATION_FAILED',`--${name} 须为非负整数`,'传入十进制非负整数。',400);
  return Number(v);
};
const command=(usage:string,description:string,run:Command['run']):Command=>({usage,description,run});
async function upload(c:CommandContext) {
  const file=flag(c,'file',true)!;
  // File-backed Blob avoids loading a multi-GiB file into memory. SDK checks the
  // content hash and all metadata against an explicitly resumed session.
  const payload=await openAsBlob(file);
  const input=RegisterBinaryMaterialQuery.omit({sha256:true,size_bytes:true}).parse(c.body());
  return c.api.registerResumableMaterial(input,payload,{
    uploadId:flag(c,'upload-id'),chunkSize:integer(c,'chunk-size'),
    onSession:upload_id=>process.stderr.write(JSON.stringify({upload_id})+'\n'),
    onProgress:(offset,size_bytes)=>process.stderr.write(JSON.stringify({offset,size_bytes})+'\n'),
  });
}
/** Public reusable operations. All online handlers call the typed SDK; no raw HTTP. */
export const COMMON_COMMANDS:Record<string,Command>={
  'screenwriting list':{run:c=>c.api.screenwriting.list()},
  'screenwriting create':{run:c=>c.api.screenwriting.create(c.body() as never)},
  'screenwriting get':{run:c=>c.api.screenwriting.get(id(c))},
  'screenwriting read':{run:c=>c.api.screenwriting.read(id(c),{document_id:id(c,1),...(integer(c,'version')?{version:integer(c,'version')}:{})})},
  'screenwriting calls':{run:c=>c.api.screenwriting.calls(id(c))},
  'screenwriting save':{run:c=>c.api.screenwriting.save(id(c),c.body() as never)},
  'screenwriting import':{run:c=>c.api.screenwriting.importSource(id(c),c.body() as never)},
  'screenwriting generate':{run:c=>c.api.screenwriting.generate(id(c),c.body() as never)},
  'screenwriting review':{run:c=>c.api.screenwriting.review(id(c),c.body() as never)},
  'screenwriting reuse':{run:c=>c.api.screenwriting.reuse(id(c),c.body() as never)},
  'music-workspace run':{run: c=>runMusicWorkspace(c.api,id(c),c.flags.resume===undefined?c.body():undefined,c.flags)},
  'video-workspace run':{run: async c=>(await import('./video/run.ts')).runVideoWorkspace(c.api,c.positional[0],c.flags.resume===undefined?c.body():undefined,c.flags)},
  'image-workspace run':{run: async c=>(await import('./image/run.ts')).runImageWorkspace(c.api,c.positional[0],c.flags.resume===undefined?c.body():undefined,c.flags)},
  'workflows sources':{run: c=>c.api.workflows.findWorkflowLibrarySources(c.body() as never)},
  'workflows import-library':{run: c=>c.api.workflows.importLibraryWorkflow(id(c),c.body() as never)},
  'distribution list':{run: c=>c.api.distribution.listDistributionRuns(flag(c,'delivery-id')?{delivery_id:flag(c,'delivery-id')!}:{})},
  'release-eval standards':{run:c=>c.api.getReleaseStandards()},
  'release-eval start':{run:c=>c.api.startReleaseEvaluation(c.body() as never)},
  'release-eval prepare':{run:c=>c.api.prepareReleaseEvaluation(id(c))},
  'release-eval get':{run:c=>c.api.getReleaseEvaluation(id(c))},
  'release-eval list':{run:c=>c.api.listReleaseEvaluations({work_title:flag(c,'work-title'),limit:integer(c,'limit'),offset:integer(c,'offset')})},
  'release-eval packet':{run:c=>c.api.getReleaseReviewPacket(id(c),id(c,1))},
  'release-eval observations':{run:async c=>{const row=await c.api.getReleaseObservations(id(c),id(c,1));if(row.observations.some(o=>o.state==='running'||o.state==='unknown'))return {...row,state:row.in_flight?'in_progress':'unknown',exit_code:row.in_flight?24:25,next:{actor:'agent',action:'read_state',command:'acp release-eval observations '+id(c)+' '+id(c,1)}};return row;}},
  'release-eval observe':{run:async c=>{const row=await c.api.observeReleaseMedia(id(c),c.body() as never);return row.state==='running'||row.state==='unknown'?{...row,exit_code:row.state==='running'?24:25,next:{actor:'agent',action:'read_state',command:'acp release-eval observations '+id(c)+' '+row.assignment_id}}:row;}},
  'release-eval record':{run:c=>c.api.recordReleaseReview(id(c),c.body() as never)},
  'release-eval check':{run:async c=>{const gate=await c.api.checkReleaseEvaluation(c.body() as never);if(!gate.passed)throw new PlatformError('VALIDATION_FAILED','独立内容质量与发行入口准出未通过',gate.findings.join('；'),422);return gate;}},
  'distribution attention-rubric':{run:c=>c.api.getAttentionRubric()},
  'distribution attention-list':{run:c=>c.api.listAttentionEvaluations({work_title:flag(c,'work-title'),limit:integer(c,'limit'),offset:integer(c,'offset')})},
  'distribution attention-get':{run:c=>c.api.getAttentionEvaluation(id(c))},
  'materials list':{run: c=>c.api.listMaterials()},
  'music-eval strategy-check':command('music-eval strategy-check [--input-file <JSON>]','只读核对新歌策略生效范围、汽水唯一发行入口、独家代理全网分发和30秒MV默认；不改变历史作品或接受合同',async c=>(await import('./music/release-strategy.ts')).inspectReleaseStrategy(c.body())),
  'production-media mv-excerpt-render':command('production-media mv-excerpt-render --job-root <目录> --input-file <JSON> --out <新相对目录>','已有镜头和正式音轨装配约30秒竖屏MV，核验源SHA/完整解码并输出仅存草稿交接包；无上传、发布或付费',async c=>(await import('./production-media.ts')).runProductionMediaCLI('mv-excerpt-render',c.body(),c.flags)),
  'tasks list':{run: c=>c.api.tasks.listTasks()},
  'leases list':{run: c=>runLeaseCommand('list',c)},
  'leases get':{run: c=>runLeaseCommand('get',c)},
  'leases acquire':{run: c=>runLeaseCommand('acquire',c)},
  'leases heartbeat':{run: c=>runLeaseCommand('heartbeat',c)},
  'leases release':{run: c=>runLeaseCommand('release',c)},
  'runs list':{run: c=>runRunsCommand('list',c)},
  'runs get':{run: c=>runRunsCommand('get',c)},
  'autopilot estimate':{run: c=>runAutopilotCommand('estimate',c)},
  'autopilot create':{run: c=>runAutopilotCommand('create',c)},
  'autopilot list':{run: c=>runAutopilotCommand('list',c)},
  'autopilot get':{run: c=>runAutopilotCommand('get',c)},
  'autopilot events':{run: c=>runAutopilotCommand('events',c)},
  'autopilot drive':{run: c=>runAutopilotCommand('drive',c)},
  'autopilot pause':{run: c=>runAutopilotCommand('pause',c)},
  'autopilot resume':{run: c=>runAutopilotCommand('resume',c)},
  'autopilot end':{run: c=>runAutopilotCommand('end',c)},
  // human_only: the CLI refuses this command before any request exists (assertRunnable); there is no SDK method for the user's button, so the handler only refuses.
  'autopilot confirm':{run: c=>runAutopilotCommand('confirm',c)},
  'health backends':{run: c=>c.api.system.getBackendsHealth()},
  'health balance':{run: c=>c.api.system.getRunningHubBalance()},
  'health rh-usage':{run: c=>c.api.system.getRunningHubUsage({...(integer(c,'days')===undefined?{}:{days:integer(c,'days')}),...(flag(c,'project')?{project_id:flag(c,'project')}:{})})},
  'health gpu':{run: c=>c.api.getGpuHealth()},
  'graph prepare-copies':{run: c=>c.api.prepareGenerationCopies(id(c),id(c,1),c.body() as never)},
  'graph job-list':{run: c=>c.api.listProjectGraphJobs(id(c),flag(c,'node-id'))},
  'graph queue-load':{run: c=>c.api.getGraphCloudQueueLoad()},
  'graph job-events':{run: c=>c.api.listGraphJobEvents(id(c),integer(c,'since')??0)},
  'graph job-cancel':{run: c=>c.api.cancelGraphJob(id(c))},
  'workitems events':{run: c=>c.api.listWorkItemEvents(id(c),integer(c,'since'))},
  'workitems cancel':{run: c=>c.api.cancelWorkItem(id(c))},
  'workitems reconcile':{run: c=>c.api.reconcileWorkItem(id(c))},
  'materials-v2 upload':{run: upload},
  'uploads get':{run: c=>c.api.getResumableMaterialUpload(id(c))},
  'uploads create':{run: c=>c.api.createResumableMaterialUpload(c.body() as never)},
  'uploads append':{run: c=>{
    const offset=integer(c,'offset');if(offset===undefined)throw new PlatformError('VALIDATION_FAILED','缺少 --offset','明确分片字节位置。',400);
    const bytes=readFileSync(flag(c,'file',true)!);if(bytes.length>8*1024*1024)throw new PlatformError('VALIDATION_FAILED','分片超过 8 MiB','使用 materials-v2 upload 自动分片。',400);
    return c.api.appendResumableMaterialUpload(id(c),offset,bytes);
  }},
  'uploads complete':{run: c=>c.api.completeResumableMaterialUpload(id(c))},
  'uploads delete':{run: async c=>{await c.api.deleteResumableMaterialUpload(id(c));return {deleted:true,upload_id:id(c)};}},
  'skills list':{run: c=>c.api.agent.getSkills()},
  'workflows cloud-readback':{run: c=>c.api.workflows.readCloudWorkflow(c.body() as never)},
  'workflows inline-capabilities':{run: c=>c.api.workflows.inlineCapabilities({ ...(flag(c,'kind') ? { kind: flag(c,'kind') } : {}), ...(flag(c,'site') ? { site: flag(c,'site') } : {}), ...(flag(c,'binding-id') ? { binding_id: flag(c,'binding-id') } : {}) } as never)},
  'workflows register-public':{run: c=>c.api.workflows.registerPublicWorkflow({ region: flag(c,'region',true) as 'cn'|'international', workflow_id: flag(c,'id',true)!, name: flag(c,'name',true)!, reason: flag(c,'reason',true)! })},
  'workflows build-binding':{run: c=>{const body=c.body();return c.api.workflows.buildPublicWorkflowBinding({ ...body, dry_run: c.flags['dry-run'] === true ? true : body.dry_run ?? false } as never);}},
  // dry_run defaults to true in the contract: a body without it previews; only an explicit dry_run:false saves.
  'workflows inline-binding':{run: c=>{const body=c.body();return c.api.workflows.cloneInlineBinding({ ...body, ...(c.flags['dry-run'] === true ? { dry_run: true } : {}) } as never);}},
  'skills get':{run: c=>c.api.agent.getSkill(id(c))},
  'skills instructions':{run: c=>c.api.agent.getSkillInstructions(id(c),c.body() as never)},
  'skills route':{run: c=>c.api.agent.previewSkillRoute(id(c),c.body() as never)},
  'skills create':{run: c=>c.api.agent.createSkill(c.body() as never)},
  'skills update':{run: c=>c.api.agent.updateSkill(id(c),c.body() as never)},
  'skills delete':{run: c=>c.api.agent.deleteSkill(id(c))},
  'skills copy':{run: c=>c.api.agent.copySkill(id(c),c.body() as never)},
  'skills restore-default':{run: c=>c.api.agent.restoreSkillDefault(id(c))},
  'skills enable':{run: c=>c.api.agent.setSkillEnabled(id(c),true)},
  'skills disable':{run: c=>c.api.agent.setSkillEnabled(id(c),false)},
  'capabilities list':{run: c=>c.api.system.getCapabilities()},
  'capabilities bindings':{run: c=>c.api.system.getExecutionBindingEvidence()},
  'capabilities workflows':{run: c=>c.api.workflows.getWorkflows(c.body() as never)},
  'capabilities execution-options':{run: c=>c.api.workflows.previewWorkflowExecution(id(c),c.body() as never)},
  'speech transcribe':{run: c=>c.api.transcribeSpeech(id(c),c.body() as never)},
  'speech subtitles':{run: c=>c.api.generateSrtSubtitles(id(c),c.body() as never)},
  'speech cancel':{run: c=>c.api.cancelSpeechTranscription(id(c),id(c,1))},
  'speech get':{run: c=>c.api.getSpeechTranscription(id(c),id(c,1))},
  'speech cpu-binding':{run: c=>c.api.getR2T2CpuBinding(id(c))},
  'speech import-workflow':{run: c=>c.api.importR2T2Workflow(id(c),R2T2ImportWorkflowRequest.parse(c.body()).builtin_workflow_id)},
  'subjects list':{run: c=>c.api.assets.listSubjects()},
  'subjects get':{run: c=>c.api.assets.getSubject(id(c))},
  'subjects create':{run: c=>c.api.assets.createSubject(c.body() as never)},
  'subjects update':{run: c=>c.api.assets.updateSubject(id(c),c.body() as never)},
  'subjects versions':{run: c=>c.api.assets.listSubjectVersions(id(c))},
  'subjects version-get':{run: c=>{
    const version=id(c,1);if(!/^[1-9]\d*$/.test(version))throw new PlatformError('VALIDATION_FAILED','版本须为正整数','使用 subjects versions 中的版本号。',400);
    return c.api.assets.getSubjectVersion(id(c),Number(version));
  }},
  'subjects delete':{run: async c=>{await c.api.assets.deleteSubject(id(c));return {deleted:true,subject_id:id(c)};}},
  'subjects deleted':{run: c=>c.api.assets.listDeletedSubjects()},
  'subjects restore':{run: async c=>{await c.api.assets.restoreSubject(id(c));return {restored:true,subject_id:id(c)};}},
  'canvas get':{run: c=>c.api.workflows.getCanvasDoc(id(c))},
  'canvas save':{run: c=>c.api.workflows.saveCanvasDoc(id(c),c.body() as never)},
  'canvas positions-save':{run: c=>{const b=c.body();return c.api.workflows.saveCanvasPositions(id(c),b.positions as never,b.expected_view_revision as number|undefined);}},
  'canvas workflow-get':{run: c=>c.api.workflows.getCanvasWorkflow(id(c),integer(c,'revision'))},
  'canvas workflow-save':{run: c=>c.api.workflows.saveCanvasWorkflow(id(c),c.body() as never)},
  'node-runs list':{run: c=>flag(c,'node-id')?c.api.listNodeRuns(id(c),flag(c,'node-id')!):c.api.listProjectNodeRuns(id(c))},
  'distribution specs':{run: c=>c.api.distribution.getDistributionRunSpecs(id(c))},
  'projects trash':{run: c=>c.api.projects.trashProject(id(c))},
  'projects restore':{run: c=>c.api.projects.restoreProject(id(c))},
  'projects purge-plan':{run: c=>c.positional[0]?c.api.projects.getPurgePlan(id(c)):c.api.projects.listPurgePlans()},
  // human_only: the CLI refuses this command before any request exists (assertRunnable); the call is kept so the coverage check can trace the route to its SDK method.
  'projects purge':{run: c=>c.api.projects.purgeProject(id(c))},
  'agent-bindings get':{run: c=>c.api.agent.getAgentBindings()},
  'agent-bindings update':{run: c=>c.api.agent.updateAgentBindings(c.body().bindings as never)},
  'graph gate-resolve':{run: c=>c.api.resolveGate(id(c),id(c,1),c.body() as never)},
  'graph stylist-apply':{run: c=>c.api.applyStylistChoice(id(c),id(c,1),c.body() as never)},
  'graph writer-preview':{run: c=>c.api.previewWriterProposal(id(c),id(c,1),c.body().target as never)},
  'graph writer-apply':{run: c=>c.api.applyWriterProposal(id(c),id(c,1),c.body() as never)},
  'graph director-preview':{run: c=>c.api.previewDirectorProposal(id(c),id(c,1))},
  'graph director-apply':{run: c=>c.api.applyDirectorProposal(id(c),id(c,1),c.body() as never)},
  'graph distribution-preflight':{run: c=>c.api.preflightDistributionNode(id(c),id(c,1))},
  'migration legacy-preview':{run: c=>c.api.workflows.previewLegacyMigration(id(c))},
  'migration legacy-status':{run: c=>c.api.workflows.migrationCloneStatus(id(c))},
  'migration legacy-copy':{run: c=>c.api.workflows.applyLegacyMigrationCopy(id(c),c.body() as never)},
  'migration legacy-rollback':{run: c=>c.api.workflows.rollbackLegacyMigrationCopy(id(c),c.body() as never)},
  'migration canonical-preview':{run: c=>c.api.workflows.previewCanonicalMigration(id(c))},
  'migration canonical-copy':{run: c=>c.api.workflows.copyCanonicalMigration(id(c),c.body() as never)},
};
export async function runCommonCommand(key:string,c:CommandContext){
  const spec=COMMON_COMMANDS[key]!;
  // index.ts validates complete specs once; only legacy metadata needs this fallback.
  if (!spec.usage) return spec.run(c);
  const allowed=new Set(['base-url','input-file',...Array.from(spec.usage.matchAll(/--([a-z-]+)/g),m=>m[1]!)]);
  for(const name of Object.keys(c.flags))if(!allowed.has(name))throw new PlatformError('VALIDATION_FAILED',`未知参数 --${name}`,`acp help ${key}`,400);
  const prefix=spec.usage.split(/\s+(?:--|\[--)/)[0]!;
  const count=(prefix.replace(/\[[^\]]*\]/g,'').match(/<[^>]+>/g)??[]).length, optional=(prefix.match(/\[[^\]]+\]/g)??[]).length;
  if(c.positional.length<count||c.positional.length>count+optional)throw new PlatformError('VALIDATION_FAILED',`需要 ${count}${optional?`至${count+optional}`:''} 个位置参数`,spec.usage,400);
  return spec.run(c);
}
