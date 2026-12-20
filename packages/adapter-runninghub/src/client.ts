import { createHash } from "node:crypto";
import { RunningHubWorkflowOwnershipRejectedError, enforceCompiledInlineEnabled, enforceProjectWorkflowOwnership, enforceRegisteredDefinition, type InlineAdmission } from './workflow-ownership.js';
import {guardRunningHubCreateCost,type RunningHubCreateCostTier,type RunningHubCreateContext} from './runninghub-create-cost-guard.js';
export { RunningHubWorkflowOwnershipRejectedError } from './workflow-ownership.js';

/** Read-only observation failed transiently. Never emitted by create/upload/cancel. */
export class RunningHubObservationDeferredError extends Error {
  constructor(readonly reason: "timeout" | "network" | "http", readonly httpStatus?: number) {
    super("RunningHub original task observation temporarily unavailable");
    this.name = "RunningHubObservationDeferredError";
  }
}
const observationNetworkCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);

/** Created only for a complete, successful HTTP response that explicitly rejects
 * admission and contains no task identity. Transport failures stay unknown. */
export class RunningHubQueueRejectedError extends Error {
  readonly evidence: Readonly<{ http_status: number; code: 421; message: "TASK_QUEUE_MAXED";
    response_sha256: string; response_bytes: number; no_task_identity: true }>;
  constructor(httpStatus: number, bytes: Uint8Array) {
    const raw = Buffer.from(bytes), payload = JSON.parse(raw.toString("utf8"));
    if (httpStatus < 200 || httpStatus >= 300 || !payload || Array.isArray(payload) ||
      payload.code !== 421 || payload.msg !== "TASK_QUEUE_MAXED" ||
      Object.keys(payload).some(key => !["code", "msg", "data", "errorMessages"].includes(key)) ||
      !(payload.errorMessages == null || (Array.isArray(payload.errorMessages) && payload.errorMessages.length === 0)) ||
      !(payload.data == null || (typeof payload.data === "object" && !Array.isArray(payload.data) && Object.keys(payload.data).length === 0))) {
      throw new Error("Invalid explicit RunningHub queue rejection envelope");
    }
    super("RunningHub createTask API error (421): TASK_QUEUE_MAXED");
    this.name = "RunningHubQueueRejectedError";
    this.evidence = Object.freeze({ http_status: httpStatus, code: 421, message: "TASK_QUEUE_MAXED",
      response_sha256: createHash("sha256").update(raw).digest("hex"), response_bytes: raw.length, no_task_identity: true });
  }
}

export interface LoraFileIdentity {
  sha256: string;
  md5Hex: string;
  sizeBytes: number;
}

/** Safe metadata only. The signed storage URL stays in the issuing client's memory. */
export interface LoraUploadTarget {
  fileName: string;
  siteOrigin: string;
  storageOrigin: string;
  storagePath: string;
  md5Hex: string;
  loaderClass: "RHLoraLoader";
}

export interface LoraUploadObservation {
  status: "verified" | "uploaded_unverified" | "submission_unknown" | "readback_mismatch";
  fileName: string;
  siteOrigin: string;
  expected: LoraFileIdentity;
  actual?: LoraFileIdentity;
  putHttpStatus?: number;
  readbackHttpStatus?: number;
  putAttempts: number;
  loaderClass: "RHLoraLoader";
  workflowMappingVerified: false;
}

export function validateLoraFileIdentity(identity: LoraFileIdentity): void {
  if (!/^[a-f0-9]{64}$/.test(identity.sha256) || !/^[a-f0-9]{32}$/.test(identity.md5Hex)
    || !Number.isSafeInteger(identity.sizeBytes) || identity.sizeBytes < 9 || identity.sizeBytes > 2 * 1024 ** 3) {
    throw new Error("LoRA identity requires lowercase SHA256, MD5 and a bounded positive file size");
  }
}

export function inspectLoraFile(bytes: Uint8Array): LoraFileIdentity {
  if (bytes.byteLength < 9 || bytes.byteLength > 2 * 1024 ** 3) throw new Error("LoRA file size is outside the client bound");
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.readBigUInt64LE(0);
  if (headerSize < 2n || headerSize > 16n * 1024n ** 2n || headerSize + 8n > BigInt(view.length)) throw new Error("LoRA safetensors header length is invalid");
  let header: Record<string, unknown>;
  try { header = JSON.parse(view.subarray(8, 8 + Number(headerSize)).toString("utf8")); }
  catch { throw new Error("LoRA safetensors header JSON is invalid"); }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("LoRA safetensors tensor metadata is invalid");
  const tensors = Object.entries(header).filter(([name]) => name !== "__metadata__");
  if (!tensors.length || !tensors.some(([name]) => /lora|lokr|loha|hada|dora/i.test(name))) throw new Error("File does not contain recognizable LoRA adapter tensors");
  for (const [, value] of tensors) {
    const tensor = value as { data_offsets?: unknown; shape?: unknown; dtype?: unknown };
    if (!tensor || typeof tensor !== "object" || !Array.isArray(tensor.shape) || typeof tensor.dtype !== "string"
      || !Array.isArray(tensor.data_offsets) || tensor.data_offsets.length !== 2) throw new Error("LoRA tensor descriptor is invalid");
    const [start, end] = tensor.data_offsets as number[];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start! < 0 || end! <= start!
      || end! > view.length - 8 - Number(headerSize)) throw new Error("LoRA tensor byte range is invalid");
  }
  return { sha256: createHash("sha256").update(bytes).digest("hex"), md5Hex: createHash("md5").update(bytes).digest("hex"), sizeBytes: bytes.byteLength };
}

