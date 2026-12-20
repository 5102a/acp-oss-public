/** `acp mv prepare`: everything that is free before a shot can be paid for.
 * workflow registration, reference/keyframe crops to the sample ratio, PCM-exact drive-audio slice, h3 check-prompt, uploads, graph patch (the H3 node with
 * singing_execution / video_generation_stage / singing_source_window / paid_target), offline gate rehearsal (graph validate + compile) and the P2 paid-quote.
 * `--dry-run` prints the plan and writes nothing (no Runtime write, no file). */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MV_CAPS, mvSubmissionKey, shotNextAction, mvVocalCastIssue, type MVShotLedger, type MVShotV2 } from '@acp/contract/video';
import { MvRefusal, canonicalSha, done, downloadMaterial, errorText, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { MV_H3_CLOUD_WORKFLOWS, MV_LOCAL, MV_SAMPLE_DIMENSIONS, applyIdempotentPatch, h3WorkflowNode, imageConfig, isLocalTarget, materialNode, mvTargetLabel, nodeSlug, removeNodeWithEdges, savedCloudWorkflowId, type MvSite, type MvTarget } from './mv-graph.ts';
import { parseSubmitMode, resolveMvRoute, type MvRoute, type MvSubmitMode } from './mv-submit-route.ts';
import { assertShotQuote, quoteNode, serverVideoSuccesses, type MvQuote } from './mv-gate.ts';
import { fetchRunCaps, finalAttemptOverrides, flowActive, paidShotId, readFinalApproval, readFlow, shotTargetKey } from './mv-flow.ts';
import { readRequestedTarget, recordRequestedTarget } from './mv-target.ts';
import { acquireRunLock, ensureMaterial, readFrozenPlan, readProject, readShotLedger, readSourceLock, readState, readSubmission, refreshRunState, runPaths, timeline, writeShotLedger, writeSubmission, type RunPaths, type MvSubmission } from './mv-ledger.ts';

const SCHEMA = 'mv-prepare-result-v1';
export const MV_WORKFLOW_NAME = 'MV H3 单镜头样片（acp mv）';
const RESOURCE_DIR = ['packages', 'adapter-comfyui', 'resources', 'singing'];

/** Deterministic seed of one attempt (the seed belongs to the attempt, not to the shot input hash). */
/** The seed a dry run shows: a final-stage shot reproduces the approved sample's seed (see finalAttemptOverrides), every other attempt gets the deterministic one. */
export function previewSeed(paths: RunPaths, state: { run_tag: string }, shot: string, attempt: number): number {
  const approval = readShotLedgerStage(paths, shot) === 'final' ? readFinalApproval(paths, shot) : null;
  return approval ? approval.sample_seed : shotSeed(state.run_tag, shot, attempt);
}
const readShotLedgerStage = (paths: RunPaths, shot: string): string => readShotLedger(paths, shot).stage;
export const shotSeed = (runTag: string, shot: string, attempt: number): number => Number(BigInt('0x' + sha256Hex(`${runTag}:${shot}:a${attempt}`).slice(0, 12)) % 2_000_000_000n);
/** Node ids carry the plan version so an attempt prepared under an older plan can never collide with a re-prepared one. */
export const attemptNodeId = (shot: string, planVersion: number, attempt: number): string => `${nodeSlug(shot)}_p${planVersion}_a${attempt}_h3`;
const short = (sha: string) => sha.slice(0, 8);

/** Shots this phase can prepare. Everything else is refused up front, before any upload. */
export function unsupportedReason(shot: MVShotV2): string | null {
  if (shot.keyframe.route !== 'supplied') return `首帧路线 ${shot.keyframe.route} 本期不支持：先把首帧生成并登记成素材，方案里改成 supplied`;
  if (shot.performance === 'speak' || shot.lip_drive.track === 'dialogue') return 'dialogue 驱动音（台词口型镜头）需要外部配音素材，本期不支持';
  if (shot.lip_drive.track === 'song_vocal') return 'song_vocal 驱动音无法绑定父素材，Runtime 的演唱门禁会拒绝；请用 song_mix';
  return null;
}
export const generationOf = (shot: MVShotV2, lock: ReturnType<typeof readSourceLock>) => {
  const head = shot.handles.head_frames, tail = shot.handles.tail_frames, deliver = shot.deliver.end_frame - shot.deliver.start_frame;
  const samples = (shot.lip_drive.track === 'song_mix' ? lock.master : lock.instrumental).samples, end = shot.deliver.end_frame + tail;
  // A fractional final audio frame needs a non-reusable native tail, as in the singing planner.
  const padding = end === Math.ceil(samples / 2000) && end * 2000 > samples ? 17 : 0;
  return { head, tail, deliver, length: deliver + head + tail + padding, start_frame: shot.deliver.start_frame - head, end_frame: end };
};

// ---- workflow -----------------------------------------------------------------------------------------------------------------------------------------------------
export interface RegisteredWorkflow { workflow_id: string; revision: number; io_schema: Json; doc_sha256: string; io_sha256: string; server_doc_sha256: string | null; provider_prompt_sha256: string;
  /** Set when the shots of this run are submitted inline (see mv-submit-route.ts): the capability binding, the site's carrier (null on this machine) and whether this is the qualifying run. Absent: the saved cloud workflow. */
  inline?: { binding_id: string; carrier_workflow_id: string | null; probe: boolean } }
function readWorkflowResources(deps: MvDeps): { doc: Json; io: Json } {
  const dir = join(deps.paths.repoRoot, ...RESOURCE_DIR);
  const doc = readJsonFile(join(dir, 'h3_singing_single.visual.json')), io = readJsonFile(join(dir, 'h3_singing_single.io.json'));
  doc.extra = doc.extra ?? {}; doc.extra.acp = { ...(doc.extra.acp ?? {}), usage: 'acp mv：H3 单镜头样片（演唱镜头用母带切片驱动，非演唱镜头用伴奏切片，无口型驱动）；实际图须通过既有 H3 样片阶段的源/配置门禁' };
  return { doc, io };
}
/** The route this run submits on, without writing anything: the run's pinned one, else what `--submit-mode` and the Runtime's inline state say (mv-submit-route.ts). */
export async function mvRouteOf(deps: MvDeps, paths: RunPaths, site: MvTarget, requested: MvSubmitMode): Promise<MvRoute> {
  const recorded = readProject(paths).workflow;
  return resolveMvRoute(deps, site, requested, recorded ? (recorded.submit_mode === 'inline' ? 'inline' : 'saved_id') : null, recorded?.inline?.probe === true);
}
export async function ensureWorkflow(deps: MvDeps, paths: RunPaths, projectId: string, site: MvTarget, submitMode: MvSubmitMode = 'auto'): Promise<RegisteredWorkflow> {
  const project = readProject(paths), { doc, io } = readWorkflowResources(deps);
  const docSha = canonicalSha(doc), ioSha = canonicalSha(io);
  const recorded = project.workflow;
  const route = await mvRouteOf(deps, paths, site, submitMode);
  let provider_prompt_sha256: string, inline: RegisteredWorkflow['inline'];
  if (route.mode === 'inline') {
    // No saved graph is read: the platform's own MV shot graph is the authority, pinned by its hash; the Runtime compiles it for the site and checks the catalog when the shot runs.
    const entry = route.entry!;
    // This machine has no carrier (the graph runs on the local ComfyUI itself); a cloud site without one is blocked.
    if (isLocalTarget(site) ? entry.carrier_workflow_id !== null : !entry.carrier_workflow_id) throw new MvRefusal('MV_INLINE_BLOCKED', isLocalTarget(site) ? '本机的 MV 镜头条目带了云站点载体，不是本机条目' : `登记表没有 ${site} 站的内联载体`, '工程会话在 runninghub-owned-workflows.json 的 compiled_inline.carriers 登记；本次没有外部提交。', { site });
    if (recorded) {
      if (recorded.inline?.binding_id !== entry.binding_id || recorded.inline.carrier_workflow_id !== entry.carrier_workflow_id) throw new MvRefusal('MV_INLINE_ROUTE_CHANGED', '内联绑定或载体与首次准备时不一致', '保留原任务；新开一次 MV 运行。', { recorded: recorded.inline ?? null, now: { binding_id: entry.binding_id, carrier_workflow_id: entry.carrier_workflow_id } });
      if (recorded.provider_prompt_sha256 !== entry.expected_provider_prompt_sha256) throw new MvRefusal('MV_INLINE_GRAPH_CHANGED', '平台 MV 镜头原件图与首次准备时的版本不一致', '保留原摘要和任务；原件图改过，需要重新资格运行：新开一次 MV 运行。');
    }
    provider_prompt_sha256 = entry.expected_provider_prompt_sha256;
    inline = { binding_id: entry.binding_id, carrier_workflow_id: entry.carrier_workflow_id, probe: route.probe };
  } else {
    if (isLocalTarget(site)) throw new MvRefusal('MV_LOCAL_SAVED_ID', '本机没有已保存的工作流：本机只走内联路线', '去掉 --submit-mode saved_id；本机路线已有成功运行就内联，否则先做 inline_probe 资格运行。');
    const cloud = await deps.api.workflows.readCloudWorkflow({ region: site, cloud_workflow_id: MV_H3_CLOUD_WORKFLOWS[site] });
    if (cloud.region !== site || cloud.cloud_workflow_id !== MV_H3_CLOUD_WORKFLOWS[site]) throw new MvRefusal('MV_CLOUD_READBACK_MISMATCH', '云图回读不属于本次区域和工作流', '核对 Runtime 返回；未上传或准备节点。');
    if (cloud.missing_nodes.length) throw new MvRefusal('MV_CLOUD_NODE_MISSING', `云端缺少节点：${cloud.missing_nodes.join('、')}`, '等待当前云端节点恢复后重新检查；未上传或提交。');
    provider_prompt_sha256 = cloud.provider_prompt_sha256;
  }
  if (recorded) {
    if (recorded.doc_sha256 !== docSha || recorded.io_sha256 !== ioSha) throw new MvRefusal('MV_WORKFLOW_RESOURCE_CHANGED', '仓库里的 H3 单镜头工作流资源与这次运行注册的不一致', '工作流在运行中途变了：新开一次 MV 运行。', { recorded: recorded.doc_sha256.slice(0, 12), now: docSha.slice(0, 12) });
    if (recorded.site !== site) throw new MvRefusal('MV_SITE_CHANGED', `这次运行已按 ${recorded.site} 站点准备，不能换成 ${site}`, '站点在首次 prepare 时定下；要换站点新开一次 MV 运行。');
    if (!recorded.provider_prompt_sha256) throw new MvRefusal('MV_CLOUD_PIN_MISSING', '历史运行没有冻结云图摘要，不能用当前云图补写历史资格', '保留原任务查询、回收和交付；新的生成须建立经过云图核验的新运行。');
    if (recorded.provider_prompt_sha256 !== provider_prompt_sha256) throw new MvRefusal('MV_CLOUD_WORKFLOW_DRIFT', '云图与首次准备时的固定版本不一致', '保留原摘要和任务，核对云端修改；不自动采用新图或换站。');
    const detail = await deps.api.getWorkflowDocument(projectId, recorded.workflow_id, recorded.revision);
    if (recorded.server_doc_sha256 && canonicalSha(detail.doc) !== recorded.server_doc_sha256) throw new MvRefusal('MV_WORKFLOW_DRIFT', '项目里登记的工作流文档与首次注册时不一致', '有人改过项目里的工作流：新开一次 MV 运行。');
    return { workflow_id: recorded.workflow_id, revision: recorded.revision, io_schema: detail.io_schema ?? io, doc_sha256: docSha, io_sha256: ioSha, server_doc_sha256: recorded.server_doc_sha256, provider_prompt_sha256, ...(inline ? { inline } : {}) };
  }
  // Reuse an already registered identical workflow of this project, else register it once.
  const list = await deps.api.listWorkflowDocuments(projectId);
  for (const item of list.workflows ?? []) {
    if (item.name !== MV_WORKFLOW_NAME || canonicalSha(item.io_schema) !== canonicalSha(io)) continue;
    const detail = await deps.api.getWorkflowDocument(projectId, item.workflow_id, item.revision);
    if (canonicalSha(detail.doc) === docSha || canonicalSha(detail.doc) === canonicalSha(doc)) return recordWorkflow(paths, project, site, { workflow_id: item.workflow_id, revision: item.revision, io_schema: item.io_schema, doc_sha256: docSha, io_sha256: ioSha, server_doc_sha256: canonicalSha(detail.doc), provider_prompt_sha256, ...(inline ? { inline } : {}) });
  }
  const created = await deps.api.createWorkflowDocument(projectId, { name: MV_WORKFLOW_NAME, doc, io_schema: io as never });
  const detail = await deps.api.getWorkflowDocument(projectId, created.workflow_id, created.revision);
  return recordWorkflow(paths, project, site, { workflow_id: created.workflow_id, revision: created.revision, io_schema: detail.io_schema ?? io, doc_sha256: docSha, io_sha256: ioSha, server_doc_sha256: canonicalSha(detail.doc), provider_prompt_sha256, ...(inline ? { inline } : {}) });
}
function recordWorkflow(paths: RunPaths, project: ReturnType<typeof readProject>, site: MvTarget, wf: RegisteredWorkflow): RegisteredWorkflow {
  const saved = savedCloudWorkflowId(site);
  writeJsonAtomic(paths.project, { ...project, workflow: { workflow_id: wf.workflow_id, revision: wf.revision, site, ...(saved ? { runninghub_workflow_id: saved } : {}), doc_sha256: wf.doc_sha256, io_sha256: wf.io_sha256, server_doc_sha256: wf.server_doc_sha256, provider_prompt_sha256: wf.provider_prompt_sha256,
    ...(wf.inline ? { submit_mode: 'inline' as const, inline: { binding_id: wf.inline.binding_id, carrier_workflow_id: wf.inline.carrier_workflow_id, probe: wf.inline.probe } } : {}) } });
  return wf;
}

// ---- media preparation ------------------------------------------------------------------------------------------------------------------------------------------
/** Downloads a Runtime material, checks its SHA, crops it to the sample ratio (no padding) and scales it to the exact sample size. Returns the PNG. */
type CroppedReference = { file: string; sha256: string; width: number; height: number; crop: Json; source: Json };
async function cropReference(deps: MvDeps, paths: RunPaths, aspect: '16:9' | '9:16', name: string, ref: { material_id: string; sha256: string }): Promise<CroppedReference> {
  const srcDir = join(paths.refs, 'source');
  mkdirSync(srcDir, { recursive: true });
  const src = join(srcDir, `${ref.sha256.slice(0, 16)}.bin`);
  if (!existsSync(src) || sha256Hex(readFileSync(src)) !== ref.sha256) {
    const bytes = await downloadMaterial(deps.api, ref.material_id);
    if (sha256Hex(bytes) !== ref.sha256) throw new MvRefusal('MV_REFERENCE_SHA_MISMATCH', `参考图 ${ref.material_id} 的内容与方案里的 SHA 不一致`, '方案里的 sha256 必须是该素材的真实 SHA-256；重新核对后更新方案。', { material_id: ref.material_id });
    writeFileSync(src, bytes);
  }
  return cropSource(deps, paths, aspect, name, src, { material_id: ref.material_id, sha256: ref.sha256 });
}
/** A first frame supplied by the agent for one rework (a local file): kept under refs/source by sha, then cropped like every other reference. */
async function cropLocalImage(deps: MvDeps, paths: RunPaths, aspect: '16:9' | '9:16', name: string, file: string): Promise<CroppedReference> {
  const bytes = readFileSync(file), sha = sha256Hex(bytes), srcDir = join(paths.refs, 'source');
  mkdirSync(srcDir, { recursive: true });
  const src = join(srcDir, `${sha.slice(0, 16)}.bin`);
  if (!existsSync(src) || sha256Hex(readFileSync(src)) !== sha) writeFileSync(src, bytes);
  return cropSource(deps, paths, aspect, name, src, { material_id: null, sha256: sha, supplied_file: file });
}
async function cropSource(deps: MvDeps, paths: RunPaths, aspect: '16:9' | '9:16', name: string, src: string, source: Json): Promise<CroppedReference> {
  const dims = MV_SAMPLE_DIMENSIONS[aspect], out = join(paths.refs, `${name}_${dims.width}x${dims.height}.png`);
  const ref = { material_id: String(source.material_id ?? source.supplied_file ?? source.sha256) };
  const probe = await deps.engine.probeMedia(src), video = probe.video[0];
  if (!video || !video.width || !video.height) throw new MvRefusal('MV_REFERENCE_NOT_IMAGE', `参考图 ${ref.material_id} 不是可解码的图片`, '换一张图片素材。', { material_id: ref.material_id });
  const ratio = dims.width / dims.height;
  let cw = video.width, ch = video.height;
  if (video.width / video.height > ratio) cw = Math.round(video.height * ratio); else ch = Math.round(video.width / ratio);
  const x = Math.floor((video.width - cw) / 2), y = Math.floor((video.height - ch) / 2);
  if (!existsSync(out)) {
    const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', src, '-vf', `crop=${cw}:${ch}:${x}:${y},scale=${dims.width}:${dims.height}:flags=lanczos+accurate_rnd+full_chroma_int,format=rgb24`, '-frames:v', '1', '-map_metadata', '-1', out], { timeout_ms: 120_000 });
    if (run.code !== 0) throw new MvRefusal('MV_REFERENCE_CROP_FAILED', `参考图裁切失败：${run.stderr.slice(-300)}`, '检查源图是否损坏。', { material_id: ref.material_id });
  }
  const check = (await deps.engine.probeMedia(out)).video[0];
  if (!check || check.width !== dims.width || check.height !== dims.height) throw new MvRefusal('MV_REFERENCE_SIZE', `裁切后的参考图尺寸不是 ${dims.width}x${dims.height}`, '重试。', { material_id: ref.material_id });
  return { file: out, sha256: sha256Hex(readFileSync(out)), width: dims.width, height: dims.height, crop: { x, y, width: cw, height: ch, source_width: video.width, source_height: video.height, removed_share: Number((1 - (cw * ch) / (video.width * video.height)).toFixed(4)) }, source };
}

/** The drive audio of one shot: FLAC 24-bit slice of the song clock, checked PCM-identical to the same range of the stem. */
export async function sliceDrive(deps: MvDeps, paths: RunPaths, lock: ReturnType<typeof readSourceLock>, shot: MVShotV2): Promise<{ file: string; sha256: string; pcm_sha256: string; track: string; start_sample: number; duration_samples: number }> {
  const drive = shot.lip_drive, stem = drive.track === 'song_mix' ? { name: 'master.wav', label: 'mix', sha: lock.master.sha256 } : { name: 'instrumental.wav', label: 'inst', sha: lock.instrumental.sha256 };
  const source = join(paths.source, stem.name);
  if (!existsSync(source) || sha256Hex(readFileSync(source)) !== stem.sha) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', `run_root/source/${stem.name} 与 source-lock 不一致`, '源文件被改动：不要继续；新开一次 MV 运行。');
  const g = generationOf(shot, lock), dir = join(paths.shotDir(shot.id), 'audio'), file = join(dir, `${shot.id}_${stem.label}_${g.start_frame}-${g.end_frame}.flac`);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(file)) {
    const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', source, '-map', '0:a:0', '-af', `aresample=48000,aformat=channel_layouts=stereo,atrim=start_sample=${drive.start_sample}:end_sample=${drive.start_sample + drive.duration_samples},asetpts=PTS-STARTPTS`,
      '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', file], { timeout_ms: 300_000 });
    if (run.code !== 0) throw new MvRefusal('MV_DRIVE_SLICE_FAILED', `驱动音切片失败：${run.stderr.slice(-300)}`, '检查源文件和 ffmpeg。', { shot: shot.id });
  }
  const equal = await deps.engine.verifyPcmEqual({ path: file }, { path: source, start_sample: drive.start_sample, samples: drive.duration_samples });
  if (!equal.equal) throw new MvRefusal('MV_DRIVE_PCM_MISMATCH', `镜头 ${shot.id} 的驱动音切片与母带对应区间的 PCM 不相同`, 'Runtime 会逐字节核对这一点：切片必须按样本精确截取。删除该切片文件后重试；仍不一致就检查源音频是否为 48 kHz 立体声。', { shot: shot.id });
  return { file, sha256: sha256Hex(readFileSync(file)), pcm_sha256: equal.a_sha256, track: drive.track, start_sample: drive.start_sample, duration_samples: drive.duration_samples };
}

