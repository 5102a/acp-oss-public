/** Derived master proof (music gate spec W0 §3.2). A derived master version V carries every asset of a native parent
 * version P plus a master M produced on-chain by the frozen Runtime post-production profile:
 * P.audio -> tool.audio.separate_stems -> tool.audio.mix_master(original_audio=P.audio) -> M -> tool.audio.listening_copy.
 * Every check reads persisted node runs, lineage, CAS bytes and graph revisions; tool reports are cross-checked but their
 * loudness numbers are never trusted (M's actual bytes are independently measured with FFmpeg). The parent must pass the EXISTING strong-source
 * proof unchanged (its own collectors and asset-count assertions); a master of a master is never accepted. */
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  MUSIC_POSTPRODUCTION_MASTER_DEFAULTS, MUSIC_POSTPRODUCTION_MIX_DEFAULTS, MUSIC_POSTPRODUCTION_STEM_DEFAULTS,
  NODE_DEFINITIONS, NativeAudioSource, PlatformError, type GraphNode, type LyricsDocument, type MaterialDescriptor, type SongFinalizationDerivation,
  type SongMaterialIdentity, type SongVersion,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { musicPostproductionConfig } from "../execution/music-postproduction-tools.ts";
import { measureMusicAudio, type MusicLoudness } from "../media/music-audio-postprocess.ts";
import { LISTENING_COPY_MAX_BYTES, LISTENING_COPY_MAX_DURATION_DELTA_SEC } from "../media/music-postproduction.ts";
import { SongService, canonicalSongJson } from "./song-service.ts";
import { resolveVersionStrongSourceAsync } from "./frozen-song-audio-proof.ts";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const execute = promisify(execFile);
function fail(message: string): never {
  throw new PlatformError("GRAPH_CONFLICT", message, "派生母带只接受同一首歌的原生父版本经 Runtime 冻结后期链（分轨→混音母带→试听副本）产生的母带；不补造 lineage、不放宽父版本强来源证明。", 409);
}

/** The frozen post-production profile a derived master must have used (Phase 1a defaults; no new numbers). */
export const DERIVED_MASTER_PROOF_CONFIG = Object.freeze({
  stem: MUSIC_POSTPRODUCTION_STEM_DEFAULTS, mix: MUSIC_POSTPRODUCTION_MIX_DEFAULTS, master: MUSIC_POSTPRODUCTION_MASTER_DEFAULTS,
});
/** derivation.proof_config_sha256: sha256 of the canonical (key-sorted) JSON of {stem, mix, master}. */
export function derivedMasterProofConfigSha256(): string { return sha256(canonicalSongJson(DERIVED_MASTER_PROOF_CONFIG)); }
/** Finalize-time re-measurement rule for M (integrated loudness and true peak of the actual bytes). */
export const DERIVED_MASTER_LOUDNESS_RULE = Object.freeze({ integrated_lufs: -16, tolerance_lu: 0.5, max_true_peak_dbtp: -1.5 });

/** Spec W0 §3.2 condition 5 on an independent FFmpeg measurement (the tool report's numbers are never used). */
export function assertDerivedMasterLoudness(measured: { integrated_lufs: number; true_peak_dbtp: number }): void {
  if (!Number.isFinite(measured.integrated_lufs) || !Number.isFinite(measured.true_peak_dbtp) ||
    Math.abs(measured.integrated_lufs - DERIVED_MASTER_LOUDNESS_RULE.integrated_lufs) > DERIVED_MASTER_LOUDNESS_RULE.tolerance_lu || measured.true_peak_dbtp > DERIVED_MASTER_LOUDNESS_RULE.max_true_peak_dbtp)
    fail(`母带重测响度 ${measured.integrated_lufs} LUFS / 真峰 ${measured.true_peak_dbtp} dBTP 超出 −16±0.5 LUFS、真峰 ≤ −1.5 dBTP`);
}

type RunRow = { node_run_id: string; project_id: string; node_id: string; graph_revision: number; status: string; inputs_json: string; outputs_json: string };
type ToolType = "tool.audio.separate_stems" | "tool.audio.mix_master" | "tool.audio.listening_copy";

