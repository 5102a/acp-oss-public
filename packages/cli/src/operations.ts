import { machineConfig } from './machine-config.ts';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';
import { DramaSopStage, PlatformError } from '@acp/contract';

export const SopOperatorOperation=z.object({
  project_id:z.string().min(1),run_id:z.string().min(1),data_root:z.string().min(1),secret_file:z.string().min(1),input_file:z.string().min(1),
  command:z.enum(['rework-policy-set','select-best','review-result-reconcile','cross-review','checkpoint-policy-set','checkpoint-demo-review','checkpoint-reconcile-preexecution','checkpoint-reconcile-native-error','review-abandon-unknown','review-resume-abandoned','acceptance-standard-set','checkpoint-adopt-verified-report']),
  base_url:z.string().url().default(() => machineConfig().runtimeUrl),output_file:z.string().min(1).optional(),
}).strict();
export const SopStageOperation=z.object({
  project_id:z.string().min(1),run_id:z.string().min(1),stage:DramaSopStage,
  data_root:z.string().min(1),evidence_root:z.string().min(1),secret_file:z.string().min(1),
  base_url:z.string().url().default(() => machineConfig().runtimeUrl),cloud_plan_file:z.string().min(1).optional(),
  node_id:z.string().min(1).optional(),output_ports:z.record(z.string().min(1),z.string().min(1)).optional(),
  poll_minutes:z.number().int().positive().max(1440).default(120),
}).strict();
const VideoPlanScope={
  project_id:z.string().min(1),run_id:z.string().min(1),run_file:z.string().min(1),data_root:z.string().min(1),out:z.string().min(1),
  seed_base:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER-3099).default(0),region:z.enum(['cn','international']).default('cn'),
  evidence_root:z.string().min(1).optional(),repair_round:z.number().int().min(1).max(3).optional(),
  repair_segments:z.union([z.string().min(1),z.array(z.string().min(1)).min(1).max(100)]).optional(),source_execution_id:z.string().min(1).optional(),
};
/** Either a generic registered-workflow catalog or the explicit historical one/two-audio files.
 * Neither shape contains a project, media or workflow default from any concrete production. */
export const SopVideoPlanOperation=z.union([
  z.object({...VideoPlanScope,workflow_catalog_file:z.string().min(1)}).strict(),
  z.object({...VideoPlanScope,two_detail:z.string().min(1),two_readback:z.string().min(1),one_detail:z.string().min(1),one_readback:z.string().min(1),two_workflow_id:z.string().min(1),one_workflow_id:z.string().min(1)}).strict(),
]).superRefine((value,ctx)=>{
  if(Boolean(value.repair_segments)!==Boolean(value.source_execution_id)||value.repair_segments&&value.repair_round===undefined)
    ctx.addIssue({code:'custom',message:'局部返修须同时提供 repair_segments、source_execution_id 和 repair_round'});
});
const root=fileURLToPath(new URL('../../../',import.meta.url));
export function operationArgs(sub:string|undefined,input:unknown):{executable:string;argv:string[]} {
  if(sub==='sop-stage'){
    const v=SopStageOperation.parse(input),argv=['-NoProfile','-NonInteractive','-File',resolve(root,'scripts/run-sop-stage.ps1'),'-ProjectId',v.project_id,'-RunId',v.run_id,'-Stage',v.stage,'-DataRoot',v.data_root,'-EvidenceRoot',v.evidence_root,'-SecretFile',v.secret_file,'-BaseUrl',v.base_url,'-PollMinutes',String(v.poll_minutes)];
    if(v.cloud_plan_file)argv.push('-CloudPlanFile',v.cloud_plan_file);
    if(v.node_id)argv.push('-NodeId',v.node_id);
    if(v.output_ports)argv.push('-OutputPortsJson',JSON.stringify(v.output_ports));
    return {executable:'powershell.exe',argv};
  }
  if(sub==='sop-video-plan'){
    const v=SopVideoPlanOperation.parse(input),argv=['--import','tsx',resolve(root,'scripts/sop-video-plan.ts')];
    for(const [key,value]of Object.entries(v)) {
      if(value===undefined)continue;
      if(key==='repair_segments'&&Array.isArray(value))argv.push('--repair-segments-json',JSON.stringify(value));
      else argv.push('--'+key.replaceAll('_','-'),String(value));
    }
    return {executable:process.execPath,argv};
  }
  if(sub==='sop-operator'){
    const v=SopOperatorOperation.parse(input);
    const argv=['-NoProfile','-NonInteractive','-File',resolve(root,'scripts/run-sop-operator.ps1'),'-ProjectId',v.project_id,'-RunId',v.run_id,'-DataRoot',v.data_root,'-SecretFile',v.secret_file,'-Command',v.command,'-InputFile',v.input_file,'-BaseUrl',v.base_url];
    if(v.output_file)argv.push('-OutputFile',v.output_file);
    return {executable:'powershell.exe',argv};
  }
  throw new PlatformError('VALIDATION_FAILED','未知 ops 操作','acp help ops',400);
}
export async function runOperation(sub:string|undefined,input:unknown,dryRun:boolean):Promise<{execution_status:'planned';executable:string;argv:string[];launch:false}|{operation:string|undefined;exit_code:number|null;result:unknown}>{
  const {executable,argv}=operationArgs(sub,input);
  if(dryRun)return {execution_status:'planned',executable,argv,launch:false};
  return new Promise((resolveRun,reject)=>{
    const child=spawn(executable,argv,{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});let stdout='';
    child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>process.stderr.write(d));child.on('error',reject);
    child.on('close',code=>{try{resolveRun({operation:sub,exit_code:code,result:JSON.parse(stdout.replace(/^\uFEFF/,''))});}catch{reject(new PlatformError('INTERNAL_ERROR',`操作退出码 ${code}，没有返回有效 JSON`,'检查脚本输出；操作可能已完成，请先对账。',500));}});
  });
}