const hasCjk = (text: string) => /[㐀-鿿]/.test(text);
/** The h3 check-prompt of a prompt text (read-only: nothing is written). Shared by prepare, rework and rework --dry-run. */
export const runPromptCheck = (deps: MvDeps, shot: MVShotV2, text: string, length: number) => {
  const sourceDialogues = shot.performance === 'act' ? [] : shot.lyrics.map(line => ({ language: hasCjk(line.text) ? 'Chinese' : 'English', content: /[.。!！?？]$/.test(line.text) ? line.text : `${line.text}.` }));
  return deps.engine.checkPrompt({ text, duration_seconds: length / 24, reference_counts: { Picture: 2, Video: 0, Audio: 0 }, include_ast: false, ...(sourceDialogues.length ? { source_dialogues: sourceDialogues } : {}) });
};
/** `override` = a prompt file the agent supplied for one rework attempt: checked like the frozen one, but its SHA is not the plan's (the plan and the ledger input hash stay as they are). */
async function checkPrompt(deps: MvDeps, paths: RunPaths, shot: MVShotV2, planVersion: number, length: number, override?: { file: string }): Promise<{ text: string; file: string; sha256: string }> {
  const file = override?.file ?? join(paths.shotDir(shot.id), 'prompt', `v${planVersion}.txt`);
  if (!existsSync(file)) throw new MvRefusal('MV_PROMPT_MISSING', `镜头 ${shot.id} 没有冻结的提示词（${file}）`, '重新运行 acp mv plan。');
  const text = readFileSync(file, 'utf8'), sha = sha256Hex(readFileSync(file));
  if (!override && sha !== shot.h3_prompt.sha256) throw new MvRefusal('MV_PROMPT_SHA_MISMATCH', `镜头 ${shot.id} 的冻结提示词与方案 SHA 不一致`, '重新运行 acp mv plan。');
  const result = await runPromptCheck(deps, shot, text, length);
  const checkFile = override ? file.replace(/\.txt$/, '.check.json') : join(paths.shotDir(shot.id), 'prompt', `v${planVersion}.check.json`);
  writeJsonAtomic(checkFile, { schema: 'mv-prompt-check-v1', shot: shot.id, plan_version: planVersion, prompt_sha256: sha, checked_at: deps.now(), passed: result.passed, error_count: result.error_count, errors: result.errors });
  if (!result.passed || result.error_count > 0) throw new MvRefusal('MV_PROMPT_CHECK_FAILED', `镜头 ${shot.id} 的提示词没有通过 h3 check-prompt（${result.error_count} 个错误）`, override ? '按 errors 修正返修提示词后重跑 acp mv rework（此次尝试还没有建节点，没有付费）。' : '按 errors 修正提示词，更新方案里的 h3_prompt.sha256，再 acp mv plan。', { shot: shot.id, errors: (result.errors as unknown[]).slice(0, 10) });
  return { text, file, sha256: sha };
}