export interface RunningHubClientOptions {
  region?: "cn" | "international";
  apiKey?: string;
  baseUrl?: string;
  uploadBaseUrl?: string;
  fetchFn?: typeof fetch;
  /** Trusted client policy; bounded to 30s, never supplied by workflow fields. */
  queryTimeoutMs?: number;
  workflowRegistryFile?: string;
}

export interface AccountStatusResult {
  remainCoins: number;
  remainMoney: string;
  currentTaskCounts: number;
  /** cn since 2026-11: the points (积分) balance the membership pays in after the RH coins; absent when the site does not report it. */
  remainPoint?: number;
}

/** Admission parses original JSON rather than the legacy missing-count default.
 * Reject duplicate keys before JSON.parse can silently discard an observation.
 */
export function parseRunningHubAccountTaskCount(bytes: Uint8Array | string): number {
  const raw = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  if (Buffer.byteLength(raw) > 131072) throw new Error('RunningHub account task count response exceeds bound');
  const payload = JSON.parse(raw);let i=0,countNumberToken:string|undefined;
  const ws=()=>{while (/\s/.test(raw[i]??'') && i<raw.length) i++;};
  const string=()=>{const start=i++;while(i<raw.length){const c=raw[i++];if(c==='\\'){i++;continue;}if(c==='"')return JSON.parse(raw.slice(start,i)) as string;}throw new Error('Invalid account JSON string');};
  function value(path:string[],depth:number):void {
    if(depth>32)throw new Error('RunningHub account JSON nesting exceeds bound');ws();
    if(raw[i]==='{'){
      i++;ws();const keys=new Set<string>();if(raw[i]==='}'){i++;return;}
      while(i<raw.length){if(raw[i]!=='"')throw new Error('Invalid account JSON key');const key=string();if(keys.has(key))throw new Error('Duplicate RunningHub account response key');keys.add(key);ws();if(raw[i++]!==':')throw new Error('Invalid account JSON separator');value([...path,key],depth+1);ws();const end=raw[i++];if(end==='}')return;if(end!==',')throw new Error('Invalid account JSON object');ws();}
    }else if(raw[i]==='['){
      i++;ws();if(raw[i]===']'){i++;return;}let n=0;while(i<raw.length){value([...path,String(n++)],depth+1);ws();const end=raw[i++];if(end===']')return;if(end!==',')throw new Error('Invalid account JSON array');}
    }else if(raw[i]==='"'){string();return;}
    else{const token=/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(raw.slice(i))?.[0];if(!token)throw new Error('Invalid account JSON value');if(path.length===2&&path[0]==='data'&&path[1]==='currentTaskCounts')countNumberToken=token;i+=token.length;return;}
    throw new Error('Incomplete account JSON');
  }
  value([],0);ws();if(i!==raw.length)throw new Error('Trailing account JSON');
  if(!payload||Array.isArray(payload)||![0,200].includes(payload.code)||!payload.data||Array.isArray(payload.data)||typeof payload.data!=='object'||!Object.hasOwn(payload.data,'currentTaskCounts'))throw new Error('RunningHub account task count observation missing or unsuccessful');
  const count:unknown=payload.data.currentTaskCounts;
  if(typeof count==='number'){
    if(!countNumberToken||!/^(?:0|[1-9]\d*)$/.test(countNumberToken)||!Number.isSafeInteger(count)||count<0||Object.is(count,-0))throw new Error('RunningHub account task count number is invalid');return count;
  }
  if(typeof count==='string'&&/^(?:0|[1-9]\d*)$/.test(count)){
    const n=Number(count);if(Number.isSafeInteger(n)&&n>=0)return n;
  }
  throw new Error('RunningHub account task count must be a nonnegative safe integer or canonical decimal string');
}

export interface CreateTaskOptions {
  instanceType?: RunningHubCreateCostTier;
  workflowId?: string;
  nodeInfoList?: Array<{
    nodeId: string;
    fieldName: string;
    fieldValue: string | number;
  }>;
  /** The API's custom full workflow JSON ("ignores workflowId when given"). Admitted only as the compiled inline graph the caller vouches for (`context.inline`); a bare value is refused. */
  workflow?: Record<string, unknown> | string;
  addMetadata?: boolean;
}

export interface CreateTaskResult {
  taskId: string;
  netWssUrl?: string;
}

export interface QueryOutputsResult {
  code: number;
  msg: string;
  failure?: { node_id: string; node_name: string; exception_type: string; exception_message: string };
  data?: Array<{
    fileUrl: string;
    fileType?: string;
    nodeId?: string;
  }>;
}

