import {createReadStream,readdirSync,openSync,readSync,closeSync} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {PlatformError} from '@acp/contract';
const reject=(s:string):never=>{throw new PlatformError('VALIDATION_FAILED',s,'按评测任务包新建 fork_turns=none 的独立任务，由其在最终回执返回原始评测文件SHA。',422);};
export const defaultTraceRoot=()=>process.env.ACP_RELEASE_TRACE_ROOT??'';
export async function traceFile(root:string,id:string):Promise<string>{
 if(!root)reject('未配置宿主日志目录 ACP_RELEASE_TRACE_ROOT');
 if(!/^[a-f0-9-]{36}$/.test(id))reject('宿主会话ID不合法');
 const files=await readdir(root,{recursive:true});
 const matches=files.filter(p=>p.endsWith(id+'.jsonl'));
 if(matches.length!==1)reject('没有唯一的真实Codex宿主日志');
 const file=join(root,matches[0]!);
 const first=(await new Promise<string>((resolve,reject)=>{const stream=createReadStream(file,{encoding:'utf8',end:32767});let s='';stream.on('data',chunk=>{s+=chunk;});stream.on('error',reject);stream.on('end',()=>resolve(s.split('\n')[0]!));}));
 const meta=JSON.parse(first);if(meta.type!=='session_meta'||meta.payload?.id!==id)reject('宿主日志身份不匹配');return file;
}
export async function traceCheckpoint(root:string,id:string){return (await stat(await traceFile(root,id))).size;}
type ProofArgs={root:string;host_session_id:string;offset:number;issued_at:string;task_name:string;spawn_call_id?:string;marker:string;producer_refs:string[]};
type ProofRow={line:string;row:any;offset:number};
type ProofCache=Map<string,{offset:number;rows:ProofRow[]}>;
/** One synchronous query shares parsed trace suffixes; a new query must get a fresh verifier. */
export function createReleaseHostProofVerifier(){
 const rows:ProofCache=new Map();
 return (args:ProofArgs)=>verifyReleaseHostProofSync(args,rows);
}
export function verifyReleaseHostProofSync(args:ProofArgs,rows?:ProofCache){
 const file=syncTrace(args.root,args.host_session_id);let spawned='',validSpawn=false,receipt='',spawnCall='',spawnCount=0;
 for(const {line,row} of proofRows(file,args.offset,rows)){const x=row.payload;
  if(!x||!Number.isFinite(Date.parse(row.timestamp))||Date.parse(row.timestamp)<Date.parse(args.issued_at))continue;
  if(row.type==='response_item'&&x.type==='function_call'&&x.name==='spawn_agent'){let a:any;try{a=JSON.parse(x.arguments);}catch{continue;}if(a.task_name===args.task_name){spawnCount++;spawnCall=x.call_id;validSpawn=a.fork_turns==='none'&&(!args.spawn_call_id||x.call_id===args.spawn_call_id);}}
  if(row.type==='response_item'&&x.type==='function_call_output'&&x.call_id===spawnCall){try{spawned=JSON.parse(x.output).task_name??'';}catch{}}
  if(row.type==='response_item'&&x.type==='agent_message'&&spawned&&x.author===spawned){const text=(x.content??[]).map((c:any)=>c.text??'').join('\n');if(text.includes('Message Type: FINAL_ANSWER')&&text.includes(args.marker))receipt=createHash('sha256').update(line).digest('hex');}
 }
 const actor=args.host_session_id+':'+spawned;
 if(spawnCount!==1||!validSpawn||!spawned.endsWith('/'+args.task_name)||!receipt)reject('缺少冻结后独立分派及匹配原始文件摘要的最终Agent回执');
 if(args.producer_refs.includes(actor)||args.producer_refs.includes(spawned)||spawned==='/root')reject('生产者不得评自己的成品');
 return {actor,receipt_sha256:receipt,spawn_call_id:spawnCall};
}

export async function verifyReleaseHostProof(args:ProofArgs){return verifyReleaseHostProofSync(args);}
function* proofRows(file:string,offset:number,cache?:ProofCache):Generator<ProofRow>{
 const known=cache?.get(file);if(known&&known.offset<=offset){for(const row of known.rows)if(row.offset>=offset)yield row;return;}
 const rows:ProofRow[]=[],spawns=new Set<string>();
 for(const {line,offset:position} of traceLines(file,offset)){
  let row:any;try{row=JSON.parse(line);}catch{continue;}const x=row.payload;
  if(row.type!=='response_item'||!x)continue;
  if(x.type==='function_call'&&x.name==='spawn_agent')spawns.add(x.call_id);
  else if(x.type!=='agent_message'&&!(x.type==='function_call_output'&&spawns.has(x.call_id)))continue;
  const item={line,row,offset:position};if(cache)rows.push(item);yield item;
 }
 cache?.set(file,{offset,rows});
}
const paths=new Map<string,string>();
function syncTrace(root:string,id:string){
 if(!root)reject('未配置宿主日志目录 ACP_RELEASE_TRACE_ROOT');
 if(!/^[a-f0-9-]{36}$/.test(id))reject('宿主会话ID不合法');
 const key=root+':'+id;let file=paths.get(key);
 if(!file){const matches=readdirSync(root,{recursive:true,encoding:'utf8'}).filter(p=>p.endsWith(id+'.jsonl'));if(matches.length!==1)reject('没有唯一的真实Codex宿主日志');file=join(root,matches[0]!);paths.set(key,file);}
 const fd=openSync(file,'r');try{const b=Buffer.alloc(32768),n=readSync(fd,b,0,b.length,0),row=JSON.parse(b.subarray(0,n).toString('utf8').split('\n')[0]!);if(row.type!=='session_meta'||row.payload?.id!==id)reject('宿主日志身份不匹配');}finally{closeSync(fd);}return file;
}
function* traceLines(file:string,offset:number){
 const fd=openSync(file,'r'),buffer=Buffer.alloc(65536),decoder=new StringDecoder('utf8');let pending='',position=offset,lineOffset=offset;
 try{for(;;){const n=readSync(fd,buffer,0,buffer.length,position);if(!n)break;position+=n;pending+=decoder.write(buffer.subarray(0,n));let end:number;while((end=pending.indexOf('\n'))>=0){const raw=pending.slice(0,end);yield {line:raw.replace(/\r$/,''),offset:lineOffset};lineOffset+=Buffer.byteLength(raw,'utf8')+1;pending=pending.slice(end+1);}}pending+=decoder.end();if(pending)yield {line:pending,offset:lineOffset};}finally{closeSync(fd);}
}