/**
 * A prepared-but-unauthorized attempt whose node was built before the aspect-scoped paid targets: its paid_target.shot_id is the bare shot id (`S1`) where the new CLI names
 * `9x16.S1`, so the quote's target never matches and the shot could not go on (mv confirm and the present branch of mv prepare both refuse). Nothing was authorized or paid for
 * such an attempt (the node of an authorized attempt is never touched: resume and fetch do not look at the target). A node that is gone from the graph is rebuilt the same way.
 */
async function legacyTargetAttempts(deps: MvDeps, paths: RunPaths, state: ReturnType<typeof readState>, projectId: string, present: ReadonlyArray<{ shot: MVShotV2; ledger: MVShotLedger; attempt: number }>): Promise<Array<{ shot: MVShotV2; attempt: number; node_id: string }>> {
  const candidates = present.filter(item => item.ledger.stage === 'sample');
  if (!candidates.length) return [];
  const graph = await deps.api.getGraph(projectId), found: Array<{ shot: MVShotV2; attempt: number; node_id: string }> = [];
  for (const { shot, attempt } of candidates) {
    const sub = readSubmission(paths, shot.id, attempt), node = ((graph.nodes ?? []) as Json[]).find(n => n.id === sub.node_id), target = (node?.params as Json | undefined)?.paid_target as Json | undefined;
    if (sub.authorization !== null || sub.submission !== null) continue;
    if (!node || (target?.shot_id === shot.id && target.shot_id !== paidShotId(state, shot.id))) found.push({ shot, attempt, node_id: sub.node_id });
  }
  return found;
}