export function runningHubFailureSummary(result: QueryOutputsResult) {
  const detail = `${result.failure?.exception_type ?? ''} ${result.failure?.exception_message ?? ''}`;
  if (/OutOfMemoryError|CUDA (?:error: )?out of memory|insufficient VRAM/i.test(detail)) return {
    code: 'TASK_NOT_RUNNABLE' as const, message: 'RunningHub 工作流失败：云端显存不足',
    fix: '稍后重试当前任务；反复出现时核对工作流资源配置，保留原任务和费用记录。',
  };
  if (/Found no NVIDIA driver|missing_node_type|Directory not found|custom node may not be installed/i.test(detail)) return {
    code: 'GRAPH_CONFLICT' as const, message: 'RunningHub 工作流失败：云端执行环境或依赖不完整',
    fix: '先修复云端GPU、扩展节点或输出目录配置，再执行原任务流程。',
  };
  if (/shapes cannot be multiplied|size mismatch|invalid literal for int\(\)/i.test(detail)) return {
    code: 'GRAPH_CONFLICT' as const, message: 'RunningHub 工作流失败：模型与输入参数不兼容',
    fix: '先核对失败节点的模型和输入类型，修复配置后再执行。',
  };
  return { code: 'TASK_NOT_RUNNABLE' as const, message: `RunningHub 工作流失败 [${result.code}] ${result.msg}`, fix: '查看原任务的失败节点和回执后处理。' };
}

export interface CancelTaskResult {
  code: number;
  msg: string;
}

export interface UploadResult {
  fileName: string;
  fileType?: string;
}

export type RunningHubWorkflowPrompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** Cloud tasks per RunningHub site (cn and international alike); the two sites never share slots. Over the account limit RunningHub answers 421 TASK_QUEUE_MAXED, which re-queues for free. */
export const RUNNINGHUB_SITE_CONCURRENCY = 10;

const siteCacheKeys = new WeakMap<typeof fetch, Map<string, object>>();

export class RunningHubClient {
  readonly baseUrl: string;
  readonly uploadBaseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;
  private readonly queryTimeoutMs: number;
  private readonly workflowRegistryFile?: string;
  private nodeCatalog?: Promise<Record<string, unknown>>;
  private readonly loraSignedUrls = new WeakMap<LoraUploadTarget, string>();
  private readonly loraPutAttempts = new WeakMap<LoraUploadTarget, number>();

  /**
   * One object per (transport, site): the key for caches of read-only site facts such as the node catalog. The Runtime builds a fresh client per call, so a cache
   * keyed by the client itself would never hit; clients of the same site over the same fetch share this key, test clients with their own fetch do not.
   */
  siteCacheKey(): object {
    let bySite = siteCacheKeys.get(this.fetchFn);
    if (!bySite) { bySite = new Map(); siteCacheKeys.set(this.fetchFn, bySite); }
    let key = bySite.get(this.baseUrl);
    if (!key) { key = {}; bySite.set(this.baseUrl, key); }
    return key;
  }

  constructor(options: RunningHubClientOptions = {}) {
    const regionalBase = options.region === "cn" ? "https://www.runninghub.cn" : "https://www.runninghub.ai";
    this.baseUrl = (options.baseUrl ?? regionalBase).replace(/\/+$/, "");
    // A provider task can only consume resources and workflow IDs from its own site.
    this.uploadBaseUrl = (options.uploadBaseUrl ?? this.baseUrl).replace(/\/+$/, "");
    if (options.region && new URL(this.uploadBaseUrl).origin !== new URL(this.baseUrl).origin) {
      throw new Error("RunningHub regional clients require task and upload endpoints on the same site");
    }
    const credentialName = options.region === "cn" ? "RUNNINGHUB_CN_API_KEY"
      : options.region === "international" ? "RUNNINGHUB_INTERNATIONAL_API_KEY" : "RUNNINGHUB_API_KEY";
    this.apiKey = options.apiKey ?? (typeof process !== "undefined" ? process.env?.[credentialName] : undefined);
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 30_000;
    this.workflowRegistryFile = options.workflowRegistryFile ?? process.env.ACP_RUNNINGHUB_REGISTRY_FILE;
    if (!Number.isInteger(this.queryTimeoutMs) || this.queryTimeoutMs < 1 || this.queryTimeoutMs > 30_000) throw new Error("RunningHub observation timeout must be 1..30000ms");
  }

  private resolveApiKey(explicitKey?: string): string {
    const key = explicitKey ?? this.apiKey;
    if (!key) {
      throw new Error("RunningHub API key is missing. Please provide apiKey or set RUNNINGHUB_API_KEY.");
    }
    return key;
  }