function json(value: unknown, what: string): any {
  try { return JSON.parse(String(value)); } catch { return fail(`${what} JSON 已损坏`); }
}
function runRow(runtime: RuntimeService, runId: string): RunRow {
  const row = runtime.getStore().db.prepare("SELECT node_run_id,project_id,node_id,graph_revision,status,inputs_json,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(runId) as RunRow | undefined;
  return row ?? fail(`派生链节点运行 ${runId} 不存在`);
}
/** The node exactly as it was in the run's own graph revision (params are read from there, never from the live graph). */
function runNode(runtime: RuntimeService, row: RunRow): GraphNode | null {
  const revision = runtime.getStore().getGraphRevision(row.project_id, row.graph_revision);
  if (!revision) return null;
  let graph: { nodes?: GraphNode[] };
  try { graph = JSON.parse(revision.graph_json); } catch { return null; }
  return graph.nodes?.find(node => node.id === row.node_id) ?? null;
}
function runType(runtime: RuntimeService, row: RunRow): string | null {
  const node = runNode(runtime, row);
  return node ? String(node.params.type_id ?? "") : null;
}
function lineages(runtime: RuntimeService, materialId: string) {
  return runtime.getStore().db.prepare("SELECT produced_by,input_bindings,derived_from FROM material_lineages WHERE material_id=? ORDER BY lineage_id").all(materialId) as Array<{ produced_by: string | null; input_bindings: string; derived_from: string }>;
}
/** Material descriptor + actual CAS bytes, both bound to the expected identity and project. */
function verified(runtime: RuntimeService, project: string, ref: SongMaterialIdentity, what: string) {
  let material: MaterialDescriptor, content: ReturnType<RuntimeService["readMaterialV2Bytes"]>;
  try { material = runtime.getMaterialV2(ref.material_id); content = runtime.readMaterialV2Bytes(ref.material_id); }
  catch { return fail(`${what} 素材或字节不可读取`); }
  if ((material.project_id !== null && material.project_id !== project) || material.sha256 !== ref.sha256 || material.size_bytes !== content.bytes.length || sha256(content.bytes) !== ref.sha256)
    fail(`${what} 的素材身份、项目、SHA 或实际字节不一致`);
  return { material, ...content };
}
function identity(runtime: RuntimeService, materialId: unknown, what: string): SongMaterialIdentity {
  if (typeof materialId !== "string" || !materialId) return fail(`${what} 缺少素材 ID`);
  try { return { material_id: materialId, sha256: runtime.getMaterialV2(materialId).sha256 }; }
  catch { return fail(`${what} 素材不存在`); }
}
const sameIds = (a: unknown, b: Record<string, string>) => !!a && typeof a === "object" && !Array.isArray(a) && isDeepStrictEqual(a, b);
const sameSet = (a: unknown, b: string[]) => Array.isArray(a) && isDeepStrictEqual([...a].map(String).sort(), [...b].sort());
const sameRef = (a: SongMaterialIdentity | undefined | null, b: SongMaterialIdentity) => !!a && a.material_id === b.material_id && a.sha256 === b.sha256;

/** One succeeded run of `type` in `project`, read from its own graph revision. */
function toolRun(runtime: RuntimeService, project: string, runId: string, type: ToolType, what: string) {
  const row = runRow(runtime, runId);
  if (row.status !== "succeeded" || row.project_id !== project) fail(`${what} 不是同项目已成功提交输出的节点运行`);
  const node = runNode(runtime, row);
  if (!node || String(node.params.type_id ?? "") !== type) fail(`${what} 不是 ${type} 节点运行`);
  return { row, node: node!, inputs: json(row.inputs_json, `${what} 输入`) as Record<string, string>, outputs: json(row.outputs_json, `${what} 输出`) as Record<string, string> };
}
/** A run output: exactly one lineage row produced by that run with the run's own input bindings, and run-stamped metadata. */
function runOutput(runtime: RuntimeService, project: string, run: ReturnType<typeof toolRun>, port: string, what: string) {
  const ref = identity(runtime, run.outputs[port], what), content = verified(runtime, project, ref, what), rows = lineages(runtime, ref.material_id);
  if (rows.length !== 1 || rows[0]!.produced_by !== run.row.node_run_id) fail(`${what} 没有唯一且属于该节点运行的 lineage`);
  if (!sameIds(json(rows[0]!.input_bindings, `${what} lineage 输入`), run.inputs) || !sameSet(json(rows[0]!.derived_from, `${what} lineage 来源`), Object.values(run.inputs)))
    fail(`${what} 的 lineage 输入与节点运行记录不一致`);
  const meta = content.material.metadata_json;
  if (meta.node_run_id !== run.row.node_run_id || meta.output_port !== port || meta.type_id !== String(run.node.params.type_id))
    fail(`${what} 素材登记的节点运行、端口或类型与运行记录不一致`);
  return { ref, ...content };
}
/** Port labels used in failure messages only (the port SET itself always comes from the frozen contract below). */
const OUTPUT_LABELS: Record<ToolType, Record<string, string>> = {
  "tool.audio.separate_stems": { vocal: "人声分轨", instrumental: "伴奏分轨", report: "分轨报告" },
  "tool.audio.mix_master": { master: "母带", mix: "混音", mix_float: "浮点混音", report: "混音母带报告" },
  "tool.audio.listening_copy": { audio: "试听副本" },
};
/** ALL declared outputs of a frozen tool contract. NODE_DEFINITIONS is the single source: no port list is hard-coded here. */
function declaredOutputPorts(type: ToolType): string[] { return NODE_DEFINITIONS[type].outputs.map(output => output.port); }
/** Every declared output of one succeeded tool run is verified, not only the ones the proof happens to consume: the run
 * recorded exactly the declared ports (no missing, no undeclared extra), no two ports share a material, and each output passes
 * runOutput (committed descriptor, registered SHA = ACTUAL bytes, exactly one lineage row produced by that run with the run's own
 * input bindings, run-stamped metadata). */
function allRunOutputs(runtime: RuntimeService, project: string, run: ReturnType<typeof toolRun>, type: ToolType) {
  const declared = declaredOutputPorts(type);
  if (!isDeepStrictEqual(Object.keys(run.outputs).sort(), [...declared].sort()))
    fail(`${type} 运行记录的输出端口 [${Object.keys(run.outputs).sort().join(",")}] 与冻结工具契约声明的 [${[...declared].sort().join(",")}] 不一致`);
  if (new Set(Object.values(run.outputs)).size !== declared.length) fail(`${type} 运行的不同输出端口指向了同一素材`);
  const verifiedOutputs: Record<string, ReturnType<typeof runOutput>> = {};
  for (const port of declared) verifiedOutputs[port] = runOutput(runtime, project, run, port, OUTPUT_LABELS[type][port] ?? `${type} 输出 ${port}`);
  return verifiedOutputs;
}
function canonicalEqual(a: unknown, b: unknown) { return canonicalSongJson(a) === canonicalSongJson(b); }
function effectiveParams(type: "tool.audio.separate_stems" | "tool.audio.mix_master", node: GraphNode) {
  try { return musicPostproductionConfig(type, node); } catch { return fail(`${type} 节点参数无法按契约解析`); }
}

/** Exactly one succeeded GraphJob whose only run is `runId`. */
function soleJob(runtime: RuntimeService, project: string, runId: string): string | null {
  const jobs = (runtime.getStore().db.prepare("SELECT job_id,status,run_ids_json FROM graph_jobs WHERE project_id=?").all(project) as Array<{ job_id: string; status: string; run_ids_json: string }>)
    .filter(job => { try { const ids = JSON.parse(job.run_ids_json); return Array.isArray(ids) && ids.length === 1 && ids[0] === runId; } catch { return false; } });
  return jobs.length === 1 && jobs[0]!.status === "succeeded" ? jobs[0]!.job_id : null;
}

/** True when the job's only run is a tool.audio.mix_master run (the derived master's report/review job). Never throws. */
export function isDerivedMasterJob(runtime: RuntimeService, jobId: string): boolean {
  try {
    const job = runtime.getStore().db.prepare("SELECT run_ids_json FROM graph_jobs WHERE job_id=?").get(jobId) as { run_ids_json: string } | undefined;
    const ids = job ? JSON.parse(job.run_ids_json) : null;
    if (!Array.isArray(ids) || ids.length !== 1) return false;
    const row = runtime.getStore().db.prepare("SELECT node_run_id,project_id,node_id,graph_revision,status,inputs_json,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(ids[0]) as RunRow | undefined;
    return !!row && runType(runtime, row) === "tool.audio.mix_master";
  } catch { return false; }
}

async function withTempFile<T>(bytes: Buffer, name: string, work: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "acp-derived-master-"));
  try { const path = join(dir, name); await writeFile(path, bytes, { flag: "wx" }); return await work(path); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
type MeterCache = { results: Map<string, Promise<Readonly<MusicLoudness>>>; warming: Set<string>; queue: Promise<void> };
const meters = new WeakMap<RuntimeService, MeterCache>();
function meterCache(runtime: RuntimeService): MeterCache {
  let cache = meters.get(runtime);
  if (!cache) { cache = { results: new Map(), warming: new Set(), queue: Promise.resolve() }; meters.set(runtime, cache); }
  return cache;
}
const meterKey = (hash: string) => `${derivedMasterProofConfigSha256()}:${hash}`;

/** Only the independent FFmpeg calculation is reusable; source proof, actual CAS hashes and the transaction closure are always rechecked. */
export function measureDerivedMasterLoudness(runtime: RuntimeService, bytes: Buffer): Promise<Readonly<MusicLoudness>> {
  const cache = meterCache(runtime), key = meterKey(sha256(bytes)), known = cache.results.get(key);
  if (known) return known;
  const snapshot = Buffer.from(bytes);
  const measured: Promise<Readonly<MusicLoudness>> = withTempFile(snapshot, 'master.wav', path => measureMusicAudio(path, { integrated_lufs: -16, true_peak_dbtp: -1.5, loudness_range_lu: 11 }))
    .then(result => Object.freeze(result)).catch(error => { if (cache.results.get(key) === measured) cache.results.delete(key); throw error; });
  cache.results.set(key, measured);
  if (cache.results.size > 8) cache.results.delete(cache.results.keys().next().value!);
  return measured;
}

/** Read-only preparation while the user listens; it does not approve a version or trust a stored meter report. */
export function warmDerivedMasterLoudness(runtime: RuntimeService, projectId: string, candidate: SongMaterialIdentity): void {
  const cache = meterCache(runtime), key = meterKey(candidate.sha256);
  if (cache.results.has(key) || cache.warming.has(key)) return;
  cache.warming.add(key);
  cache.queue = cache.queue.then(() => new Promise<void>(done => setImmediate(done))).then(async () => {
    const material = verified(runtime, projectId, candidate, '母带预先测量');
    await measureDerivedMasterLoudness(runtime, material.bytes);
  }).catch(() => {}).finally(() => { cache.warming.delete(key); });
}
/** Full decode of the first audio stream at its own rate (mono s16le); frames / rate is the measured duration. */
async function decodedDurationSec(path: string): Promise<number> {
  let rate: number;
  try {
    const { stdout } = await execute("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate", "-of", "json", path], { windowsHide: true, timeout: 30_000, encoding: "utf8" });
    rate = Number((JSON.parse(stdout) as { streams?: Array<{ sample_rate?: string }> }).streams?.[0]?.sample_rate);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 ffprobe，无法核验试听副本时长", "安装 FFmpeg 后重试定稿。", 503);
    return fail("派生链音频无法探测采样率");
  }
  if (!Number.isInteger(rate) || rate <= 0) fail("派生链音频采样率无效");
  const bytes = await new Promise<number>((done, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-c:a", "pcm_s16le", "-f", "s16le", "-"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let count = 0; const timer = setTimeout(() => child.kill(), 300_000);
    child.stdout.on("data", (chunk: Buffer) => { count += chunk.length; });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => { clearTimeout(timer); if (code === 0 && count % 2 === 0) done(count / 2); else reject(new Error("decode_failed")); });
  }).catch(error => {
    if ((error as { code?: string }).code === "ENOENT") throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 FFmpeg，无法核验试听副本时长", "安装 FFmpeg 后重试定稿。", 503);
    return fail("派生链音频无法完整解码");
  });
  return bytes / rate;
}

