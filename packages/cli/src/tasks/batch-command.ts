import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SubmitRequest, PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export const BatchSubmitInput=z.object({requests:z.array(SubmitRequest).min(1).max(100)}).strict().refine(v=>new Set(v.requests.map(r=>r.idempotency_key)).size===v.requests.length,'批量请求的幂等键必须各不相同');
type Journal={schema:'acp-batch-v1';request_sha256:string;base_url:string;items:{status:'pending'|'intent'|'submitted';result?:unknown}[]};
export async function runBatch(api:HttpCreativePlatformApi,input:unknown,stateFile:string,baseUrl:string,resume=false){
  const plan=BatchSubmitInput.parse(input),path=resolve(stateFile),hash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  let lock:number;
  try{lock=openSync(path+'.lock','wx');}catch{throw new PlatformError('GRAPH_CONFLICT','批量记录已有执行锁','核对原进程与记录；不自动删除遗留锁。',409);}
  try{
  writeFileSync(lock,JSON.stringify({pid:process.pid,request_sha256:hash}));
  if(existsSync(path)&&!resume)throw new PlatformError('GRAPH_CONFLICT','批量记录已存在','使用 batch resume 与相同输入，不覆盖原记录。',409);
  if(resume&&!existsSync(path))throw new PlatformError('TASK_NOT_FOUND','续跑记录不存在','先使用 batch submit。',404);
  const journal:Journal=resume?JSON.parse(readFileSync(path,'utf8')):{schema:'acp-batch-v1',request_sha256:hash,base_url:baseUrl,items:plan.requests.map(()=>({status:'pending'}))};
  if(journal.schema!=='acp-batch-v1'||journal.request_sha256!==hash||journal.base_url!==baseUrl||journal.items.length!==plan.requests.length||journal.items.some(i=>!['pending','intent','submitted'].includes(i.status)))throw new PlatformError('GRAPH_CONFLICT','批量输入、Runtime 或记录发生变化','使用原输入和原 Runtime 对账，不修改续跑记录。',409);
  const save=()=>{writeFileSync(path+'.tmp',JSON.stringify(journal,null,2)+'\n',{flag:'wx'});renameSync(path+'.tmp',path);};
  // Persist intent before each submission. Explicit resume reuses the ORIGINAL
  // idempotency key, including an uncertain intent, never invents a retry key.
  for(let i=0;i<plan.requests.length;i++){
    if(journal.items[i]!.status==='submitted')continue;
    journal.items[i]={status:'intent'};save();
    try{journal.items[i]={status:'submitted',result:await api.submit(plan.requests[i]!)};save();}
    catch(error){return {execution_status:'blocked',state_file:path,items:journal.items,error:error instanceof Error?error.message:String(error),recovery:'先检查原任务，再用相同输入 batch resume；原幂等键保持不变。'};}
  }
  return {execution_status:'submitted',state_file:path,items:journal.items};
  }finally{closeSync(lock);unlinkSync(path+'.lock');}
}
