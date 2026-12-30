import { createReadStream, existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, writeFileSync, statSync, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';

// Explicit, immutable data-only resource. No repository installation, Python
// imports, service changes, arbitrary URLs or serialized executable checkpoints.
export const H3_CONTROL_RESOURCE = {
  filename: 'minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors',
  revision: '8bd883d',
  sha256: '890af58bb350f0c2f6c409b1c67ea8f4196654297d037769b72de1e6f504c612',
  url: 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/8bd883d/model_patches/minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors',
} as const;
function parseInput(raw: unknown): {comfy_root:string;receipt_dir:string} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== 'comfy_root,receipt_dir') throw Error('Resource request requires only comfy_root and receipt_dir');
  const input = raw as Record<string,unknown>;
  if (typeof input.comfy_root !== 'string' || !input.comfy_root.trim() || typeof input.receipt_dir !== 'string' || !input.receipt_dir.trim()) throw Error('Resource paths must be explicit nonempty strings');
  return input as {comfy_root:string;receipt_dir:string};
}

export function inspectH3ControlHeader(file: string): Record<string, unknown> {
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(8); if (readSync(fd, b, 0, 8, 0) !== 8) throw Error('Safetensors header missing');
    const size = Number(b.readBigUInt64LE());
    if (!Number.isSafeInteger(size) || size < 2 || size > 16 * 1024 * 1024) throw Error('Safetensors header length invalid');
    const data = Buffer.alloc(size); if (readSync(fd, data, 0, size, 8) !== size) throw Error('Incomplete safetensors header');
    const header = JSON.parse(data.toString('utf8'));
    const metadata = header.__metadata__ ?? {};
    const adaln = header['control_blocks.0.adaln_proj.linear.weight'];
    const layers = JSON.parse(metadata.control_blocks_places ?? 'null');
    if (metadata.minimax_h3_fun_controlnet !== 'adaln_basis' || adaln?.shape?.[1] !== 8 ||
        JSON.stringify(layers) !== JSON.stringify([0,5,10,15,20,25,30,35,40,45]) ||
        !header['control_blocks.9.after_proj.weight']) throw Error('ControlNet is not the compatible curve-basis ten-block 2.0 checkpoint');
    return { metadata, adaln_shape: adaln.shape, injection_layers: layers, control_blocks: 10, header_bytes: size };
  } finally { closeSync(fd); }
}
async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256'); for await (const bytes of createReadStream(file)) hash.update(bytes); return hash.digest('hex');
}
export async function inspectH3ControlCloud(raw: unknown): Promise<Record<string, unknown>> {
  assertZeroPaidAllowed('cloud_task_submit', 'inspectH3ControlCloud');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Explicit cloud catalog request required');
  const input = raw as Record<string,unknown>;
  if (Object.keys(input).sort().join(',') !== 'receipt_dir,region' || input.region !== 'international' || typeof input.receipt_dir !== 'string') throw Error('Only the authorized international H3 catalog is supported');
  const response = await fetch('https://www.runninghub.ai/object_info', {signal:AbortSignal.timeout(60000)});
  if (!response.ok) throw Error('International node catalog HTTP '+response.status);
  const envelope = await response.json() as Record<string,any>, all = envelope.nodes_info ?? envelope;
  const nativeNames=new Set(['RB_Code','PrimitiveString','VHS_LoadVideo','VHS_VideoInfo','LoadVideoDepthAnythingModel','VideoDepthAnythingProcess','CLIPLoader','VAELoader','MiniMaxH3ReferenceToVideo','MiniMaxH3AddGuide','MiniMaxH3MemoryEfficientSageAttentionPatch','LoadImage','LoadAudio','LoadVideo','GetVideoComponents','ImageCrop','ImageScale','ImageFromBatch','ImageBatch','RepeatImageBatch','DWPreprocessor','CreateVideo','SaveVideo','RandomNoise','BasicGuider','KSamplerSelect','BasicScheduler','SamplerCustomAdvanced','VAEDecode','VRAM_Debug','RHLoraLoader']);
  const selected = Object.fromEntries(Object.entries(all).filter(([name]) => nativeNames.has(name)||/MiniMaxH3FunControl|LoadModelPatch|ModelPatchLoader|UNETLoader|MiniMaxH3TurboLoRA|LoraLoaderModelOnly|PathchSage|SDPose|H3.*Control|Control.*H3|GetImageSize|GetVideoInfo|ImageResizeKJ|MathExpression|SimpleMath|Lazy.*Switch|Switch.*Lazy|PrimitiveInt|PrimitiveFloat|PrimitiveBoolean|Image.*Batch.*Count|easy.*(int|float|boolean|ifElse)|RH.*Python|Python.*Code/.test(name)));
  const dir = resolve(input.receipt_dir);mkdirSync(dir,{recursive:true});const file=join(dir,'international-h3-node-catalog.json');writeFileSync(file,JSON.stringify(selected,null,2));
  return {region:'international',node_count:Object.keys(all).length,selected_names:Object.keys(selected),catalog:file,scope:'read-only node definitions and actual selectable resources; no provider task submitted'};
}
export async function inspectH3OwnedCloud(raw: unknown): Promise<Record<string, unknown>> {
  assertZeroPaidAllowed('cloud_task_submit', 'inspectH3OwnedCloud');
  const input=raw as {region?:string;workflow_id?:string;receipt_dir?:string;task_id?:string};
  if (!input || (input.region!=='cn' && input.region!=='international') || !/^\d{19}$/.test(input.workflow_id??'') || typeof input.receipt_dir!=='string' || !['receipt_dir,region,workflow_id','receipt_dir,region,task_id,workflow_id'].includes(Object.keys(input).sort().join(',')) || (input.task_id!==undefined&&!/^\d{19}$/.test(input.task_id))) throw Error('Explicit regional workflow identity and receipt directory required');
  // Read-only authenticated saved-graph inspection. Credentials remain inside
  // the established regional client; this operation never submits inference.
  const {createRunningHubSiteClient} = await import('../../../../scripts/runninghub-site-client.mjs');
  const dir=resolve(input.receipt_dir);mkdirSync(dir,{recursive:true});
  const client=createRunningHubSiteClient(input.region);
  if(input.task_id){
    const status=await client.queryTaskStatus(input.task_id),outputs=await client.queryOutputs(input.task_id);
    let details:Record<string,unknown>;try{details=await client.queryTaskDetailsV2(input.task_id);}catch(error){details={unavailable:String(error)};}
    const observed={region:input.region,workflow_id:input.workflow_id,task_id:input.task_id,observed_at:new Date().toISOString(),status,outputs,details,scope:'read-only original-task observation; no inference submitted'};
    writeFileSync(join(dir,'task-observation.json'),JSON.stringify(observed,null,2));return observed;
  }
  const prompt=await client.getWorkflowPrompt(input.workflow_id!);
  const file=join(dir,'saved-api.json');writeFileSync(file,JSON.stringify(prompt,null,2));
  return {region:input.region,workflow_id:input.workflow_id,node_count:Object.keys(prompt).length,saved_api:file,sha256:await hashFile(file),scope:'authenticated saved graph readback; ownership separately established by workspace import'};
}
export async function fetchH3ControlResource(raw: unknown): Promise<Record<string, unknown>> {
  assertZeroPaidAllowed('cloud_task_submit', 'fetchH3ControlResource');
  const input = parseInput(raw), root = realpathSync(input.comfy_root);
  if (!existsSync(join(root, 'main.py')) || !existsSync(join(root, 'comfy_extras', 'nodes_minimax_h3.py'))) throw Error('Not a supported ComfyUI root');
  const slot = realpathSync(join(root, 'models', 'model_patches'));
  const delta = relative(root, slot); if (delta.startsWith('..') || isAbsolute(delta)) throw Error('Model patch slot escapes ComfyUI root');
  const final = join(slot, H3_CONTROL_RESOURCE.filename), partial = final + '.download';
  const receiptDir = resolve(input.receipt_dir); mkdirSync(receiptDir, { recursive: true });
  const receiptPath = join(receiptDir, 'resource-receipt.json');
  const update = (state: string, extra: Record<string, unknown> = {}) => {
    writeFileSync(receiptPath, JSON.stringify({ schema:'acp-h3-control-resource-v1', state, pid:process.pid, resource:H3_CONTROL_RESOURCE,
      destination:final, observed_at:new Date().toISOString(), ...extra }, null, 2));
  };
  if (existsSync(final)) {
    const sha = await hashFile(final); if (sha !== H3_CONTROL_RESOURCE.sha256) throw Error('Existing model differs; refusing to overwrite');
    const header = inspectH3ControlHeader(final); update('ready', { sha256:sha, bytes:statSync(final).size, header, reused:true });
    return { state:'ready', filename:H3_CONTROL_RESOURCE.filename, path:final, receipt:receiptPath, sha256:sha, header, reused:true };
  }
  const lockPath = final + '.resource-lock'; const lock = openSync(lockPath,'wx');
  writeFileSync(lock, JSON.stringify({pid:process.pid,created_at:new Date().toISOString()}));closeSync(lock);
  let bytes = existsSync(partial) ? statSync(partial).size : 0;
  try {
    update('downloading', { downloaded_bytes:bytes });
    const response = await fetch(H3_CONTROL_RESOURCE.url, {headers:bytes ? {Range:`bytes=${bytes}-`} : {},signal:AbortSignal.timeout(1_800_000)});
    if (!(response.ok || response.status === 206) || !response.body) throw Error('Weight download failed: HTTP '+response.status);
    if (bytes && (response.status !== 206 || !response.headers.get('content-range')?.startsWith(`bytes ${bytes}-`))) throw Error('Server did not honor resume; partial retained');
    const contentLength = Number(response.headers.get('content-length'));
    const expectedBytes = Number.isFinite(contentLength) && contentLength > 0 ? bytes + contentLength : null;
    const file = await open(partial, bytes ? 'a' : 'wx'); let last = Date.now(), headerChecked = false;
    try {
      // Node's fetch body implements async iteration; the DOM-only lib used
      // by the Runtime typecheck does not declare that native capability.
      for await (const chunk of response.body as ReadableStream<Uint8Array> & AsyncIterable<Uint8Array>) {
        await file.write(chunk); bytes += chunk.length;
        if (!headerChecked && bytes >= 1024 * 1024) { inspectH3ControlHeader(partial); headerChecked = true; }
        if (Date.now() - last > 2000) { update('downloading', {downloaded_bytes:bytes,expected_bytes:expectedBytes}); last=Date.now(); }
      }
    } finally { await file.close(); }
    if (expectedBytes !== null && bytes !== expectedBytes) throw Error('Incomplete weight download; partial retained');
    update('verifying', {downloaded_bytes:bytes}); const header = inspectH3ControlHeader(partial), sha = await hashFile(partial);
    if (sha !== H3_CONTROL_RESOURCE.sha256) throw Error('Weight SHA256 mismatch; never publish');
    if (existsSync(final)) throw Error('Destination appeared during fetch; refusing replacement');
    renameSync(partial,final); update('ready', {sha256:sha,bytes,header,reused:false});
    return {state:'ready',filename:H3_CONTROL_RESOURCE.filename,path:final,receipt:receiptPath,sha256:sha,bytes,header,reused:false};
  } catch (error) { update('failed', {downloaded_bytes:bytes,error:String(error),automatic_retry:false});throw error; }
  finally { unlinkSync(lockPath); }
}