export interface DerivedMasterProof {
  version: SongVersion; parent: SongVersion;
  parent_job_id: string; parent_source_kind: string; request_lyrics: LyricsDocument | null;
  source_audio: SongMaterialIdentity; master: SongMaterialIdentity; master_material: MaterialDescriptor;
  separate_stems: { node_run_id: string; vocal: SongMaterialIdentity; instrumental: SongMaterialIdentity; report: SongMaterialIdentity };
  mix_master: { job_id: string; node_run_id: string; report: SongMaterialIdentity };
  listening_copy: { node_run_id: string; audio: SongMaterialIdentity; material: MaterialDescriptor; bytes: Buffer; mime: string; duration_delta_sec: number };
  loudness: { integrated_lufs: number; true_peak_dbtp: number };
  proof_config_sha256: string; derivation: SongFinalizationDerivation;
}

/** Spec W0 §3.2 conditions 1–6 for candidate master M of version V. Async: the parent's collectors and ffmpeg run here. */
export async function resolveDerivedMasterProof(runtime: RuntimeService, frozen: SongVersion, candidate: SongMaterialIdentity): Promise<DerivedMasterProof> {
  const songs = new SongService(runtime), version = songs.getVersion(frozen.song_id, frozen.version_id), db = runtime.getStore().db;
  if (snapshotHash(version) !== snapshotHash(frozen)) fail("派生母带版本快照在核验期间变化");
  const masterAsset = version.assets.find(asset => asset.role === "master" && sameRef(asset, candidate));
  if (!masterAsset) fail("母带候选不是该版本的 master 资产");
  // 1. Same song, same project, native parent (never a master of a master).
  if (!version.parent_version_id) fail("派生母带版本缺少父原生版本 parent_version_id");
  const parentRow = db.prepare("SELECT song_id,project_id FROM song_versions WHERE version_id=?").get(version.parent_version_id) as { song_id: string; project_id: string } | undefined;
  if (!parentRow || parentRow.song_id !== version.song_id || parentRow.project_id !== version.project_id) fail("派生母带的父版本不属于同一首歌和同一项目");
  const parent = songs.getVersion(version.song_id, version.parent_version_id!);
  if (parent.assets.some(asset => asset.role === "master")) fail("不允许母带的母带：父版本必须是原生版本，不能带 master");
  const parentProof = await resolveVersionStrongSourceAsync(runtime, parent);
  // 2. V ⊇ P (material_id, sha256, role, label), identical lyrics and usage; no extra source audio.
  for (const asset of parent.assets)
    if (!version.assets.some(item => item.material_id === asset.material_id && item.sha256 === asset.sha256 && item.role === asset.role && item.label === asset.label))
      fail("派生母带版本没有完整包含父原生版本的全部资产");
  const sourceRoles = (v: SongVersion) => v.assets.filter(asset => asset.role === "audio" || asset.role === "original_audio").map(asset => `${asset.role}:${asset.label}:${asset.material_id}:${asset.sha256}`).sort();
  if (!isDeepStrictEqual(sourceRoles(version), sourceRoles(parent))) fail("派生母带版本不能新增或替换原音资产");
  if (snapshotHash(version.lyrics) !== snapshotHash(parent.lyrics)) fail("派生母带版本歌词与父原生版本不一致");
  if (snapshotHash(version.usage) !== snapshotHash(parent.usage)) fail("派生母带版本用途与父原生版本不一致");
  const sourceAudio = parentProof.audio, project = version.project_id;
  if (!parent.assets.some(asset => asset.role === "audio" && sameRef(asset, sourceAudio))) fail("父原生证明的音频不是父版本 audio 资产");
  verified(runtime, project, sourceAudio, "父原生音频");
  // 3. M: unique lineage from one succeeded mix_master run with original_audio = P.audio, stems from one separate_stems run of P.audio.
  const master = verified(runtime, project, candidate, "母带");
  const masterLineage = lineages(runtime, candidate.material_id);
  if (masterLineage.length !== 1 || typeof masterLineage[0]!.produced_by !== "string") fail("母带没有唯一的 lineage");
  const mix = toolRun(runtime, project, masterLineage[0]!.produced_by!, "tool.audio.mix_master", "母带的混音母带运行");
  if (mix.outputs.master !== candidate.material_id) fail("混音母带运行的 master 输出不是该母带");
  if (!isDeepStrictEqual(Object.keys(mix.inputs).sort(), ["instrumental", "original_audio", "vocal"]) || mix.inputs.original_audio !== sourceAudio.material_id)
    fail("混音母带运行的 original_audio 不是父原生版本音频");
  const mixOutputs = allRunOutputs(runtime, project, mix, "tool.audio.mix_master");
  const mixJob = soleJob(runtime, project, mix.row.node_run_id);
  if (!mixJob) fail("混音母带运行没有唯一的成功 GraphJob");
  const vocal = verified(runtime, project, identity(runtime, mix.inputs.vocal, "人声分轨"), "人声分轨");
  const instrumental = verified(runtime, project, identity(runtime, mix.inputs.instrumental, "伴奏分轨"), "伴奏分轨");
  const stemLineages = [lineages(runtime, vocal.material.material_id), lineages(runtime, instrumental.material.material_id)];
  if (stemLineages.some(rows => rows.length !== 1 || typeof rows[0]!.produced_by !== "string") || stemLineages[0]![0]!.produced_by !== stemLineages[1]![0]!.produced_by)
    fail("人声与伴奏不是同一次分轨运行的唯一产物");
  const stems = toolRun(runtime, project, stemLineages[0]![0]!.produced_by!, "tool.audio.separate_stems", "分轨运行");
  if (!sameIds(stems.inputs, { audio: sourceAudio.material_id })) fail("分轨运行的输入不是父原生版本音频");
  if (stems.outputs.vocal !== vocal.material.material_id || stems.outputs.instrumental !== instrumental.material.material_id) fail("混音母带的分轨输入不是分轨运行的输出");
  const stemsOutputs = allRunOutputs(runtime, project, stems, "tool.audio.separate_stems");
  const vocalRef = stemsOutputs.vocal!.ref, instrumentalRef = stemsOutputs.instrumental!.ref;
  // Tool reports: same run, same inputs/outputs, frozen effective params (cross-check only).
  const mixReport = mixOutputs.report!, stemsReport = stemsOutputs.report!;
  const mixData = json(mixReport.bytes.toString("utf8"), "混音母带报告"), stemsData = json(stemsReport.bytes.toString("utf8"), "分轨报告");
  if (mixData?.schema !== "acp-tool-audio-mix-master-report-v1" || !canonicalEqual(mixData.inputs, { original_audio: sourceAudio, vocal: vocalRef, instrumental: instrumentalRef }) || mixData.outputs?.master?.sha256 !== candidate.sha256)
    fail("混音母带报告的输入输出与运行记录不一致");
  if (stemsData?.schema !== "acp-tool-audio-separate-stems-report-v1" || !canonicalEqual(stemsData.source, sourceAudio) || stemsData.outputs?.vocal?.sha256 !== vocalRef.sha256 || stemsData.outputs?.instrumental?.sha256 !== instrumentalRef.sha256)
    fail("分轨报告的输入输出与运行记录不一致");
  // Every declared non-report output of each run is also named, with the same SHA, by that run's own report.
  for (const [type, data, outputs] of [["tool.audio.mix_master", mixData, mixOutputs], ["tool.audio.separate_stems", stemsData, stemsOutputs]] as const)
    for (const port of declaredOutputPorts(type).filter(item => item !== "report"))
      if (data.outputs?.[port]?.sha256 !== outputs[port]!.ref.sha256) fail(`${OUTPUT_LABELS[type][port]}的 SHA 与该运行报告记录的输出不一致`);
  // V's own (non-inherited) chain assets must BE those verified run outputs: a mix/mix_float/stem/report asset that merely
  // carries the right label but another material is not part of the proof.
  const inherited = (asset: SongVersion["assets"][number]) => parent.assets.some(item => item.material_id === asset.material_id && item.sha256 === asset.sha256 && item.role === asset.role && item.label === asset.label);
  const chainSlots: Array<{ role: string; label: string; ref: SongMaterialIdentity }> = [
    { role: "master", label: "master", ref: candidate },
    ...declaredOutputPorts("tool.audio.separate_stems").filter(port => port !== "report").map(port => ({ role: "stem", label: port, ref: stemsOutputs[port]!.ref })),
    ...declaredOutputPorts("tool.audio.mix_master").filter(port => port !== "report" && port !== "master").map(port => ({ role: "stem", label: port, ref: mixOutputs[port]!.ref })),
    { role: "qc_report", label: "stems_report", ref: stemsReport.ref }, { role: "qc_report", label: "mix_master_report", ref: mixReport.ref },
  ];
  for (const asset of version.assets.filter(item => !inherited(item))) {
    for (const slot of chainSlots)
      if (slot.role === asset.role && slot.label === asset.label && !sameRef(asset, slot.ref)) fail(`派生母带版本的 ${asset.role}/${asset.label} 资产不是后期链运行实际产出的 ${slot.label}`);
  }
  // 4. Params: the run's own graph-revision node and the tool report both equal the frozen profile.
  const config = DERIVED_MASTER_PROOF_CONFIG;
  if (!canonicalEqual(effectiveParams("tool.audio.separate_stems", stems.node), config.stem) || !canonicalEqual(stemsData.effective_params, { device: "cpu", ...config.stem }))
    fail("分轨运行参数不是冻结后期配置");
  if (!canonicalEqual(effectiveParams("tool.audio.mix_master", mix.node), { mix: config.mix, master: config.master }) || !canonicalEqual(mixData.effective_params, { mix: config.mix, master: config.master }))
    fail("混音母带运行参数不是冻结后期配置");
  // 5. Independent FFmpeg measurement of M's current verified bytes (identical bytes/config may have been measured during listening).
  const masterDuration = await withTempFile(master.bytes, "master.wav", async path => {
    let measured: Awaited<ReturnType<typeof measureDerivedMasterLoudness>>;
    try { measured = await measureDerivedMasterLoudness(runtime, master.bytes); }
    catch (error) {
      if ((error as { code?: string }).code === "ENOENT") throw new PlatformError("ADAPTER_UNAVAILABLE", "缺少本地 FFmpeg，无法重测母带响度", "安装 FFmpeg 后重试定稿。", 503);
      return fail("母带无法完成响度重测");
    }
    assertDerivedMasterLoudness(measured);
    return { duration: await decodedDurationSec(path), loudness: { integrated_lufs: measured.integrated_lufs, true_peak_dbtp: measured.true_peak_dbtp } };
  });
  // 6. M's unique listening copy: one succeeded listening_copy run whose input is M, full duration within 50 ms.
  const copyRuns = (db.prepare("SELECT node_run_id,project_id,node_id,graph_revision,status,inputs_json,outputs_json FROM graph_node_runs WHERE project_id=? AND status='succeeded' AND inputs_json LIKE ? ORDER BY rowid")
    .all(project, `%${candidate.material_id}%`) as RunRow[])
    .filter(row => { try { return sameIds(JSON.parse(row.inputs_json), { audio: candidate.material_id }) && runType(runtime, row) === "tool.audio.listening_copy"; } catch { return false; } });
  if (copyRuns.length !== 1) fail(copyRuns.length ? "母带有多个试听副本，观察音频不唯一" : "母带没有 Runtime 试听副本");
  const copyRun = toolRun(runtime, project, copyRuns[0]!.node_run_id, "tool.audio.listening_copy", "试听副本运行");
  const copy = allRunOutputs(runtime, project, copyRun, "tool.audio.listening_copy").audio!, copyMeta = copy.material.metadata_json;
  if (copy.material.type_id !== "audio" || copy.material.mime_type !== "audio/flac" || copy.bytes.length > LISTENING_COPY_MAX_BYTES || copyMeta.source_material_id !== candidate.material_id ||
    copyMeta.source_sha256 !== candidate.sha256 || copyMeta.output_sha256 !== copy.ref.sha256 || copyMeta.truncated !== false || copyMeta.duration_check_passed !== true)
    fail("试听副本的格式、来源或登记的完整性核验不符");
  const copyDuration = await withTempFile(copy.bytes, "listening-copy.flac", decodedDurationSec);
  const delta = Math.abs(copyDuration - masterDuration.duration);
  if (!Number.isFinite(delta) || delta > LISTENING_COPY_MAX_DURATION_DELTA_SEC + 1e-9) fail(`试听副本时长与母带相差 ${delta.toFixed(3)} 秒，超过 ${LISTENING_COPY_MAX_DURATION_DELTA_SEC} 秒（疑似截断）`);
  const proofConfig = derivedMasterProofConfigSha256();
  return {
    version, parent, parent_job_id: parentProof.job_id, parent_source_kind: parentProof.source.kind, request_lyrics: parentProof.request_lyrics,
    source_audio: sourceAudio, master: candidate, master_material: master.material,
    separate_stems: { node_run_id: stems.row.node_run_id, vocal: vocalRef, instrumental: instrumentalRef, report: stemsReport.ref },
    mix_master: { job_id: mixJob!, node_run_id: mix.row.node_run_id, report: mixReport.ref },
    listening_copy: { node_run_id: copyRun.row.node_run_id, audio: copy.ref, material: copy.material, bytes: copy.bytes, mime: copy.mime, duration_delta_sec: delta },
    loudness: masterDuration.loudness, proof_config_sha256: proofConfig,
    derivation: { parent_version_id: parent.version_id, source_audio: sourceAudio, proof_config_sha256: proofConfig },
  };
}