/** Retires that attempt (nothing was authorized): the node goes from the graph, the submission file is kept as history, and the ledger forgets the attempt so the shot is prepared again under the same number. */
async function retireLegacyTargetAttempt(deps: MvDeps, paths: RunPaths, projectId: string, item: { shot: MVShotV2; attempt: number; node_id: string }): Promise<void> {
  await removeNodeWithEdges(deps.api, projectId, item.node_id, `MV ${item.shot.id} 第${item.attempt}次：旧版付费目标、未授权的节点，按画幅重建`);
  const submission = paths.submission(item.shot.id, item.attempt);
  if (existsSync(submission)) renameSync(submission, join(dirname(submission), 'submission.superseded-legacy-target.json'));
  const fresh = readShotLedger(paths, item.shot.id);
  writeShotLedger(paths, { ...fresh, attempts: fresh.attempts.filter(a => !(a.attempt === item.attempt && a.status === 'node_ready')) });
  timeline(paths, deps, readState(paths).phase, 'prepare', { retired_legacy_target: `${item.shot.id}a${item.attempt}`, node: item.node_id });
}

/** What the dry run says about the route: new fields only. */
export const routeView = (route: MvRoute, site: MvTarget): Json => ({ mode: route.mode, probe: route.probe, site, ...(isLocalTarget(site) ? { paid: false } : {}), note: route.note, ...(route.entry ? { binding_id: route.entry.binding_id, state: route.entry.state, carrier_workflow_id: route.entry.carrier_workflow_id, expected_provider_prompt_sha256: route.entry.expected_provider_prompt_sha256 } : {}) });
export interface Prepared { shot: string; attempt: number; node_id: string; idempotency_key: string; seed: number; sampling_frames: number; status: 'prepared' | 'already_prepared'; quote: Json | null }

/**
 * Where this call prepares the run's shots: `--site`, else what the run already is. `international` / `cn` follow the site `mv plan` priced the run for (flow.json) and then the one a
 * first prepare registered; `--site` is only a check against them (a continuation command that carries no --site, the page's or `acp mv auto` without it, must still prepare on the site the user
 * confirmed the estimate for, never silently on international). `local` (this machine's ComfyUI) is only ever chosen explicitly: the plan's site is then just the basis of the cost estimate the
 * user saw, and once the run is pinned to local it stays there and is never moved to a cloud site (nor a cloud run to local). Before the first prepare the choice is the `requested` target
 * recorded in run-target.json the moment `--site local` was given (mv-target.ts): a continuation without `--site` (the Runtime's automatic execution, the skill's 「继续」) keeps it.
 */
export function resolveRunTarget(siteFlag: string | undefined, planSite: MvSite | null, recordedSite: MvTarget | null, requested: MvTarget | null = null): MvTarget {
  if (siteFlag !== undefined && siteFlag !== 'international' && siteFlag !== 'cn' && siteFlag !== MV_LOCAL) throw new MvRefusal('MV_SITE_INVALID', `--site 只能是 international、cn 或 local，收到 ${siteFlag}`, 'RunningHub 默认用国际站 international；local 是本机 ComfyUI（只在你明确要求时用，免费，只走内联路线）。');
  const changed = (known: string, what: string) => new MvRefusal('MV_SITE_CHANGED', `这次运行已按 ${known} 站点${what}，不能换成 ${siteFlag}`, '站点在首次 plan / prepare 时定下；不带 --site 就会沿用它，要换站点新开一次 MV 运行。');
  if (siteFlag !== undefined && siteFlag !== MV_LOCAL && planSite !== null && siteFlag !== planSite) throw changed(planSite, '估算');
  if (siteFlag !== undefined && recordedSite !== null && siteFlag !== recordedSite) throw changed(recordedSite, '准备');
  if (siteFlag !== undefined && recordedSite === null && requested !== null && siteFlag !== requested) throw changed(requested, '指定');
  if (siteFlag === MV_LOCAL || recordedSite === MV_LOCAL || (recordedSite === null && requested === MV_LOCAL)) return MV_LOCAL;
  if (planSite !== null && recordedSite !== null && planSite !== recordedSite) throw new MvRefusal('MV_SITE_CHANGED', `方案按 ${planSite} 站点估算，但工作流已按 ${recordedSite} 站点准备`, '两处站点不一致：不要继续提交；新开一次 MV 运行。');
  return (siteFlag ?? planSite ?? recordedSite ?? 'international') as MvSite;
}