  /** Official /api/openapi/getLoraUploadUrl; usable exclusively by RHLoraLoader. */
  async getLoraUploadUrl(loraName: string, md5Hex: string): Promise<LoraUploadTarget> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(loraName) || loraName.includes("..") || !/^[a-f0-9]{32}$/.test(md5Hex)) {
      throw new Error("LoRA name must be a safe single filename and MD5 must be lowercase hex");
    }
    if (new URL(this.uploadBaseUrl).origin !== new URL(this.baseUrl).origin) throw new Error("LoRA API and task site must share one origin");
    const key = this.resolveApiKey();
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/api/openapi/getLoraUploadUrl`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ apiKey: key, loraName, md5Hex }), redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    } catch { throw new Error("LoRA upload address request failed; no file PUT was attempted"); }
    if (!response.ok) throw new Error(`LoRA upload address HTTP ${response.status}; no file PUT was attempted`);
    let payload: { code?: number; data?: { fileName?: string; url?: string } };
    try { payload = await response.json() as typeof payload; } catch { throw new Error("LoRA upload address response is invalid JSON"); }
    if (payload.code !== 0 && payload.code !== 200) throw new Error(`LoRA upload address API code ${Number(payload.code)}; no file PUT was attempted`);
    const fileName = payload.data?.fileName;
    if (!fileName || !/^[A-Za-z0-9_-]+\/[a-f0-9]{32}\.safetensors$/.test(fileName) || !fileName.endsWith(`/${md5Hex}.safetensors`)) {
      throw new Error("LoRA upload address returned an unsafe or MD5-mismatched fileName");
    }
    let signed: URL;
    try { signed = new URL(payload.data?.url ?? ""); } catch { throw new Error("LoRA upload address returned an invalid storage URL"); }
    const localTest = new URL(this.baseUrl).hostname === "127.0.0.1" && signed.hostname === "127.0.0.1";
    if ((!localTest && signed.protocol !== "https:") || (localTest && !["http:", "https:"].includes(signed.protocol))
      || signed.username || signed.password || signed.hash || decodeURIComponent(signed.pathname) !== `/${fileName}`) {
      throw new Error("LoRA upload storage URL failed protocol, path or credential validation");
    }
    const target: LoraUploadTarget = Object.freeze({ fileName, siteOrigin: new URL(this.baseUrl).origin, storageOrigin: signed.origin,
      storagePath: signed.pathname, md5Hex, loaderClass: "RHLoraLoader" as const });
    this.loraSignedUrls.set(target, signed.href);
    return target;
  }

  /** A single bounded readback. Unsupported GET authorization remains unverified. */
  async reconcileLoraUpload(target: LoraUploadTarget, expected: LoraFileIdentity): Promise<LoraUploadObservation> {
    validateLoraFileIdentity(expected);
    const url = this.loraSignedUrls.get(target);
    if (!url || target.siteOrigin !== new URL(this.baseUrl).origin || target.md5Hex !== expected.md5Hex) throw new Error("LoRA target is not owned by this site/client or MD5 differs");
    const result: LoraUploadObservation = { status: "submission_unknown", fileName: target.fileName, siteOrigin: target.siteOrigin,
      expected: { ...expected }, putAttempts: this.loraPutAttempts.get(target) ?? 0, loaderClass: "RHLoraLoader", workflowMappingVerified: false };
    try {
      const response = await this.fetchFn(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000) });
      result.readbackHttpStatus = response.status;
      if (!response.ok) return result;
      const length = response.headers.get("content-length");
      if (length !== null && Number(length) !== expected.sizeBytes) { result.status = "readback_mismatch"; await response.body?.cancel(); return result; }
      const sha = createHash("sha256"), md5 = createHash("md5"); let size = 0;
      if (!response.body) return result;
      const reader = response.body.getReader();
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.byteLength;
        if (size > expected.sizeBytes) { await reader.cancel(); result.status = "readback_mismatch"; return result; }
        sha.update(chunk.value); md5.update(chunk.value); }
      result.actual = { sha256: sha.digest("hex"), md5Hex: md5.digest("hex"), sizeBytes: size };
      result.status = result.actual.sha256 === expected.sha256 && result.actual.md5Hex === expected.md5Hex && size === expected.sizeBytes ? "verified" : "readback_mismatch";
      return result;
    } catch { return result; }
  }

  /** Never retries PUT. After an uncertain response, reconcile the same MD5 object. */
  async putLoraUpload(target: LoraUploadTarget, bytes: Uint8Array, expected: LoraFileIdentity): Promise<LoraUploadObservation> {
    validateLoraFileIdentity(expected);
    const actual = inspectLoraFile(bytes);
    if (actual.sha256 !== expected.sha256 || actual.md5Hex !== expected.md5Hex || actual.sizeBytes !== expected.sizeBytes) throw new Error("LoRA bytes do not match the approved SHA256/MD5/size");
    const url = this.loraSignedUrls.get(target);
    if (!url || target.siteOrigin !== new URL(this.baseUrl).origin || target.md5Hex !== expected.md5Hex) throw new Error("LoRA target is not owned by this site/client or MD5 differs");
    if (this.loraPutAttempts.has(target)) throw new Error("LoRA PUT already attempted; reconcile before considering another approved operation");
    this.loraPutAttempts.set(target, 1);
    let status: number | undefined;
    try { const response = await this.fetchFn(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" },
      body: bytes, redirect: "error", signal: AbortSignal.timeout(120_000) }); status = response.status; await response.body?.cancel(); }
    catch { /* Network errors may contain signed query credentials: retain no raw error. */ }
    const observation = await this.reconcileLoraUpload(target, expected);
    observation.putHttpStatus = status;
    if (observation.status === "submission_unknown" && status !== undefined && status >= 200 && status < 300) observation.status = "uploaded_unverified";
    return observation;
  }

  async accountStatus(apiKey?: string): Promise<AccountStatusResult> {
    const key = this.resolveApiKey(apiKey);
    const url = `${this.baseUrl}/uc/openapi/accountStatus`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Host": new URL(this.baseUrl).host,
      },
      body: JSON.stringify({ apikey: key }),
    });

    if (!res.ok) {
      throw new Error(`RunningHub accountStatus failed with HTTP ${res.status}: ${res.statusText}`);
    }

    const payload = (await res.json()) as {
      code: number;
      msg?: string;
      data?: {
        remainCoins?: number | string;
        remainMoney?: string;
        currentTaskCounts?: number;
        remainPoint?: number | string;
      };
    };

    if (payload.code !== 0 && payload.code !== 200) {
      throw new Error(`RunningHub accountStatus API error (${payload.code}): ${payload.msg ?? "unknown error"}`);
    }

    const data = payload.data ?? {};
    return {
      remainCoins: Number(data.remainCoins ?? 0),
      remainMoney: data.remainMoney ?? "0",
      currentTaskCounts: data.currentTaskCounts ?? 0,
      ...(data.remainPoint !== undefined && data.remainPoint !== null && Number.isFinite(Number(data.remainPoint)) ? { remainPoint: Number(data.remainPoint) } : {}),
    };
  }

  /** Read-only strict admission count. No absent-field fallback or implicit cast. */
  async accountTaskCount(apiKey?: string): Promise<number> {
    const key=this.resolveApiKey(apiKey),res=await this.fetchFn(`${this.baseUrl}/uc/openapi/accountStatus`,{
      method:'POST',headers:{'Content-Type':'application/json','Host':new URL(this.baseUrl).host},
      body:JSON.stringify({apikey:key}),signal:AbortSignal.timeout(this.queryTimeoutMs),redirect:'error',
    });
    if(!res.ok)throw new Error(`RunningHub strict account task count HTTP ${res.status}`);
    return parseRunningHubAccountTaskCount(new Uint8Array(await res.arrayBuffer()));
  }

  /** Read the API-format workflow to locate public generation controls before submitting a task. */
  async getWorkflowPrompt(workflowId: string): Promise<RunningHubWorkflowPrompt> {
    const key = this.resolveApiKey();
    const url = `${this.uploadBaseUrl}/api/openapi/getJsonApiFormat`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: key, workflowId }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`RunningHub workflow format failed with HTTP ${res.status}`);
    const payload = (await res.json()) as { code?: number; msg?: string; data?: { prompt?: string | RunningHubWorkflowPrompt } };
    if (payload.code !== 0 && payload.code !== 200) throw new Error(`RunningHub workflow format error (${payload.code}): ${payload.msg ?? "unknown error"}`);
    const raw = payload.data?.prompt;
    const prompt = typeof raw === "string" ? JSON.parse(raw) as RunningHubWorkflowPrompt : raw;
    if (!prompt || typeof prompt !== "object" || Array.isArray(prompt)) throw new Error("RunningHub workflow format did not contain a prompt graph");
    // A registered public workflow is pinned by the definition read back at registration: if it changed upstream, nothing that follows (upload, create) may run on it.
    enforceRegisteredDefinition(this.baseUrl, workflowId, prompt, this.workflowRegistryFile);
    return prompt;
  }

  assertWorkflowOwnership(opts: Pick<CreateTaskOptions, 'workflowId' | 'workflow'>, inline?: InlineAdmission): void {
    enforceProjectWorkflowOwnership(this.baseUrl, opts, this.workflowRegistryFile, inline);
  }

  /** Before any upload of a compiled inline submission: the registry allows it and lists this carrier on this site. */
  assertInlineSubmissionEnabled(carrierWorkflowId: string): void {
    enforceCompiledInlineEnabled(this.baseUrl, carrierWorkflowId, this.workflowRegistryFile);
  }

  /** Public schema presence is a preflight check, not proof that a worker can execute the model. */
  async missingWorkflowNodeTypes(prompt: RunningHubWorkflowPrompt): Promise<string[]> {
    const types = [...new Set(Object.values(prompt).map(node => node.class_type))];
    if (!types.length || types.length > 128 || types.some(type => typeof type !== 'string' || !type || type.length > 256)) throw new Error('Invalid workflow node types');
    const results = await Promise.all(types.map(async type => await this.getNodeDefinition(type) ? null : type));
    return results.filter((type): type is string => type !== null);
  }

  /** Returns public selectable resources; presence does not prove worker execution. */
  async getNodeDefinition(type: string): Promise<{ input: Record<string, unknown>; output: unknown[] } | null> {
      if (typeof type !== 'string' || !type || type.length > 256 || type === '.' || type === '..' || /[\x00-\x1f]/.test(type)) throw new Error('Invalid workflow node type');
      if (this.nodeCatalog) return this.catalogNodeDefinition(await this.nodeCatalog, type);
      const response = await this.fetchFn(`${this.uploadBaseUrl}/object_info/${encodeURIComponent(type)}`, { redirect: 'error', signal: AbortSignal.timeout(this.queryTimeoutMs) });
      if (response.status === 401) {
        await response.body?.cancel();
        // Share one same-site snapshot when individual schema routes require a web session.
        this.nodeCatalog ??= this.fetchFn(`${this.uploadBaseUrl}/object_info`, { redirect: 'error', signal: AbortSignal.timeout(this.queryTimeoutMs) })
          .then(async result => {
            const payload = await this.readNodeSchema(result, 64 * 1024 * 1024);
            const catalog = payload.nodes_info ?? payload;
            if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || !Object.keys(catalog).length
              || Object.values(catalog).some(value => !this.validNodeDefinition(value))) throw new Error('Invalid RunningHub node catalog schema');
            return catalog as Record<string, unknown>;
          });
        return this.catalogNodeDefinition(await this.nodeCatalog, type);
      }
      const payload = await this.readNodeSchema(response, 2 * 1024 * 1024);
      if (Object.keys(payload).length === 1 && payload.msg === `${type} does not exist`) return null;
      if (!Object.hasOwn(payload, type) || !this.validNodeDefinition(payload[type])) throw new Error('Invalid RunningHub node schema');
      return payload[type] as { input: Record<string, unknown>; output: unknown[] };
  }

  private validNodeDefinition(value: unknown): value is { input: Record<string, unknown>; output: unknown[] } {
      const definition = value as { input?: unknown; output?: unknown } | null;
      return !!definition && typeof definition === 'object' && !Array.isArray(definition)
        && !!definition.input && typeof definition.input === 'object' && !Array.isArray(definition.input) && Array.isArray(definition.output);
  }

  private catalogNodeDefinition(catalog: Record<string, unknown>, type: string): { input: Record<string, unknown>; output: unknown[] } | null {
      return Object.hasOwn(catalog, type) ? catalog[type] as { input: Record<string, unknown>; output: unknown[] } : null;
  }

  private async readNodeSchema(response: Response, maxBytes: number): Promise<Record<string, unknown>> {
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`RunningHub node schema observation unavailable (HTTP ${response.status})`);
      }
      const chunks: Uint8Array[] = []; let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          size += chunk.value.length;
          if (size > maxBytes) { await reader.cancel(); throw new Error('RunningHub node schema exceeds bound'); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Invalid RunningHub node schema'); }
      if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw new Error('Invalid RunningHub node schema');
      return payload;
  }

  async createTask(opts: CreateTaskOptions, context: RunningHubCreateContext = {}): Promise<CreateTaskResult> {
    const normalized=guardRunningHubCreateCost(opts,context);
    // The vouched SHA is checked against the string actually sent on every host (a fixture host included); the registry checks it again for the real sites.
    if (typeof normalized.workflow === 'string' && context.inline && createHash('sha256').update(normalized.workflow).digest('hex') !== context.inline.compiled_workflow_sha256)
      throw new RunningHubWorkflowOwnershipRejectedError('inline_graph', 'Inline workflow replacement refused: the workflow string is not the compiled graph the caller stated (SHA-256 mismatch).');
    this.assertWorkflowOwnership(normalized, context.inline);
    const key = this.resolveApiKey();
    const url = `${this.baseUrl}/task/openapi/create`;

    const body: Record<string, unknown> = {
      apiKey: key,
      ...normalized,
    };

    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) {
      throw new Error(`RunningHub createTask failed with HTTP ${res.status}: ${res.statusText}`);
    }

    const responseBytes = Buffer.from(await res.arrayBuffer());
    const payload = JSON.parse(responseBytes.toString("utf8")) as {
      code: number;
      msg?: string;
      data?: {
        taskId?: string;
        task_id?: string;
        netWssUrl?: string;
      };
    };

    if (payload.code !== 0 && payload.code !== 200) {
      if (payload.code === 421 && payload.msg === "TASK_QUEUE_MAXED") {
        let rejected: RunningHubQueueRejectedError | undefined;
        try { rejected = new RunningHubQueueRejectedError(res.status, responseBytes); } catch { /* An ambiguous envelope stays unknown. */ }
        if (rejected) throw rejected;
      }
      throw new Error(`RunningHub createTask API error (${payload.code}): ${payload.msg ?? "unknown error"}`);
    }

    const taskId = payload.data?.taskId ?? payload.data?.task_id;
    if (!taskId) {
      throw new Error("RunningHub createTask response did not contain a valid taskId");
    }

    return {
      taskId,
      netWssUrl: payload.data?.netWssUrl,
    };
  }

  async queryOutputs(taskId: string, onProgressAddress?: (address:string)=>void): Promise<QueryOutputsResult> {
    const key = this.resolveApiKey();
    const url = `${this.baseUrl}/task/openapi/outputs`;

    const signal = AbortSignal.timeout(this.queryTimeoutMs);
    let res: Response;
    let payload: { code: number; msg: string; data?: Array<{ fileUrl: string; fileType?: string; nodeId?: string }> | null };
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apiKey: key,
          taskId,
        }),
        signal,
      });

      if (!res.ok) {
        if ([408, 429, 500, 502, 503, 504].includes(res.status)) {
          await res.body?.cancel();
          throw new RunningHubObservationDeferredError("http", res.status);
        }
        throw new Error(`RunningHub queryOutputs failed with HTTP ${res.status}: ${res.statusText}`);
      }

      payload = await res.json() as typeof payload;
    } catch (error) {
      if (error instanceof RunningHubObservationDeferredError) throw error;
      if (error instanceof SyntaxError) throw error;
      if (signal.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError") throw new RunningHubObservationDeferredError("timeout");
      const cause = error instanceof Error ? (error as Error & { cause?: { code?: string } }).cause : undefined;
      if (cause?.code && observationNetworkCodes.has(cause.code)) throw new RunningHubObservationDeferredError("network");
      throw error;
    }
    // Observed provider running envelope. It carries a websocket address, not
    // output artifacts; do not connect, return, persist or log that address.
    const pending = payload as typeof payload & { errorMessages?: unknown };
    if (res.status === 200 && pending?.code === 804 && pending.msg === "APIKEY_TASK_IS_RUNNING" && pending.errorMessages == null &&
        Object.keys(pending).every(key => ["code", "msg", "data", "errorMessages"].includes(key)) &&
        pending.data && !Array.isArray(pending.data) && typeof pending.data === "object" &&
        Object.keys(pending.data).length === 1 && Object.hasOwn(pending.data, "netWssUrl")) {
      const value = (pending.data as { netWssUrl?: unknown }).netWssUrl;
      let valid = false;
      if (typeof value === "string" && value.trim()) {
        try { const address = new URL(value); valid = address.protocol === "wss:" && Boolean(address.hostname); } catch { /* Invalid pending shape stays rejected. */ }
      }
      if (valid) {
        // The short-lived address stays inside the trusted execution observer, never in a response or receipt.
        if(onProgressAddress) {try {onProgressAddress(String(value));}catch{/* Optional telemetry cannot change task outcome. */}}
        return { code: 804, msg: "APIKEY_TASK_IS_RUNNING", data: undefined };
      }
    }
    // A real terminal failure carries diagnostic data instead of an artifact
    // array. Preserve its terminal meaning; never interpret it as retryable.
    const failed = payload as unknown as { code: number; msg: string; errorMessages?: unknown; data?: { failedReason?: Record<string, unknown> } };
    if (res.status === 200 && failed?.code === 805 && failed.msg === "APIKEY_TASK_STATUS_ERROR" && failed.errorMessages == null &&
        Object.keys(failed).every(key => ["code", "msg", "data", "errorMessages"].includes(key)) &&
        failed.data && !Array.isArray(failed.data) && Object.keys(failed.data).length === 1 &&
        failed.data.failedReason && typeof failed.data.failedReason === "object" && !Array.isArray(failed.data.failedReason)) {
      const reason = failed.data.failedReason;
      const text = (value: unknown) => typeof value === "string" && value.length <= 4096;
      // 2026-10-19 cn validation failure (missing_node_type) carries no node_id/node_name, only traceback ["Node ID '#6'"]
      // plus current_inputs/current_outputs: still a terminal failure, never "envelope invalid" (that kept reconcile polling forever).
      const traced = typeof reason.traceback === "string" ? /Node ID '#?([A-Za-z0-9_:-]{1,64})'/u.exec(reason.traceback)?.[1] : undefined;
      if (text(reason.exception_type) && text(reason.exception_message) && ["node_id", "node_name"].every(key => reason[key] === undefined || text(reason[key]))) {
        const values = { node_id: reason.node_id ?? traced ?? "", node_name: reason.node_name ?? "", exception_type: reason.exception_type, exception_message: reason.exception_message };
        const safe = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, (value as string).replace(/https?:\/\/\S+/gu, "[url]").replace(/\b[a-fA-F0-9]{32,}\b/gu, "[redacted]")])) as NonNullable<QueryOutputsResult["failure"]>;
        return { code: 805, msg: failed.msg, failure: safe };
      }
    }
    if (!payload || !Number.isInteger(payload.code) || (payload.msg !== undefined && typeof payload.msg !== "string") ||
        (payload.data != null && !Array.isArray(payload.data))) throw new Error("RunningHub queryOutputs response envelope is invalid");

    return {
      code: payload.code,
      msg: payload.msg ?? "",
      data: payload.data ?? undefined,
    };
  }

  credentialFingerprint(): string {
    return createHash("sha256").update(this.resolveApiKey()).digest("hex");
  }

  async queryTaskDetailsV2(taskId: string): Promise<Record<string, unknown>> {
    if (!/^\d+$/.test(taskId)) throw new Error("Invalid RunningHub task ID");
    const res = await this.fetchFn(`${this.baseUrl}/openapi/v2/query`, {
      method: "POST", headers: { Authorization: `Bearer ${this.resolveApiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId }), signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`RunningHub task details failed with HTTP ${res.status}`);
    const payload = await res.json() as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid RunningHub V2 task details");
    if (typeof payload.status === "string" && payload.taskId !== taskId) throw new Error("RunningHub V2 task identity differs");
    const allowed = ["taskId", "status", "code", "msg", "errorCode", "errorMessage", "failedReason", "usage", "taskUsageList"];
    const redact = (value: unknown): unknown => {
      if (typeof value === "string") return value.replace(/https?:\/\/\S+/gu, "[url]").replace(/\b[a-fA-F0-9]{32,}\b/gu, "[redacted]").slice(0, 4096);
      if (Array.isArray(value)) return value.slice(0, 20).map(redact);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !/apiKey|token|secret|url|clientId/i.test(key)).map(([key, item]) => [key, redact(item)]));
      return value;
    };
    return Object.fromEntries(allowed.filter(key => Object.hasOwn(payload, key)).map(key => [key, redact(payload[key])]));
  }

  async queryTaskStatus(taskId: string): Promise<{ code: number; msg: string; data?: string }> {
    if (!/^\d+$/.test(taskId)) throw new Error("Invalid RunningHub task ID");
    const res = await this.fetchFn(`${this.baseUrl}/task/openapi/status`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: this.resolveApiKey(), taskId }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`RunningHub task status failed with HTTP ${res.status}`);
    const payload = await res.json() as { code?: unknown; msg?: unknown; data?: unknown };
    if (typeof payload.code !== "number" || typeof payload.msg !== "string" ||
      (payload.data != null && typeof payload.data !== "string")) throw new Error("Invalid RunningHub task status envelope");
    return { code: payload.code, msg: payload.msg, ...(typeof payload.data === "string" ? { data: payload.data } : {}) };
  }

  async cancelTask(taskId: string): Promise<CancelTaskResult> {
    const key = this.resolveApiKey();
    const url = `${this.baseUrl}/task/openapi/cancel`;

    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        apiKey: key,
        taskId,
      }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!res.ok) {
      throw new Error(`RunningHub cancelTask failed with HTTP ${res.status}: ${res.statusText}`);
    }

    const payload = (await res.json()) as {
      code: number;
      msg: string;
    };

    return {
      code: payload.code,
      msg: payload.msg,
    };
  }

  /** Download one node-addressed artifact from a completed generic workflow.
   * The GET is idempotent: large artifacts may set a longer per-attempt timeout and
   * retry network errors, timeouts and HTTP 5xx/429; other HTTP errors fail at once. */
  async downloadArtifact(file: { fileUrl: string; fileType?: string; nodeId?: string }, signal?: AbortSignal,
    options: { timeoutMs?: number; retries?: number } = {}): Promise<{ bytes: Uint8Array; mime: string }> {
    const timeoutMs = options.timeoutMs ?? 60_000, retries = options.retries ?? 0;
    let got: Uint8Array | undefined, response: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.fetchFn(file.fileUrl, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
        if (!response.ok) {
          const retryable = response.status >= 500 || response.status === 429;
          if (!retryable || attempt >= retries) throw Object.assign(new Error(`RunningHub artifact download failed with HTTP ${response.status}`), { final: true });
          throw new Error(`RunningHub artifact download HTTP ${response.status}`);
        }
        got = new Uint8Array(await response.arrayBuffer());
        break;
      } catch (error) {
        if ((error as { final?: boolean }).final || signal?.aborted || attempt >= retries) throw error;
        await new Promise(done => setTimeout(done, Math.min(30_000, 2_000 * 2 ** attempt)));
      }
    }
    const bytes = got!, res = response!;
    const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
    const ext = (file.fileType ?? new URL(file.fileUrl).pathname.split(".").at(-1) ?? "").toLowerCase();
    const known: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", mp4: "video/mp4", wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", txt: "text/plain", json: "application/json" };
    const header = res.headers.get("content-type")?.split(";")[0];
    const mime = bytes[0] === 137 && ascii(1, 4) === "PNG" ? "image/png"
      : bytes[0] === 255 && bytes[1] === 216 ? "image/jpeg"
      : ascii(4, 8) === "ftyp" ? "video/mp4"
      : ascii(0, 4) === "fLaC" ? "audio/flac"
      : ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE" ? "audio/wav"
      : ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP" ? "image/webp"
      : known[ext] ?? header ?? "application/octet-stream";
    if (!bytes.length) throw new Error("RunningHub artifact contained no bytes");
    return { bytes, mime };
  }

  async upload(fileBytes: Uint8Array, filename: string): Promise<UploadResult> {
    const key = this.resolveApiKey();
    const url = `${this.uploadBaseUrl}/openapi/v2/media/upload/binary`;

    try {
      const formData = new FormData();
      const blob = new Blob([fileBytes]);
      formData.append("file", blob, filename);

      const res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          Host: new URL(this.uploadBaseUrl).host,
        },
        body: formData,
        signal: AbortSignal.timeout(60_000),
      });

      if (!res.ok) {
        const details = (await res.text()).replaceAll(key, "[REDACTED]").slice(0, 300);
        throw new Error(`Upload failed with HTTP ${res.status}: ${details}`);
      }

      const payload = (await res.json()) as {
        code: number;
        msg?: string;
        message?: string;
        data?: { fileName?: string; type?: string; fileType?: string };
      };

      if (payload.code !== 0 && payload.code !== 200) {
        throw new Error(`RunningHub upload API error (${payload.code}): ${payload.message ?? payload.msg ?? "unknown error"}`);
      }
      const fileName = payload.data?.fileName;
      if (!fileName) {
        throw new Error(`Upload response missing fileName: ${payload.msg ?? "unknown error"}`);
      }
      return { fileName, fileType: payload.data?.fileType ?? payload.data?.type };
    } catch (err) { throw err; }
  }
}