/** Review/report resolver for a derived master job (the mix_master GraphJob): report audio = M, observed bytes = M's listening copy.
 * Same shape as resolveFrozenSongAudioProofAsync so native-audio-review and lyrics-fidelity reuse their checks. */
export async function resolveDerivedMasterJobProof(runtime: RuntimeService, songId: string, versionId: string, jobId: string, options: { productionPlanId?: string | null; requireNativeSource?: boolean } = {}) {
  if (options.productionPlanId !== undefined && options.productionPlanId !== null) fail("派生母带复核只能使用 null Plan");
  const version = new SongService(runtime).getVersion(songId, versionId);
  if (!version.lyrics) fail("原音复核需要冻结歌词文档");
  if (options.requireNativeSource && runtime.getProject(version.project_id).status !== "active") fail("复核项目已停用");
  const job = runtime.getStore().db.prepare("SELECT run_ids_json FROM graph_jobs WHERE job_id=?").get(jobId) as { run_ids_json: string } | undefined;
  const runIds = job ? json(job.run_ids_json, "派生母带 Job") : [];
  if (!Array.isArray(runIds) || runIds.length !== 1) fail("派生母带复核需要单运行的混音母带 Job");
  const outputs = json(runRow(runtime, runIds[0]).outputs_json, "混音母带输出") as Record<string, string>;
  const masterAsset = version.assets.find(asset => asset.role === "master" && asset.material_id === outputs.master);
  if (!masterAsset) fail("派生母带 Job 的母带不属于冻结版本");
  const proof = await resolveDerivedMasterProof(runtime, version, { material_id: masterAsset!.material_id, sha256: masterAsset!.sha256 });
  if (proof.mix_master.job_id !== jobId) fail("派生母带 Job 不是该母带唯一的混音母带 Job");
  const source = NativeAudioSource.parse({
    kind: "derived_master_listening_copy", parent_version_id: proof.parent.version_id, parent_job_id: proof.parent_job_id, parent_source_kind: proof.parent_source_kind,
    source_audio: proof.source_audio, master: proof.master, observation_audio: proof.listening_copy.audio,
    separate_stems_node_run_id: proof.separate_stems.node_run_id, mix_master_node_run_id: proof.mix_master.node_run_id, listening_copy_node_run_id: proof.listening_copy.node_run_id,
    proof_config_sha256: proof.proof_config_sha256, usage_purpose: version.usage.purpose, coverage: "full_derived_master_listening_copy",
  });
  const owned = { job_id: jobId, node_run_id: proof.mix_master.node_run_id, workflow_id: "derived_master", plan_only: false,
    artifacts: [{ role: "master", material: proof.master_material }, { role: "listening_copy", material: proof.listening_copy.material }], source_refs: {} as Record<string, SongMaterialIdentity> };
  return { frozen: proof.version, owned, audio: proof.master, content: { material: proof.listening_copy.material, bytes: proof.listening_copy.bytes, mime: proof.listening_copy.mime },
    source, request_lyrics: proof.request_lyrics, derived: proof };
}