/**
 * `--site local` on a command that can start a run (`mv auto`): the request is written down first (run-target.json), before anything else can pin the run, so every later call without
 * `--site` stays local. A site that conflicts with what the run already is (pinned, estimated for, or asked for) is refused here and writes nothing; a cloud site is not recorded (flow.json has it).
 */
export function requestRunTarget(paths: RunPaths, deps: MvDeps, siteFlag: string | undefined): void {
  if (siteFlag === undefined) return;
  const workflow = existsSync(paths.project) ? readProject(paths).workflow : null;
  const target = resolveRunTarget(siteFlag, flowActive(paths) ? readFlow(paths).site : null, workflow?.site ?? null, readRequestedTarget(paths));
  if (isLocalTarget(target) && workflow === null) recordRequestedTarget(paths, deps);
}

export async function runMvPrepare(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const siteFlag = flagString(flags, 'site'), submitMode = parseSubmitMode(flagString(flags, 'submit-mode'));
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths), plan = readFrozenPlan(paths);
  const site = resolveRunTarget(siteFlag, readFlow(paths).site, project.workflow?.site ?? null, readRequestedTarget(paths)), local = isLocalTarget(site);
  // The request to run on this machine is recorded before anything else can pin the run (a dry run writes nothing).
  if (!dryRun && siteFlag === MV_LOCAL && project.workflow === null) recordRequestedTarget(paths, deps);
  if (state.aspect_ratio === null) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅', '先问用户画幅。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（16:9 或 9:16）。' });
  const aspect = state.aspect_ratio, planVersion = state.plan!.version;
  const wanted = flagString(flags, 'shots')?.split(',').map(s => s.trim()).filter(Boolean);
  const targets = wanted ? plan.shots.filter(shot => wanted.includes(shot.id)) : plan.shots;
  if (wanted) for (const id of wanted) if (!plan.shots.some(shot => shot.id === id)) throw new MvRefusal('MV_UNKNOWN_SHOT', `方案里没有镜头 ${id}`, `镜头：${plan.shots.map(s => s.id).join('、')}`);
  const unsupported = targets.map(shot => ({ shot: shot.id, reason: unsupportedReason(shot) })).filter(item => item.reason);
  if (unsupported.length) throw new MvRefusal('MV_SHOT_UNSUPPORTED', `这些镜头本期的 prepare 不能处理：${unsupported.map(u => `${u.shot}（${u.reason}）`).join('；')}`, '改方案里这些镜头的首帧路线或驱动音，再 acp mv plan（镜头 ID 不变）。', { unsupported });

  const caps = await fetchRunCaps(deps, paths, state, project.project_id, plan.shots.map(s => s.id), local);
  const successes = serverVideoSuccesses(caps);
  type Work = { shot: MVShotV2; ledger: MVShotLedger; attempt: number; retry: boolean };
  const work: Work[] = [], present: Array<{ shot: MVShotV2; ledger: MVShotLedger; attempt: number }> = [], skipped: Array<{ shot: string; next_action: string; reason: string }> = [];
  const classify = (shot: MVShotV2): void => {
    const ledger = readShotLedger(paths, shot.id), next = shotNextAction(ledger, { server_video_successes: successes[shot.id] ?? null });
    if (next.action === 'prepare_keyframe') work.push({ shot, ledger, attempt: ledger.attempts.length + 1, retry: false });
    else if (next.action === 'prepare_node') work.push({ shot, ledger, attempt: next.attempt, retry: next.retry });
    else if (next.action === 'authorize') present.push({ shot, ledger, attempt: next.attempt });
    else skipped.push({ shot: shot.id, next_action: next.action, reason: next.action === 'done' || next.action === 'select' ? '这个镜头已有结果或可以直接取最佳' : next.action === 'agent_rework' ? '需要 agent 返修输入（新提示词、首帧或种子）' : '已经过了准备阶段' });
  };
  for (const shot of targets) classify(shot);
  // Prepared before the aspect-scoped paid targets and never authorized: the node's paid target is the old per-song one (see legacyTargetAttempts).
  const legacy = await legacyTargetAttempts(deps, paths, state, project.project_id, present);

  if (dryRun) {
    // The route is read, never written: the Runtime's inline state per site and what `--submit-mode` asks for (mv-submit-route.ts).
    const route = await mvRouteOf(deps, paths, site, submitMode), submitView = routeView(route, site);
    const items = work.map(({ shot, attempt, retry }) => { const g = generationOf(shot, lock); return { shot: shot.id, attempt, retry, performance: shot.performance, sampling_frames: g.length, window_frames: [g.start_frame, g.end_frame], deliver_frames: g.deliver, site, runninghub_workflow_id: local ? null : route.entry?.carrier_workflow_id ?? savedCloudWorkflowId(site),
      node_id: attemptNodeId(shot.id, planVersion, attempt), idempotency_key: mvSubmissionKey(state.run_tag, shot.id, attempt), seed: previewSeed(paths, state, shot.id, attempt), uploads: ['stage_image', 'character_image', 'drive_audio', 'prompt'], drive: shot.lip_drive.track,
      parent_bound: shot.performance === 'sing' && shot.lip_drive.track === 'song_mix', paid_target: shotTargetKey(state, shot.id, readShotLedger(paths, shot.id).stage), stage: readShotLedger(paths, shot.id).stage, quote: null }; });
    return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, project_id: project.project_id, workflow: project.workflow ? { ...project.workflow } : { to_register: MV_WORKFLOW_NAME }, would_prepare: items, submit: submitView, ...(legacy.length ? { legacy_target_rebuild: legacy.map(item => ({ shot: item.shot.id, attempt: item.attempt, node_id: item.node_id })) } : {}), already_prepared: present.map(p => ({ shot: p.shot.id, attempt: p.attempt })), skipped,
      paid_submissions_if_confirmed: local ? 0 : items.length + present.length, ...(local ? { local_runs_if_confirmed: items.length + present.length } : {}), max_successful_versions_per_shot: MV_CAPS.shot_video_successful_versions, caps_available: caps.available,
      next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: local ? '确认后去掉 --dry-run：上传素材、建节点、取报价（本机运行免费，不付费、不授权）。' : '确认后去掉 --dry-run：上传素材、建节点、取 P2 报价（仍不会付费）。' }) };
  }
  for (const item of legacy) {
    await retireLegacyTargetAttempt(deps, paths, project.project_id, item);
    present.splice(present.findIndex(entry => entry.shot.id === item.shot.id), 1);
    classify(item.shot);
  }
  if (!work.length && !present.length) {
    const next = readState(paths);
    return { schema: SCHEMA, ok: true, state: next.phase, exit_code: 0, prepared: [], skipped, note: '没有需要准备的镜头', next: done({ actor: next.phase === 'rework_needed' ? 'agent' : 'cli', action: next.phase === 'rework_needed' ? 'agent_rework' : 'mv_status', detail: '没有可准备的镜头：运行 acp mv status 查看每个镜头的下一步。' }) };
  }

  const runLock = acquireRunLock(paths, deps);
  try {
    const wf = await ensureWorkflow(deps, paths, project.project_id, site, submitMode);
    const prepared: Prepared[] = [];
    mkdirSync(paths.refs, { recursive: true });
    const manifestFile = join(paths.refs, 'manifest.json'), manifest: Json = existsSync(manifestFile) ? readJsonFile(manifestFile) : {};
    const ctx: AttemptContext = { state, lock, project, plan, aspect, planVersion, wf, site };
    const built: BuiltAttempt[] = [];
    for (const item of work) {
      // A shot in the final stage re-generates exactly the sample the user approved (same seed, prompt and first frame), only larger.
      if (item.ledger.stage === 'final') {
        const approval = readFinalApproval(paths, item.shot.id);
        if (!approval) throw new MvRefusal('MV_FINAL_APPROVAL_MISSING', `镜头 ${item.shot.id} 在成片阶段，但没有你认可样片的记录（shots/${item.shot.id}/final-approval.json）`, '先 acp mv final（需要你在页面上确认样片）。', { shot: item.shot.id });
        built.push(await buildAttemptNodes(deps, paths, ctx, item, manifest, finalAttemptOverrides(approval)));
      } else built.push(await buildAttemptNodes(deps, paths, ctx, item, manifest));
    }
    writeJsonAtomic(manifestFile, manifest);
    const finalized = await finalizeAttempts(deps, paths, ctx, built);
    prepared.push(...finalized.prepared);
    for (const { shot, ledger, attempt } of present) {
      // Already prepared: a fresh read-only quote (the stored one may be stale), the attempt itself is untouched.
      const sub = readSubmission(paths, shot.id, attempt), quote = await quoteNode(deps, project.project_id, sub.node_id, sub.idempotency_key);
      assertShotQuote(local, quote, shotTargetKey(state, shot.id, ledger.stage), shot.id, attempt);
      writeSubmission(paths, { ...sub, quote: quote as unknown as Json });
      prepared.push({ shot: shot.id, attempt, node_id: sub.node_id, idempotency_key: sub.idempotency_key, seed: sub.seed, sampling_frames: sub.generation.sampling_frames, status: 'already_prepared', quote: quoteView(quote) });
    }
    let next = refreshRunState(paths, deps, readState(paths), successes);
    timeline(paths, deps, next.phase, 'prepare', { shots: prepared.map(p => `${p.shot}a${p.attempt}`), site });
    next = readState(paths);
    const { validation, compile } = finalized;
    return { schema: SCHEMA, ok: true, state: next.phase, exit_code: 0, project_id: project.project_id, site, workflow: { workflow_id: wf.workflow_id, revision: wf.revision, runninghub_workflow_id: local ? null : wf.inline?.carrier_workflow_id ?? savedCloudWorkflowId(site) }, submit: { mode: wf.inline ? 'inline' : 'saved_id', ...(local ? { target: 'local', paid: false } : {}), ...(wf.inline ? { binding_id: wf.inline.binding_id, carrier_workflow_id: wf.inline.carrier_workflow_id, probe: wf.inline.probe } : {}) }, prepared, skipped,
      validation: { ok: validation.ok, issues: validation.issues ?? [] }, compile: compile ? { snapshot_id: compile.snapshot_id ?? null, graph_revision: compile.graph_revision ?? null } : null,
      paid_submissions_if_confirmed: local ? 0 : prepared.length, ...(local ? { local_runs_if_confirmed: prepared.length } : {}), max_successful_versions_per_shot: MV_CAPS.shot_video_successful_versions, caps_available: caps.available,
      next: done({ actor: 'cli', action: 'mv_confirm', detail: local ? `已准备 ${prepared.length} 个本机镜头（免费，不过付费闸门）：运行 acp mv confirm（只核对页面上的分镜确认并记录本机授权，不需要 --token），再 acp mv resume。`
        : `已准备 ${prepared.length} 个镜头提交（还没有授权，没有付费）：运行 acp mv confirm（默认按常设授权；策略不允许时带 --token）。可先 acp mv confirm --dry-run 只看报价。` }) };
  } finally { runLock.release(); }
}
export const quoteView = (quote: MvQuote): Json => ({ paid: quote.paid, mode: quote.mode, domain: quote.domain, target_key: quote.target_key, expected_submissions: quote.expected_submissions, standing_allowed: quote.standing_allowed, token_allowed: quote.token_allowed, confirm_token: quote.confirm_token, cap: quote.cap });

