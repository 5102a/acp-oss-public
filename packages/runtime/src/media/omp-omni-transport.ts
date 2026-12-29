/** Optional OMP-backed review transport. The public snapshot ships no private provider, model or endpoint defaults:
 *  deployments provide ACP_OMP_CLI and explicit provider/model configuration in a local file.
 *  Missing configuration fails closed with ADAPTER_UNAVAILABLE. */
import {spawn,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {PlatformError} from '@acp/contract';
import {assertZeroPaidAllowed} from '../execution/zero-paid-guard.ts';
import type {OmniGatewayTransport} from './omni-gateway-reviewer.ts';

export const OMP_QWEN_PROVIDER='review-provider',OMP_QWEN_MODEL='reviewer-secondary',OMP_QWEN_SELECTOR=`${OMP_QWEN_PROVIDER}/${OMP_QWEN_MODEL}`;
export const OMP_VISION_PROVIDER='vision-provider',OMP_VISION_MODEL='reviewer-primary',OMP_VISION_SELECTOR=`${OMP_VISION_PROVIDER}/${OMP_VISION_MODEL}`;
const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const unavailable=(message:string)=>new PlatformError('ADAPTER_UNAVAILABLE',message,'配置 ACP_OMP_CLI、ACP_OMP_AGENT_DIR 与 ACP_OMP_PROVIDER 后重试；未配置时不会发起请求。',503);

export type OmpOmniOptions={cliPath:string;agentDir:string;spawnImpl?:typeof spawn;fetchImpl?:typeof fetch};
type ReviewProvider={baseUrl:string;apiKey:string;headers:Record<string,string>};

/** Read one explicitly selected provider block from the local OMP config (plain scalars only; tags are refused). */
export function readOmpReviewProvider(agentDir:string):ReviewProvider{
 let text:string;try{text=readFileSync(join(agentDir,'models.yml'),'utf8');}catch{throw unavailable('OMP_MODELS_YML_UNREADABLE');}
 const fromJson=parseSingleProviderJson(text,OMP_QWEN_PROVIDER,OMP_QWEN_MODEL);if(fromJson)return fromJson;
 const lines=text.split(/\r?\n/),start=lines.indexOf(`  ${OMP_QWEN_PROVIDER}:`);
 if(start<0||lines.filter(l=>l===`  ${OMP_QWEN_PROVIDER}:`).length!==1)throw unavailable('OMP_REVIEW_PROVIDER_MISSING');
 let end=lines.findIndex((l,i)=>i>start&&/^  \S/.test(l));if(end<0)end=lines.length;
 const block=lines.slice(start+1,end),scalar=(name:string)=>{const hit=block.map(l=>new RegExp(`^    ${name}: (.+)$`).exec(l)).find(Boolean);const v=hit?.[1]?.trim();if(!v||/^[!&*]/.test(v))return null;return v.startsWith('"')||v.startsWith("'")?v.slice(1,-1):v;};
 const baseUrl=scalar('baseUrl'),apiKey=scalar('apiKey');
 if(!baseUrl||!/^https?:\/\//.test(baseUrl)||!apiKey||apiKey.length<8)throw unavailable('OMP_REVIEW_PROVIDER_INVALID');
 if(!block.some(l=>new RegExp(`^ +- id: ${OMP_QWEN_MODEL.replace(/\./g,'\\.')}$`).test(l)))throw unavailable('OMP_REVIEW_MODEL_MISSING');
 const headers:Record<string,string>={};const h=block.indexOf('    headers:');
 if(h>=0)for(const l of block.slice(h+1)){const m=/^      ([A-Za-z0-9-]+): (.+)$/.exec(l);if(!m)break;headers[m[1]!]=m[2]!.replace(/^["']|["']$/g,'');}
 return{baseUrl,apiKey,headers};
}

/** Read the explicitly selected text+image reviewer provider block (plain scalars only). */
/** Accept the strict single-provider JSON form also used by LocalOmpAgentAdapter. */
function parseSingleProviderJson(text:string,providerId:string,modelId:string):ReviewProvider|null{
 if(!text.trim().startsWith('{'))return null;
 let parsed:any;try{parsed=JSON.parse(text);}catch{throw unavailable('OMP_REVIEW_PROVIDER_INVALID');}
 const providers=parsed?.providers;if(!providers||typeof providers!=='object'||Array.isArray(providers))throw unavailable('OMP_REVIEW_PROVIDER_INVALID');
 const entry=providers[providerId];if(!entry||typeof entry!=='object'||Array.isArray(entry))throw unavailable('OMP_REVIEW_PROVIDER_MISSING');
 const baseUrl=String(entry.baseUrl??'').replace(/\/+$/,''),apiKey=String(entry.apiKey??'');
 if(!baseUrl||!/^https?:\/\//.test(baseUrl)||!apiKey||apiKey.length<8)throw unavailable('OMP_REVIEW_PROVIDER_INVALID');
 if(!Array.isArray(entry.models)||entry.models.length!==1||entry.models[0]?.id!==modelId)throw unavailable('OMP_REVIEW_MODEL_MISSING');
 const headers:Record<string,string>={};if(entry.headers&&typeof entry.headers==='object'&&!Array.isArray(entry.headers))for(const[k,v]of Object.entries(entry.headers))if(typeof v==='string')headers[k]=v;
 return{baseUrl,apiKey,headers};
}

export function readOmpVisionProvider(agentDir:string):ReviewProvider{
 let text:string;try{text=readFileSync(join(agentDir,'models.yml'),'utf8');}catch{throw unavailable('OMP_MODELS_YML_UNREADABLE');}
 const fromJson=parseSingleProviderJson(text,OMP_VISION_PROVIDER,OMP_VISION_MODEL);if(fromJson)return fromJson;
 const lines=text.split(/\r?\n/),start=lines.indexOf(`  ${OMP_VISION_PROVIDER}:`);
 if(start<0||lines.filter(l=>l===`  ${OMP_VISION_PROVIDER}:`).length!==1)throw unavailable('OMP_VISION_PROVIDER_MISSING');
 let end=lines.findIndex((l,i)=>i>start&&/^  \S/.test(l));if(end<0)end=lines.length;
 const block=lines.slice(start+1,end),scalar=(name:string)=>{const hit=block.map(l=>new RegExp(`^    ${name}: (.+)$`).exec(l)).find(Boolean);const v=hit?.[1]?.trim();if(!v||/^[!&*]/.test(v))return null;return v.startsWith('"')||v.startsWith("'")?v.slice(1,-1):v;};
 const baseUrl=(scalar('baseUrl')??'').replace(/\/+$/,''),apiKey=scalar('apiKey');
 if(!baseUrl||!/^https?:\/\//.test(baseUrl)||!apiKey||apiKey.length<8)throw unavailable('OMP_VISION_PROVIDER_INVALID');
 if(!block.some(l=>new RegExp(`^ +- id: ${OMP_VISION_MODEL.replace(/\./g,'\\.')}$`).test(l)))throw new PlatformError('ADAPTER_UNAVAILABLE','OMP_VISION_MODEL_MISSING','vision-provider 缺少模型 reviewer-primary。',503);
 const headers:Record<string,string>={};const h=block.indexOf('    headers:');
 if(h>=0)for(const l of block.slice(h+1)){const m=/^      ([A-Za-z0-9-]+): (.+)$/.exec(l);if(!m)break;headers[m[1]!]=m[2]!.replace(/^["']|["']$/g,'');}
 return{baseUrl,apiKey,headers};
}

/** One-shot extension: replaces the single provider request body with the review body and records the HTTP status; any second request or another model exits 78. */
function extensionCode(bodyPath:string,requestPath:string,responsePath:string,expectedProvider:string=OMP_QWEN_PROVIDER,expectedModel:string=OMP_QWEN_MODEL){
 return `import{readFileSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';const h=b=>createHash('sha256').update(b).digest('hex');
const B=JSON.parse(readFileSync(${JSON.stringify(bodyPath)},'utf8'));let called=false;const deny=w=>{process.stderr.write('ACP_OMNI_GUARD_REJECTED '+w+'\\n');process.exit(78);};
export default function(api){
 api.on('before_provider_request',(e,ctx)=>{if(called)return deny('second_request');called=true;
  if(ctx.model?.provider!==${JSON.stringify(expectedProvider)}||ctx.model?.id!==${JSON.stringify(expectedModel)}||ctx.model?.api!=='openai-completions')return deny('model');
  const p=e.payload;if(!p||typeof p!=='object')return deny('payload');
  p.messages=B.messages;if(B.response_format)p.response_format=B.response_format;else delete p.response_format;
  for(const k of ['tools','tool_choice','parallel_tool_calls','reasoning_effort','reasoning'])delete p[k];
  writeFileSync(${JSON.stringify(requestPath)},JSON.stringify({model:p.model,stream:p.stream===true,keys:Object.keys(p).sort(),payload_sha256:h(JSON.stringify(p))}),{flag:'wx'});
  return p;});
 api.on('after_provider_response',e=>{writeFileSync(${JSON.stringify(responsePath)},JSON.stringify({status:Number.isInteger(e.status)?e.status:0,request_id:typeof e.requestId==='string'?e.requestId:null}));});
}`;
}

function isolatedEnv(state:string,home:string):NodeJS.ProcessEnv{
 const env:NodeJS.ProcessEnv={};
 for(const k of ['SystemRoot','WINDIR','TEMP','TMP'])if(process.env[k])env[k]=process.env[k];
 env.PATH=process.env.SystemRoot?join(process.env.SystemRoot,'System32'):'/usr/bin:/bin';
 // Keep the isolated child free of inherited proxy and credential environment.
 Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,'AppData','Roaming'),LOCALAPPDATA:join(home,'AppData','Local'),XDG_CONFIG_HOME:join(home,'.config'),PI_CODING_AGENT_DIR:state,PI_NO_TITLE:'1'});
 return env;
}

export function ompOmniTransport(opts:OmpOmniOptions):OmniGatewayTransport{
 const doFetch=opts.fetchImpl??fetch;
 return{
  async chat(body,timeoutMs){
   assertZeroPaidAllowed('omp_cli','ompOmniTransport.chat');
   if(!existsSync(opts.cliPath))throw unavailable('OMP_CLI_MISSING');
   const provider=readOmpReviewProvider(opts.agentDir);
   const dir=mkdtempSync(join(tmpdir(),'acp-omp-omni-')),state=join(dir,'state');mkdirSync(state);
   try{
    const isolatedProvider={baseUrl:provider.baseUrl,apiKey:provider.apiKey,api:'openai-completions',auth:'apiKey',authHeader:true,...(Object.keys(provider.headers).length?{headers:provider.headers}:{}),
     // Long reviews may need more than OMP's 300 s first-event default; the standard 900 s outer deadline retains 300 s for the response.
     compat:{supportsStore:false,supportsDeveloperRole:false,supportsReasoningEffort:false,maxTokensField:'max_tokens',streamFirstEventTimeoutMs:Math.min(timeoutMs,600000)},
     models:[{id:OMP_QWEN_MODEL,name:'Configured secondary reviewer',reasoning:false,input:['text','image'],contextWindow:65536,maxTokens:16384}]};
    writeFileSync(join(state,'models.yml'),JSON.stringify({providers:{[OMP_QWEN_PROVIDER]:isolatedProvider}}),{mode:0o600});
    writeFileSync(join(state,'config.yml'),JSON.stringify({modelRoles:{default:OMP_QWEN_SELECTOR},retry:{enabled:false,maxRetries:0,modelFallback:false},compaction:{enabled:false},memory:{backend:'off'},advisor:{enabled:false},prewalk:{enabled:false},autoResume:false}));
    writeFileSync(join(state,'mcp.json'),'{}');
    const bodyPath=join(dir,'body.json'),requestPath=join(dir,'request.json'),responsePath=join(dir,'response.json'),extPath=join(dir,'omni-extension.mjs');
    writeFileSync(bodyPath,JSON.stringify(body),{mode:0o600});writeFileSync(extPath,extensionCode(bodyPath,requestPath,responsePath),{mode:0o600});
    const args=['--print','--mode=json','--no-session','--no-tools','--no-lsp','--no-pty','--no-extensions','--no-skills','--no-rules','--no-title','--no-prewalk',
     `--model=${OMP_QWEN_SELECTOR}`,'--cwd',dir,'--config',join(state,'config.yml'),'--system-prompt','ACP review transport','--trusted-extension',extPath];
    const out=await new Promise<{stdout:string;stderr:string;code:number|null}>((ok,bad)=>{
     const child=(opts.spawnImpl??spawn)(opts.cliPath,args,{cwd:dir,env:isolatedEnv(state,dir),windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
     const dec=new StringDecoder('utf8');let stdout='',stderr='',done=false;
     const timer=setTimeout(()=>{if(done)return;done=true;try{if(process.platform==='win32'&&child.pid)execFileSync(join(process.env.SystemRoot??'C:\\Windows','System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill();}catch{child.kill();}bad(unavailable('OMP_OMNI_DEADLINE_EXCEEDED'));},timeoutMs);
     child.stdout!.on('data',(b:Buffer)=>{stdout+=dec.write(b);});child.stderr!.on('data',(b:Buffer)=>{stderr+=b.toString('utf8');if(stderr.length>1024*1024)stderr=stderr.slice(-65536);});
     child.on('error',()=>{if(done)return;done=true;clearTimeout(timer);bad(unavailable('OMP_OMNI_PROCESS_ERROR'));});
     child.on('close',code=>{if(done)return;done=true;clearTimeout(timer);ok({stdout:stdout+dec.end(),stderr,code});});
     child.stdin!.end('ACP review transport');
    });
    if(!existsSync(requestPath))throw unavailable(/ACP_OMNI_GUARD_REJECTED/.test(out.stderr)?'OMP_OMNI_GUARD_REJECTED':'OMP_OMNI_REQUEST_NOT_SENT');
    const wire=existsSync(responsePath)?JSON.parse(readFileSync(responsePath,'utf8')):{status:0,request_id:null};
    let message:any=null;
    for(const line of out.stdout.split(/\r?\n/)){if(!line.trim())continue;try{const e=JSON.parse(line);if(e.type==='message_end'&&e.message?.role==='assistant')message=e.message;}catch{}}
    const text=Array.isArray(message?.content)?message.content.filter((c:any)=>c?.type==='text').map((c:any)=>String(c.text??'')).join(''):'';
    const failed=!message||message.stopReason==='error'||message.stopReason==='aborted';
    const status=failed&&(wire.status>=200&&wire.status<300)?502:wire.status;
    const envelope={object:'chat.completion',transport:'omp_session',id:message?.responseId??null,model:message?.model??null,
     choices:failed?[]:[{index:0,message:{role:'assistant',content:text},finish_reason:message?.stopReason??null}],
     usage:message?.usage??null,omp:{provider:message?.provider??null,api:message?.api??null,stop_reason:message?.stopReason??null,error:failed?String(message?.errorMessage??out.stderr.slice(-400)):null,exit_code:out.code}};
    // OMP's stderr tail and the model text are echoed back; the provider key must never ride along.
    const raw=Buffer.from(JSON.stringify(envelope).split(provider.apiKey).join('[REDACTED]'));
    return{status,requestId:wire.request_id??message?.responseId??null,raw,response_sha256:sha(raw)};
   }finally{try{rmSync(dir,{recursive:true,force:true,maxRetries:2,retryDelay:50});}catch{}}
  },
  async upload(bytes,mime,model){
   assertZeroPaidAllowed('omp_cli','ompOmniTransport.upload');
   const provider=readOmpReviewProvider(opts.agentDir),plain=model.replace(/^[^/]+\//,'');
   try{
    const policy=await doFetch(`${provider.baseUrl.replace(/\/+$/,'')}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(plain)}`,{headers:{Authorization:'Bearer '+provider.apiKey,'Content-Type':'application/json'},signal:AbortSignal.timeout(60000)});
    if(!policy.ok)throw new Error('policy');
    const p=(await policy.json() as any)?.data;
    if(!p||typeof p.upload_host!=='string'||typeof p.upload_dir!=='string')throw new Error('policy');
    if(bytes.length>Number(p.max_file_size_mb??1024)*1024*1024)throw new Error('size');
    const ext=({'video/mp4':'mp4','audio/wav':'wav','audio/x-wav':'wav','audio/flac':'flac','audio/mpeg':'mp3'} as Record<string,string>)[mime]??'bin';
    const name=`${p.upload_dir}/${sha(bytes).slice(0,32)}.${ext}`;
    const form=new FormData();
    for(const [k,v] of Object.entries({OSSAccessKeyId:p.oss_access_key_id,Signature:p.signature,policy:p.policy,key:name,success_action_status:'200','x-oss-object-acl':p.x_oss_object_acl,'x-oss-forbid-overwrite':p.x_oss_forbid_overwrite}))form.append(k,String(v));
    form.append('file',new Blob([new Uint8Array(bytes)],{type:mime}),name.split('/').pop()!);
    const put=await doFetch(p.upload_host,{method:'POST',body:form,signal:AbortSignal.timeout(900000)});
    if(!put.ok)throw new Error('upload');
    return 'oss://'+name;
   }catch{throw unavailable('OMP_REVIEW_UPLOAD_FAILED');}
  },
 };
}

function assertTextAndImageOnlyBody(body:Record<string,unknown>):void{
 const messages=Array.isArray(body.messages)?body.messages:[];
 for(const msg of messages){
  const content=(msg as any)?.content;
  if(typeof content==='string'||content===undefined)continue;
  if(!Array.isArray(content))throw new PlatformError('ADAPTER_UNAVAILABLE','VISION_PROVIDER_MODALITY_UNSUPPORTED','reviewer-primary 仅支持 text 和 image 输入，不支持音频或视频原生输入。',503);
  for(const part of content){
   const type=(part as any)?.type;
   if(type!=='text'&&type!=='image_url')throw new PlatformError('ADAPTER_UNAVAILABLE','VISION_PROVIDER_MODALITY_UNSUPPORTED',`reviewer-primary 不支持模态部分：${String(type)}（仅支持 text/image）。`,503);
  }
 }
}

/** Text+image-only reviewer transport using the authorized local vision-provider/reviewer-primary route. Never accepts audio/video or fabricates review proofs. */
export function ompVisionImageTransport(opts:OmpOmniOptions):OmniGatewayTransport{
 return{
  async chat(body,timeoutMs){
   assertZeroPaidAllowed('omp_cli','ompVisionImageTransport.chat');
   assertTextAndImageOnlyBody(body);
   if(!existsSync(opts.cliPath))throw new PlatformError('ADAPTER_UNAVAILABLE','OMP_CLI_MISSING','配置 ACP_OMP_CLI 与 ACP_OMP_AGENT_DIR。',503);
   const provider=readOmpVisionProvider(opts.agentDir);
   const dir=mkdtempSync(join(tmpdir(),'acp-omp-vision-')),state=join(dir,'state');mkdirSync(state);
   try{
    const isolatedProvider={baseUrl:provider.baseUrl,apiKey:provider.apiKey,api:'openai-completions',auth:'apiKey',authHeader:true,...(Object.keys(provider.headers).length?{headers:provider.headers}:{}),
     compat:{supportsStore:false,supportsDeveloperRole:false,supportsReasoningEffort:true,maxTokensField:'max_tokens',streamFirstEventTimeoutMs:Math.min(timeoutMs,600000)},
     models:[{id:OMP_VISION_MODEL,name:'Configured primary reviewer',reasoning:true,input:['text','image'],contextWindow:500000,maxTokens:65536}]};
    writeFileSync(join(state,'models.yml'),JSON.stringify({providers:{[OMP_VISION_PROVIDER]:isolatedProvider}}),{mode:0o600});
    writeFileSync(join(state,'config.yml'),JSON.stringify({modelRoles:{default:OMP_VISION_SELECTOR},retry:{enabled:false,maxRetries:0,modelFallback:false},compaction:{enabled:false},memory:{backend:'off'},advisor:{enabled:false},prewalk:{enabled:false},autoResume:false}));
    writeFileSync(join(state,'mcp.json'),'{}');
    const bodyPath=join(dir,'body.json'),requestPath=join(dir,'request.json'),responsePath=join(dir,'response.json'),extPath=join(dir,'vision-extension.mjs');
    writeFileSync(bodyPath,JSON.stringify(body),{mode:0o600});writeFileSync(extPath,extensionCode(bodyPath,requestPath,responsePath,OMP_VISION_PROVIDER,OMP_VISION_MODEL),{mode:0o600});
    const args=['--print','--mode=json','--no-session','--no-tools','--no-lsp','--no-pty','--no-extensions','--no-skills','--no-rules','--no-title','--no-prewalk',
     `--model=${OMP_VISION_SELECTOR}`,'--cwd',dir,'--config',join(state,'config.yml'),'--system-prompt','ACP visual review transport','--trusted-extension',extPath];
    const out=await new Promise<{stdout:string;stderr:string;code:number|null}>((ok,bad)=>{
     const child=(opts.spawnImpl??spawn)(opts.cliPath,args,{cwd:dir,env:isolatedEnv(state,dir),windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
     const dec=new StringDecoder('utf8');let stdout='',stderr='',done=false;
     const timer=setTimeout(()=>{if(done)return;done=true;try{if(process.platform==='win32'&&child.pid)execFileSync(join(process.env.SystemRoot??'C:\\Windows','System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill();}catch{child.kill();}bad(new PlatformError('ADAPTER_UNAVAILABLE','OMP_OMNI_DEADLINE_EXCEEDED','请求超时；未自动重试。',503));},timeoutMs);
     child.stdout!.on('data',(b:Buffer)=>{stdout+=dec.write(b);});child.stderr!.on('data',(b:Buffer)=>{stderr+=b.toString('utf8');if(stderr.length>1024*1024)stderr=stderr.slice(-65536);});
     child.on('error',()=>{if(done)return;done=true;clearTimeout(timer);bad(new PlatformError('ADAPTER_UNAVAILABLE','OMP_OMNI_PROCESS_ERROR','OMP 进程启动失败。',503));});
     child.on('close',code=>{if(done)return;done=true;clearTimeout(timer);ok({stdout:stdout+dec.end(),stderr,code});});
     child.stdin!.end('ACP visual review transport');
    });
    if(!existsSync(requestPath))throw new PlatformError('ADAPTER_UNAVAILABLE',/ACP_OMNI_GUARD_REJECTED/.test(out.stderr)?'OMP_OMNI_GUARD_REJECTED':'OMP_OMNI_REQUEST_NOT_SENT','请求未发出；未自动重试。',503);
    const wire=existsSync(responsePath)?JSON.parse(readFileSync(responsePath,'utf8')):{status:0,request_id:null};
    let message:any=null;
    for(const line of out.stdout.split(/\r?\n/)){if(!line.trim())continue;try{const e=JSON.parse(line);if(e.type==='message_end'&&e.message?.role==='assistant')message=e.message;}catch{}}
    const text=Array.isArray(message?.content)?message.content.filter((c:any)=>c?.type==='text').map((c:any)=>String(c.text??'')).join(''):'';
    const failed=!message||message.stopReason==='error'||message.stopReason==='aborted';
    const status=failed&&(wire.status>=200&&wire.status<300)?502:wire.status;
    const envelope={object:'chat.completion',transport:'omp_session',id:message?.responseId??null,model:message?.model??null,
     choices:failed?[]:[{index:0,message:{role:'assistant',content:text},finish_reason:message?.stopReason??null}],
     usage:message?.usage??null,omp:{provider:message?.provider??null,api:message?.api??null,stop_reason:message?.stopReason??null,error:failed?String(message?.errorMessage??out.stderr.slice(-400)):null,exit_code:out.code}};
    const raw=Buffer.from(JSON.stringify(envelope).split(provider.apiKey).join('[REDACTED]'));
    return{status,requestId:wire.request_id??message?.responseId??null,raw,response_sha256:sha(raw)};
   }finally{try{rmSync(dir,{recursive:true,force:true,maxRetries:2,retryDelay:50});}catch{}}
  },
  async upload(){throw new PlatformError('ADAPTER_UNAVAILABLE','VISION_PROVIDER_UPLOAD_UNSUPPORTED','该视觉评审通道仅支持内联 text+image 请求。',503);},
 };
}

/** Explicit OMP locations; no personal home-directory defaults are embedded in the public snapshot. */
export function defaultOmpOmniOptions(env:NodeJS.ProcessEnv=process.env):OmpOmniOptions{
 return{cliPath:env.ACP_OMP_CLI??'',agentDir:env.ACP_OMP_AGENT_DIR??''};
}
