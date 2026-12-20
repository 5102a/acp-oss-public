import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";

export const MUSIC_PLAN_BUNDLE_MIME = "application/vnd.acp.yue2.plan+zip";
export const MUSIC_NATIVE_BUNDLE_MIME = "application/vnd.acp.yue2.native+zip";
export const NUMERIC_NPY_MIME = "application/x-npy";
function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "使用带逐项真实SHA的ACP原生计划包和数值NPY；禁止pickle与越界路径。", 422); }
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const safe = (name: string) => !!name && !/[\\:\x00-\x1f\x7f]/.test(name) && name.split("/").every(part => !!part && part !== "." && part !== ".." && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

/** NPY header is parsed as a limited dictionary, never eval/pickle. */
export function inspectNumericNpy(bytes: Uint8Array) {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < 10 || !file.subarray(0, 6).equals(Buffer.from([147,78,85,77,80,89])) || ![1,2,3].includes(file[6]!) || file[7] !== 0) fail("NPY 文件头不合法");
  const v1 = file[6] === 1, start = v1 ? 10 : 12;
  if (file.length < start) fail("NPY 文件头截断");
  const size = v1 ? file.readUInt16LE(8) : file.readUInt32LE(8);
  if (size < 2 || size > 65536 || start + size > file.length) fail("NPY 文件头长度不合法");
  const header = file.subarray(start, start + size).toString("utf8");
  const match = /^\{\s*['"]descr['"]\s*:\s*['"]([<>=|][biufc][124816]+)['"]\s*,\s*['"]fortran_order['"]\s*:\s*(True|False)\s*,\s*['"]shape['"]\s*:\s*\(([^()]*)\)\s*,?\s*\}\s*\n$/.exec(header);
  if (!match || match[2] !== "False") fail("NPY仅允许普通C布局数值dtype，禁止对象或pickle");
  const shapeText = match[3]!.trim();
  if (shapeText && !/^\d+(?:\s*,\s*\d+)*\s*,?$/.test(shapeText)) fail("NPY shape 不合法");
  const shape = shapeText ? shapeText.replace(/,\s*$/, "").split(",").map(value => Number(value.trim())) : [];
  if (shape.length > 16 || shape.some(value => !Number.isSafeInteger(value) || value < 0)) fail("NPY shape 超出安全范围");
  const itemSize = Number(match[1]!.slice(2));
  if (![1,2,4,8,16].includes(itemSize)) fail("NPY dtype 不支持");
  const count = shape.reduce((total, value) => total * BigInt(value), 1n);
  if (count * BigInt(itemSize) !== BigInt(file.length - start - size)) fail("NPY 数据长度与shape不符");
  return { dtype: match[1]!, shape, data_offset: start + size, fortran_order: false };
}

function crc32(bytes: Uint8Array) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let bit=0; bit<8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
export type MusicBundleInspection = { kind: "yue2-plan" | "yue2-native"; files: Record<string, { sha256: string; bytes: number }>; members: Map<string, Buffer>; manifest: Record<string, unknown> };
/** ACP emits ZIP_STORED only: no ZIP64, compression bombs, symlinks, descriptors or traversal. */
export function inspectMusicBundle(bytes: Uint8Array, expectedKind?: "yue2-plan" | "yue2-native"): MusicBundleInspection {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footer = zip.length - 22;
  if (footer < 0 || zip.readUInt32LE(footer) !== 0x06054b50 || zip.readUInt16LE(footer + 20) !== 0 || zip.readUInt16LE(footer + 4) !== 0 || zip.readUInt16LE(footer + 6) !== 0) fail("ACP ZIP文件尾不合法");
  const count = zip.readUInt16LE(footer + 10), directorySize = zip.readUInt32LE(footer + 12), directoryStart = zip.readUInt32LE(footer + 16);
  if (!count || count > 256 || count !== zip.readUInt16LE(footer + 8) || directoryStart + directorySize !== footer) fail("ACP ZIP目录不合法");
  let cursor = directoryStart, total = 0;
  const members = new Map<string, Buffer>(), records: Array<[number, number]> = [];
  for (let index=0; index<count; index++) {
    if (cursor + 46 > footer || zip.readUInt32LE(cursor) !== 0x02014b50) fail("ACP ZIP中央目录截断");
    const flags = zip.readUInt16LE(cursor+8), method = zip.readUInt16LE(cursor+10), crc = zip.readUInt32LE(cursor+16), packed = zip.readUInt32LE(cursor+20), size = zip.readUInt32LE(cursor+24), nameSize = zip.readUInt16LE(cursor+28), extra = zip.readUInt16LE(cursor+30), comment = zip.readUInt16LE(cursor+32), disk = zip.readUInt16LE(cursor+34), attr = zip.readUInt32LE(cursor+38), local = zip.readUInt32LE(cursor+42);
    if ((flags & ~0x0800) || method !== 0 || packed !== size || size > 268435456 || extra || comment || disk || ((attr >>> 16) & 0xf000) === 0xa000 || cursor+46+nameSize > footer) fail("ACP ZIP不支持压缩、加密、链接或扩展记录");
    const name = zip.toString("utf8", cursor+46, cursor+46+nameSize); cursor += 46 + nameSize;
    if (!safe(name) || members.has(name) || !/\.(json|jsonl|npy|abc|flac|wav|txt)$/i.test(name)) fail("ACP ZIP文件路径或扩展名不合法");
    if (local+30+nameSize+size > directoryStart || zip.readUInt32LE(local) !== 0x04034b50 || zip.readUInt16LE(local+6) !== flags || zip.readUInt16LE(local+8) !== method || zip.readUInt32LE(local+14) !== crc || zip.readUInt32LE(local+18) !== packed || zip.readUInt32LE(local+22) !== size || zip.readUInt16LE(local+26) !== nameSize || zip.readUInt16LE(local+28) !== 0 || zip.toString("utf8", local+30, local+30+nameSize) !== name) fail("ACP ZIP本地目录与中央目录不一致");
    const end = local+30+nameSize+size, body = zip.subarray(local+30+nameSize,end);
    if (crc32(body) !== crc) fail("ACP ZIP文件CRC不一致");
    if (/\.npy$/i.test(name)) inspectNumericNpy(body);
    if (/\.json$/i.test(name)) { try { JSON.parse(body.toString("utf8")); } catch { fail("ACP ZIP JSON损坏"); } }
    members.set(name,body); records.push([local,end]); total += size;
    if (total > 536870912) fail("ACP ZIP内容超过安全上限");
  }
  if (cursor !== footer) fail("ACP ZIP中央目录有额外数据");
  let offset=0; for (const [start,end] of records.sort((a,b)=>a[0]-b[0])) { if (start!==offset) fail("ACP ZIP文件重叠或含未声明数据"); offset=end; } if (offset!==directoryStart) fail("ACP ZIP数据布局不完整");
  const data = members.get("acp_bundle.json"); if (!data) fail("ACP ZIP缺少完整性清单");
  const manifest = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
  const kind = manifest.kind;
  if (manifest.schema !== 1 || !["yue2-plan","yue2-native"].includes(String(kind)) || (expectedKind && kind !== expectedKind) || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) fail("ACP ZIP完整性清单格式不合法");
  const files = manifest.files as Record<string, { sha256: string; bytes: number }>;
  if (Object.keys(files).length !== members.size - 1) fail("ACP ZIP清单文件数量不一致");
  for (const [name,record] of Object.entries(files)) { const body=members.get(name); if (name==="acp_bundle.json" || !body || !/^[a-f0-9]{64}$/.test(record?.sha256 ?? "") || record.bytes!==body.length || sha(body)!==record.sha256) fail("ACP ZIP文件SHA与清单不一致"); }
  if (kind === "yue2-plan") {
    if (!["plan.json","abc_tokens.npy","prefix.npy","plan_manifest.json","score.abc","models.json"].every(name=>members.has(name))) fail("计划包缺少不可变原生文件");
    const native = JSON.parse(members.get("plan_manifest.json")!.toString("utf8")) as Record<string,string>;
    for (const name of ["plan.json","abc_tokens.npy","prefix.npy","score.abc"]) if (native[name]!==sha(members.get(name)!)) fail("原生计划清单SHA不一致");
    if (Object.keys(native).some(name=>!["plan.json","abc_tokens.npy","prefix.npy","score.abc"].includes(name))) fail("原生计划清单含未知文件");
  }
  const result = { kind: kind as MusicBundleInspection["kind"], files, members, manifest };
  if (kind === "yue2-native") assertMusicWorkerProfileReceipt(result);
  return result;
}

/** Verify archived original sidecar bytes, never just a prompt/profile claim. */
export function assertMusicWorkerProfileReceipt(bundle: MusicBundleInspection, expectedProfile?: "e_only_worker_v1", expectedRequestId?: string): void {
  const names = ["receipt", "activation", "config", "job"].map(role => `worker_execution_profile_${role}.json`);
  const statusBytes = bundle.members.get("worker_status.json");
  const status = statusBytes ? JSON.parse(statusBytes.toString("utf8")) : {};
  const cert = status.execution_profile_receipt;
  if (!expectedProfile && !cert && !names.some(name => bundle.members.has(name))) return;
  if (bundle.kind !== "yue2-native" || !cert || !names.every(name => bundle.members.has(name))) fail("worker执行策略缺少实际完整回执");
  const [ownership, activation, config, job] = names.map(name => JSON.parse(bundle.members.get(name)!.toString("utf8")));
  const same = (a: unknown, b: unknown): boolean => {
    const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
    return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  };
  const time = (value: unknown): boolean => !!value && typeof value === "object" && typeof (value as Record<string, unknown>).filetime === "string" && /^\d{17,20}$/.test(String((value as Record<string, unknown>).filetime)) && typeof (value as Record<string, unknown>).utc === "string" && Number.isFinite(Date.parse(String((value as Record<string, unknown>).utc)));
  const pid = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) > 0;
  const profile = "e_only_worker_v1", schedule = ownership.execution_profile;
  const hashes = { receipt_sha256: sha(bundle.members.get(names[0]!)!), activation_sha256: sha(bundle.members.get(names[1]!)!), config_sha256: sha(bundle.members.get(names[2]!)!), job_sha256: sha(bundle.members.get(names[3]!)!) };
  const bound = { profile, config_sha256: hashes.config_sha256, job_sha256: hashes.job_sha256, request_sha256: config.request_sha256 };
  const provenance = bundle.manifest.provenance as Record<string, unknown> | undefined;
  const requestId = expectedRequestId ?? provenance?.request_id;
  if (cert.schema !== "acp-worker-execution-profile-receipt-v1" || cert.profile !== profile || (expectedProfile && cert.profile !== expectedProfile) || cert.status !== "observed" ||
      status.status !== "complete" || status.return_code !== 0 || job.id !== status.id || provenance?.worker_job_id !== job.id || job.execution_profile !== profile || (requestId && job.client_request_id !== requestId) ||
      config.schema !== "acp-worker-execution-profile-v1" || config.profile !== profile || config.job_id !== job.id || config.job_sha256 !== hashes.job_sha256 || !/^[a-f0-9]{64}$/.test(config.request_sha256 ?? "") ||
      typeof config.request_canonical_json !== "string" || sha(Buffer.from(config.request_canonical_json ?? "", "utf8")) !== config.request_sha256 || !same(JSON.parse(config.request_canonical_json), job.request) ||
      Object.keys(config).sort().join(",") !== "job_id,job_sha256,profile,request_canonical_json,request_sha256,schema" ||
      Object.entries(hashes).some(([key, value]) => cert[key] !== value) || cert.request_sha256 !== config.request_sha256 || !same(cert.ownership, ownership) || !same(cert.activation, activation) ||
      ownership.schema !== "acp-owned-hashseed-bootstrap-v1" || ownership.state !== "exited" || !same(ownership.profile_config, bound) || !same(activation.profile_config, bound) ||
      !pid(cert.bootstrap_pid) || !pid(cert.execution_pid) || cert.bootstrap_pid === cert.execution_pid || cert.bootstrap_pid !== status.worker_pid ||
      cert.bootstrap_pid !== ownership.bootstrap_pid || cert.execution_pid !== ownership.execution_pid || cert.execution_pid !== activation.execution_pid || activation.native_parent_pid !== cert.bootstrap_pid ||
      !time(cert.bootstrap_created) || !time(cert.execution_created) || !same(cert.bootstrap_created, status.worker_created) || !same(cert.bootstrap_created, ownership.bootstrap_created) || !same(cert.bootstrap_created, activation.native_parent_created) || !same(cert.execution_created, ownership.execution_created) || !same(cert.execution_created, activation.execution_created) ||
      cert.execution_exit_code !== 0 || cert.bootstrap_exit_code !== 0 || ownership.execution_exit_code !== 0 ||
      cert.native_parent_verified !== true || cert.native_job_membership !== true || cert.verified_before_resume !== true ||
      activation.native_parent_verified !== true || activation.native_job_membership !== true || activation.argv_verified !== true || activation.hash_randomization !== 0 ||
      ownership.atomic_job_assignment !== true || ownership.ownership_verified_before_resume !== true || ownership.kill_on_job_close !== true || ownership.job_handle_inherited !== false ||
      !schedule || schedule.profile !== profile || schedule.verified_before_resume !== true || !/^0x[1-9a-f][0-9a-f]*$/.test(cert.mask ?? "") ||
      cert.mask !== cert.readback_mask || cert.mask !== schedule.mask || cert.mask !== schedule.readback_mask || cert.mask !== activation.mask) fail("worker执行策略原始文件、任务归属或实际进程回执不一致");
}