// ---- preparing one attempt (shared by `mv prepare` and `mv rework`) ---------------------------------------------------------------------------------------------------------
export interface AttemptContext { state: ReturnType<typeof readState>; lock: ReturnType<typeof readSourceLock>; project: ReturnType<typeof readProject>; plan: ReturnType<typeof readFrozenPlan>; aspect: '16:9' | '9:16'; planVersion: number; wf: RegisteredWorkflow; site: MvTarget }
/**
 * Inputs that replace the plan's for ONE attempt (`mv rework`). They live in that attempt's submission.json only: the plan, the frozen prompt and the shot
 * ledger's input_hash are untouched, so every earlier version stays valid and keeps competing for the best.
 */
export interface AttemptOverrides { prompt_file?: string; keyframe_file?: string; seed?: number; issues?: string[]; /** The final stage: the user's sample approval and the approved final size. */ final?: { approval_id: string; width: number; height: number } }
export interface BuiltAttempt {
  shot: MVShotV2; ledger: MVShotLedger; attempt: number; nodeId: string; seed: number; drive: Awaited<ReturnType<typeof sliceDrive>>; length: number; graphRevision: number;
  overrides: { prompt_sha256: string | null; original_prompt_sha256?: string; prompt_enhancement_id?: string; keyframe_sha256: string | null; seed_only: boolean; issues: string[] } | null;
  final: { approval_id: string; width: number; height: number } | null;
}

/** Scene-only MV (flow.json scene_only): H3's character_image is a scene anchor, in this order of preference. The contract leaves `role` free text; these three are the ones the director writes. */
export const SCENE_ONLY_ANCHOR_ROLES = ['identity', 'style', 'scene'] as const;
function sceneAnchorRef(shot: MVShotV2): MVShotV2['references'][number] | undefined {
  for (const role of SCENE_ONLY_ANCHOR_ROLES) { const ref = shot.references.find(candidate => candidate.role === role); if (ref) return ref; }
  return undefined;
}

