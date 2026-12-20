import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const SOP_HTTP_TIMEOUT_MS = 120 * 60 * 1000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Only named ACP SOP control routes receive the extended deadline. */
export function isLongSopRoute(path: string, method: string): boolean {
 if(method==='POST' && /^\/production\/sop-(?:prepare|profile-refresh|runs)$/.test(path))return true;
 if(method==='GET' && /^\/projects\/[^/]+\/sop-runs\/[^/]+\/(?:entry-check|checkpoint-state|quality-report)$/.test(path))return true;
 if(method!=='POST')return false;
 return /^\/projects\/[^/]+\/sop-runs\/[^/]+\/(?:start|validate|review|cross-review|review-result-reconcile|review-abandon-unknown|review-resume-abandoned|checkpoint-policy|checkpoint-approve|checkpoint-demo-review|checkpoint-reconcile-preexecution|checkpoint-reconcile-native-error|checkpoint-adopt-verified-report|advance|revise|decide|cancel|execute|select-best|checkpoint-policy|checkpoint-approve|checkpoint-demo-review|checkpoint-reconcile-preexecution|checkpoint-reconcile-native-error)$/.test(path)
  || /^\/projects\/[^/]+\/sop-executions\/[^/]+\/(?:reconcile|recover-text|recover-pre-provider|recover-provider|continue-provider)$/.test(path);
}

/** One Node HTTP request, no retry or redirect. Deadline includes complete body
 * receipt, not only headers. A transport error never means a mutation canceled. */
export function createSopHttpFetch(baseUrl: string, options: {timeoutMs?:number; fallback?:typeof globalThis.fetch} = {}): typeof globalThis.fetch {
 const base=new URL(baseUrl),timeout=options.timeoutMs??SOP_HTTP_TIMEOUT_MS;
 if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash)throw Error('ACP_SOP_HTTP_BASE_URL_INVALID');
 if(!Number.isSafeInteger(timeout)||timeout<=0||timeout>SOP_HTTP_TIMEOUT_MS)throw Error('ACP_SOP_HTTP_TIMEOUT_INVALID');
 const prefix=base.pathname.replace(/\/+$/,''),fallback=options.fallback??globalThis.fetch.bind(globalThis);
 return (async (input,init)=>{
  const target=new URL(input instanceof Request?input.url:String(input));
  const method=(init?.method??(input instanceof Request?input.method:'GET')).toUpperCase();
  const path=target.pathname.startsWith(prefix+'/')?target.pathname.slice(prefix.length):'';
  if(!isLongSopRoute(path,method))return fallback(input,init);
  if(target.origin!==base.origin)throw Error('ACP_SOP_HTTP_ORIGIN_MISMATCH');
  const stageQuery=method==='GET'&&/^\/projects\/[^/]+\/sop-runs\/[^/]+\/(?:checkpoint-state|quality-report)$/.test(path)
   && [...target.searchParams.keys()].every(key=>key==='stage')&&target.searchParams.getAll('stage').length===1
   && (path.endsWith('/checkpoint-state')?/^(?:A1|E1)$/:/^(?:B0|T1|P1|A1|S1|F1|R1|V1|C1|E1|D1)$/).test(target.searchParams.get('stage')??'');
  if(target.username||target.password||target.hash||target.search&&!stageQuery)throw Error('ACP_SOP_HTTP_URL_INVALID');
  if(input instanceof Request)throw Error('ACP_SOP_HTTP_REQUEST_OBJECT_UNSUPPORTED');
  if(init?.redirect && init.redirect!=='error' && init.redirect!=='manual')throw Error('ACP_SOP_HTTP_REDIRECT_DISABLED');
  const headers=new Headers(init?.headers),body=init?.body;
  if(body!==undefined&&body!==null&&typeof body!=='string'&&!(body instanceof Uint8Array))throw Error('ACP_SOP_HTTP_BODY_UNSUPPORTED');
  const signal=init?.signal;
  if(signal?.aborted)throw signal.reason??new DOMException('The operation was aborted','AbortError');
  return await new Promise<Response>((resolve,reject)=>{
   let settled=false;
   const finish=(error?:unknown,response?:Response)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);if(error!==undefined)reject(error);else resolve(response!);};
   const req=(target.protocol==='https:'?httpsRequest:httpRequest)(target,{method,headers:Object.fromEntries(headers),agent:false},res=>{
    const chunks:Buffer[]=[];let size=0;
    res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>MAX_RESPONSE_BYTES){const error=new Error('ACP_SOP_HTTP_RESPONSE_TOO_LARGE');finish(error);res.destroy(error);req.destroy(error);}else chunks.push(chunk);});
    res.on('aborted',()=>finish(new Error('ACP_SOP_HTTP_RESPONSE_ABORTED')));
    res.on('error',error=>finish(error));
    res.on('end',()=>{try{
     const responseHeaders=new Headers();for(let i=0;i<res.rawHeaders.length;i+=2)responseHeaders.append(res.rawHeaders[i]!,res.rawHeaders[i+1]!);
     const status=res.statusCode??0;
     const response=new Response([204,205,304].includes(status)||method==='HEAD'?null:new Uint8Array(Buffer.concat(chunks)),{status,statusText:res.statusMessage,headers:responseHeaders});
     Object.defineProperty(response,'url',{value:target.href});
     finish(undefined,response);
    }catch(error){finish(error);}});
   });
   const abort=()=>{const error=signal?.reason??new DOMException('The operation was aborted','AbortError');finish(error);req.destroy(error instanceof Error?error:undefined);};
   const timer=setTimeout(()=>{const error=new Error('ACP_SOP_HTTP_TIMEOUT: request outcome unknown; inspect original SOP receipt before any retry');finish(error);req.destroy(error);},timeout);
   req.on('error',error=>finish(error));
   signal?.addEventListener('abort',abort,{once:true});
   if(signal?.aborted){abort();return;}
   req.end(body??undefined);
  });
 }) as typeof globalThis.fetch;
}