/** Media preparation, uploads and the idempotent graph patch of one attempt. Nothing is authorized or paid. */
export async function buildAttemptNodes(deps: MvDeps, paths: RunPaths, ctx: AttemptContext, item: { shot: MVShotV2; ledger: MVShotLedger; attempt: number }, manifest: Json, overrides?: AttemptOverrides): Promise<BuiltAttempt> {
  const { shot, ledger, attempt } = item, { state, lock, project, plan, aspect, planVersion, wf, site } = ctx;
  const singerId = shot.singing_subject_id ?? (shot.on_screen.length === 1 ? shot.on_screen[0]?.subject_id : undefined);
  const performer = plan.identity_pack.find(person => person.subject_id === singerId);
  const performerDescription = performer?.description ?? '';
  if (shot.performance === 'sing') {
    const song = await deps.songs.get(lock.song_id), issue = mvVocalCastIssue(song.brief.style ?? "", performerDescription);
    if (issue) throw new MvRefusal('MV_VOCAL_CAST_MISMATCH', issue, '核对原曲演唱设定，修改并确认人物、分镜后再生成。', { shot: shot.id });
  }
  const g = generationOf(shot, lock), seed = overrides?.seed ?? shotSeed(state.run_tag, shot.id, attempt), nodeId = attemptNodeId(shot.id, planVersion, attempt), final = overrides?.final ?? null;
  // 1. first frame + identity reference, cropped to the sample ratio
  const keyframe = shot.keyframe as Extract<MVShotV2['keyframe'], { route: 'supplied' }>;
  const stage = overrides?.keyframe_file
    ? await cropLocalImage(deps, paths, aspect, `stage_${shot.id}_${short(sha256Hex(readFileSync(overrides.keyframe_file)))}`, overrides.keyframe_file)
    : await cropReference(deps, paths, aspect, `stage_${shot.id}_${short(keyframe.ref.sha256)}`, keyframe.ref);
  const sceneOnly = readFlow(paths).scene_only === true || Boolean(plan.preparation && !shot.on_screen.length);
  const singerReference = shot.references.find(ref => ref.role === 'identity' && (!shot.singing_subject_id || performer?.references.some(allowed => allowed.sha256 === ref.sha256 && allowed.material_id === ref.material_id))) ?? performer?.references[0];
  const identityRef = sceneOnly ? sceneAnchorRef(shot) : shot.performance === 'sing' ? singerReference : shot.references.find(ref => ref.role === 'identity') ?? shot.references[0] ?? plan.identity_pack.find(p => shot.on_screen.some(o => o.subject_id === p.subject_id))?.references[0];
  if (!identityRef && sceneOnly) throw new MvRefusal('MV_NO_IDENTITY_REFERENCE', `镜头 ${shot.id} 没有场景锚图（纯场景 MV：references 里要有一张 role 为 ${SCENE_ONLY_ANCHOR_ROLES.join(' / ')} 之一的参考图）`, 'H3 需要一张参考图作为 character_image：纯场景 MV 用场景图或母题锚图（role 写 identity、style 或 scene），在方案里给出，再 acp mv plan --scene-only。', { shot: shot.id, scene_only: true });
  if (!identityRef) throw new MvRefusal('MV_NO_IDENTITY_REFERENCE', `镜头 ${shot.id} 没有身份参考图（references 和 identity_pack 都是空的）`, 'H3 需要一张人物参考图作为 character_image：在方案里给出，再 acp mv plan。', { shot: shot.id });
  const character = await cropReference(deps, paths, aspect, `ref_${short(identityRef.sha256)}`, identityRef);
  manifest[overrides?.keyframe_file ? `stage_${shot.id}_a${attempt}` : `stage_${shot.id}`] = { file: stage.file, sha256: stage.sha256, crop: stage.crop, source: stage.source };
  manifest[`ref_${short(identityRef.sha256)}`] = { file: character.file, sha256: character.sha256, crop: character.crop, source: character.source };
  // 2. drive audio + prompt
  const drive = await sliceDrive(deps, paths, lock, shot);
  let promptOverride: { file: string } | undefined;
  let enhancement: { enhancement_id: string; original_sha256: string } | undefined;
  const stageMat = await ensureMaterial(deps, paths, project.project_id, `stage_${shot.id}_${short(stage.sha256)}`, stage.file, { type_id: 'image', mime_type: 'image/png', name: `${shot.id}-stage.png`, source: 'mv-prepare' });
  const charMat = await ensureMaterial(deps, paths, project.project_id, `ref_${short(character.sha256)}`, character.file, { type_id: 'image', mime_type: 'image/png', name: `ref-${short(character.sha256)}.png`, source: 'mv-prepare' });
  if (overrides?.prompt_file) {
    mkdirSync(paths.attemptDir(shot.id, attempt), { recursive: true });
    const original = readFileSync(overrides.prompt_file, 'utf8');
    if (!overrides.final) writeFileSync(join(paths.attemptDir(shot.id, attempt), 'prompt.original.txt'), original);
    const result = overrides.final ? null : await deps.api.system.enhancePrompt(project.project_id, {
      idempotency_key: `mv-rework:${sha256Hex(`${state.run_tag}:${shot.id}:${attempt}:${original}`)}`,
      point: 'video.mv', binding_id: 'h3-mv-shot', prompt: original, duration_seconds: g.length / 24, prompt_format: 'standard',
      source_material_id: stageMat.material_id, replacement_material_ids: [charMat.material_id],
    });
    enhancement = result ? { enhancement_id: result.enhancement_id, original_sha256: sha256Hex(original) } : undefined;
    promptOverride = { file: join(paths.attemptDir(shot.id, attempt), result ? 'prompt.enhanced.txt' : 'prompt.txt') };
    writeFileSync(promptOverride.file, result?.prompt ?? original);
  }
  const prompt = await checkPrompt(deps, paths, shot, planVersion, g.length, promptOverride);
  // 3. uploads (by sha)
  const audioMat = await ensureMaterial(deps, paths, project.project_id, `audio_${shot.id}_${short(drive.sha256)}`, drive.file, { type_id: 'audio', mime_type: 'audio/flac', name: `${shot.id}-drive.flac`, source: 'mv-prepare' });
  const promptMat = await ensureMaterial(deps, paths, project.project_id, `prompt_${shot.id}_${short(prompt.sha256)}`, prompt.file, { type_id: 'structured-data', mime_type: 'text/plain', name: `${shot.id}-prompt.txt`, source: 'mv-prepare' });
  // 4. graph nodes + edges
  const sing = shot.performance === 'sing' && shot.lip_drive.track === 'song_mix';
  let sourceWindow;
  if (!sing && g.length > g.end_frame - g.start_frame) {
    const source = shot.lip_drive.track === 'song_mix' ? { ref: lock.master, file: 'master.wav' } : { ref: lock.instrumental, file: 'instrumental.wav' };
    const full = await ensureMaterial(deps, paths, project.project_id, `full_audio_${short(source.ref.sha256)}`, join(paths.source, source.file), { type_id: 'audio', mime_type: 'audio/wav', name: source.file, source: 'mv-prepare' });
    sourceWindow = { material_id: full.material_id, sha256: source.ref.sha256, start_frame: g.start_frame, end_frame: g.end_frame };
  }
  const ids = { stage: `stage_${nodeSlug(shot.id)}_${short(stage.sha256)}`, character: `ref_${short(character.sha256)}`, audio: `audio_${nodeSlug(shot.id)}_${short(drive.sha256)}`, prompt: `prompt_${nodeSlug(shot.id)}_${short(prompt.sha256)}` };
  const size = final ?? MV_SAMPLE_DIMENSIONS[aspect];
  const h3 = h3WorkflowNode({ nodeId, title: `${shot.id} ${shot.performance} H3 ${final ? '成片' : '样片'} 第${attempt}次（${mvTargetLabel(site)} ${size.width}x${size.height} ${g.length}f seed ${seed}）`,
    workflow: { workflow_id: wf.workflow_id, revision: wf.revision, io_schema: wf.io_schema, provider_prompt_sha256: wf.provider_prompt_sha256 }, site, aspect, ...(wf.inline ? { inline: { binding_id: wf.inline.binding_id, carrier_workflow_id: wf.inline.carrier_workflow_id } } : {}), samplingFrames: g.length, seed, songId: state.song_id, shotId: paidShotId(state, shot.id), ...(final ? { stage: 'final' as const, size: { width: final.width, height: final.height }, finalApprovalId: final.approval_id } : {}), window: { start_frame: g.start_frame, end_frame: g.end_frame },
    ...(sourceWindow ? { sourceWindow } : {}), performerDescription,
    ...(sing ? { parent: { song_id: lock.song_id, version_id: lock.version_id, material_id: lock.master.material_id, audio_sha256: lock.master.sha256, clip_sha256: drive.sha256, clip_pcm_sha256: drive.pcm_sha256 } } : {}) });
  const nodes = [
    materialNode(ids.character, `身份参考图 ${short(character.sha256)}（${stage.width}x${stage.height}）`, 'material.image', imageConfig(aspect), charMat.material_id),
    materialNode(ids.stage, `${shot.id} 首帧（${stage.width}x${stage.height}）`, 'material.image', imageConfig(aspect), stageMat.material_id),
    materialNode(ids.audio, `${shot.id} 驱动音频（${shot.lip_drive.track === 'song_mix' ? '母带切片' : '伴奏分轨切片'} 帧 ${g.start_frame}-${g.end_frame}）`, 'material.audio', { mode: 'import' }, audioMat.material_id),
    materialNode(ids.prompt, `${shot.id} H3 提示词（已过 check-prompt）`, 'material.text', { text: prompt.text, text_format: 'markdown', skill_ids: [] }, promptMat.material_id),
    h3,
  ];
  const edges = ([[ids.character, 'image', 'character_image'], [ids.stage, 'image', 'stage_image'], [ids.audio, 'audio', 'source_audio'], [ids.prompt, 'text', 'text']] as const)
    .map(([from, port, to]) => ({ id: `${nodeId}_e_${to}`, from_node: from, from_port: port, to_node: nodeId, to_port: to }));
  const patched = await applyIdempotentPatch(deps.api, project.project_id, { nodes, edges }, `MV ${shot.id} 第${attempt}次 H3 样片节点（未提交，未授权）`);
  return { shot, ledger, attempt, nodeId, seed, drive, length: g.length, graphRevision: patched.revision, final,
    overrides: overrides ? { prompt_sha256: overrides.prompt_file ? prompt.sha256 : null, ...(enhancement ? { original_prompt_sha256: enhancement.original_sha256, prompt_enhancement_id: enhancement.enhancement_id } : {}), keyframe_sha256: overrides.keyframe_file ? stage.sha256 : null, seed_only: !overrides.prompt_file && !overrides.keyframe_file, issues: overrides.issues ?? [] } : null };
}

/** Offline gate rehearsal (graph validate + compile, once for the batch), then the P2 quote, submission.json and shot ledger entry of every built attempt. */
export async function finalizeAttempts(deps: MvDeps, paths: RunPaths, ctx: AttemptContext, built: BuiltAttempt[]): Promise<{ prepared: Prepared[]; validation: Json; compile: Json | null }> {
  const { state, project, aspect, planVersion } = ctx;
  // ---- offline gate rehearsal: nothing has been authorized or paid ---------------------------------------------------------------------------------------
  const validation: Json = built.length ? await deps.api.validateGraph(project.project_id) : { ok: true, issues: [] };
  if (!validation.ok) throw new MvRefusal('MV_GRAPH_INVALID', `图未通过 graph validate：${(validation.issues ?? []).slice(0, 5).map((i: Json) => i.message ?? JSON.stringify(i)).join('；')}`, '节点已建好但没有授权、没有付费；按 issues 修正后重新 acp mv prepare（建节点是幂等的）。', { issues: (validation.issues ?? []).slice(0, 20) });
  let compile: Json | null = null;
  if (built.length) {
    try { compile = await deps.api.compileGraph(project.project_id); }
    catch (error) { throw new MvRefusal('MV_GRAPH_COMPILE_FAILED', `图未通过 graph compile：${errorText(error)}`, '节点已建好但没有授权、没有付费；按错误修正后重新 acp mv prepare。', { server_code: (error as { code?: string }).code ?? null }); }
  }

  // ---- quotes (read-only), submission records, ledgers --------------------------------------------------------------------------------------------------------------
  const prepared: Prepared[] = [];
  for (const item of built) {
    const key = mvSubmissionKey(state.run_tag, item.shot.id, item.attempt), quote: MvQuote = await quoteNode(deps, project.project_id, item.nodeId, key);
    assertShotQuote(isLocalTarget(ctx.site), quote, shotTargetKey(state, item.shot.id, item.final ? 'final' : 'sample'), item.shot.id, item.attempt);
    const g = generationOf(item.shot, ctx.lock), dims = item.final ?? MV_SAMPLE_DIMENSIONS[aspect];
    const submission: MvSubmission = { schema: 'mv-submission-v1', shot_id: item.shot.id, attempt: item.attempt, project_id: project.project_id, node_id: item.nodeId, idempotency_key: key, seed: item.seed, plan_version: planVersion, input_hash: item.ledger.input_hash ?? '0'.repeat(64),
      generation: { deliver: { start_frame: item.shot.deliver.start_frame, end_frame: item.shot.deliver.end_frame }, head_frames: g.head, tail_frames: g.tail, sampling_frames: g.length, width: dims.width, height: dims.height,
        drive: { track: item.drive.track, path: item.drive.file, sha256: item.drive.sha256, pcm_sha256: item.drive.pcm_sha256, start_sample: item.drive.start_sample, duration_samples: item.drive.duration_samples } },
      nodes: [item.nodeId], graph_revision: item.graphRevision, quote: quote as unknown as Json, prepared_at: deps.now(), authorization: null, submission: null, rejection: null,
      ...(item.overrides ? { overrides: { ...item.overrides, at: deps.now() } } : {}) };
    mkdirSync(paths.attemptDir(item.shot.id, item.attempt), { recursive: true });
    writeSubmission(paths, submission);
    const fresh = readShotLedger(paths, item.shot.id);
    writeShotLedger(paths, { ...fresh, selected: null, keyframe: { status: 'ready', paid: fresh.keyframe.paid },
      attempts: [...fresh.attempts.filter(a => a.attempt !== item.attempt), { attempt: item.attempt, idempotency_key: key, status: 'node_ready', job_id: null, seed: item.seed, fetch: 'pending', version: null, failure: null, started_at: null, finished_at: null }] });
    prepared.push({ shot: item.shot.id, attempt: item.attempt, node_id: item.nodeId, idempotency_key: key, seed: item.seed, sampling_frames: item.length, status: 'prepared', quote: quoteView(quote) });
  }
  return { prepared, validation, compile };
}
