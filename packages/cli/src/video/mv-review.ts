/** `acp mv review`: native_av dual review (Gemini + Qwen, blind, parallel) of one object: a shot version, a whole-film assembly, a candidate window or a keyframe.
 * Exactly one valid report per object; technical failures are retried at most MV_CAPS.review_technical_retries times, then the object is `review_unavailable`
 * (ranked as cannot_judge). The criteria carry the GOAL only, never SyncNet numbers or our opinion of the candidate. A review is never replayed: an unknown outcome
 * stops with exit 25 (look it up with `mv reconcile --review <ledger_id>`); the OMP lock being taken is exit 24. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_CAPS, MVReviewReceipt, type MVDirectionPlanV2, type MVShotV2 } from '@acp/contract/video';

import { MvRefusal, done, flagInt, flagString, readJsonFile, requireFlag, sameCommand, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { applyIdempotentPatch, judgeNodes, nodeSlug } from './mv-graph.ts';
import { acquireRunLock, ensureMaterial, readFrozenPlan, readProject, readShotLedger, readSourceLock, readState, refreshRunState, runPaths, setPhase, writeShotLedger, type RunPaths } from './mv-ledger.ts';
import { judge, resolveUnknownReview, runReviewOnce, type ReviewAttempt } from './mv-review-run.ts';
import { asmDir, readAssemblyRecord, relPath, settleShots } from './mv-settle.ts';
import { WINDOW_REVIEW_CHECKS, windowCriteria } from './mv-window-cmd.ts';

const SCHEMA = 'mv-review-result-v1';
/**
 * The people the reviewers must recognise. native_av judges identity only against a reference picture: without one both models answer identity
 * cannot_judge and the whole verdict becomes cannot_judge (seen on 《失声之前》 a5, 2026-11-14). At most 6 pictures; placeholders are skipped.
 */
export function identityRefs(references: ReadonlyArray<{ material_id: string; role: string }>): string[] {
  const people = references.filter(ref => (ref.role === 'identity' || ref.role === 'supporting_identity') && !ref.material_id.startsWith('pending:'));
  return [...new Set(people.map(ref => ref.material_id))].slice(0, 6);
}
const castRefs = (plan: MVDirectionPlanV2): string[] => identityRefs(plan.identity_pack.flatMap(person => person.references.map(ref => ({ material_id: ref.material_id, role: 'identity' }))));
/** A keyframe is a still image: only the picture checks can be judged. */
export const KEYFRAME_REVIEW_CHECKS = ['identity', 'costume', 'hands_props', 'framing'] as const;
const iso = (value: string): string => new Date(value).toISOString();
const short = (sha: string) => sha.slice(0, 8);
const TRIES = 1 + MV_CAPS.review_technical_retries;

// ---- criteria: the goal only ----------------------------------------------------------------------------------------------------
const PERFORMANCE_TEXT: Record<MVShotV2['performance'], string> = { sing: '演唱镜头（人物对着歌曲对口型）', speak: '说话镜头（人物对着配音说话）', act: '表演镜头（人物不对口型）' };
const PERFORMANCE_REVIEW = '人物须有符合情境、注意对象和动作触发的自然微表情与身体反应，演唱不能僵直站立只动嘴，也不能机械循环眨眼或晃肩。逐镜记录身体与脸部朝向、视线对象及实际变化；自然微侧身或略带侧角的正脸均可，嘴部须可辨，避免全程对称正面直立。相机推近、画面旋转和风吹头发不能代替人物表演；不因写了微动作就通过，也不把短暂静止一概判错。同镜最多三人，逐一辨认实际演唱者与反应者，核对是否为本镜指定主唱，不能因为同框有声线匹配的人就通过。有人声而画面里的人不唱时，看得到的嘴应闭合或放松，不能像口型没对上。检查单镜内未经设计的叠化、参考图背景闪入、服装变形和光照突变。';
const EVIDENCE_REVIEW = '每个问题写本次视频内实际时码、镜号、可见或可听证据与影响，区分确认缺陷、待判断和创作建议；不确定就说明观察限度，不凭剧情推测，不声称逐帧认证。相同根因合并但保留各出现位置。技术执行通过不等于内容通过，成本低不能抵消硬伤。';
const LOCOMOTION_REVIEW = '分镜承诺慢走或边走边唱时，核对人物的真实位移、起终点、路径障碍、步态和口型可见性；跟拍或侧移不能代替人物移动。未承诺行走的镜头不强制走动；没有实施的新动作不能记为已改善。';
export function shotReviewText(title: string, shot: MVShotV2, seconds: number): { goal: string; criteria: string } {
  return {
    goal: `独立检查歌曲《${title}》MV 的镜头 ${shot.id}。`,
    criteria: `这是歌曲《${title}》的 MV 里一个约 ${seconds.toFixed(1)} 秒的${PERFORMANCE_TEXT[shot.performance]}，配有对应的歌曲音频。这个镜头要达到的目标：${shot.goal_text}。创作者留给镜头的自由度：${shot.creative_freedom}。下列读法属于误读，不得采用：${shot.prohibited_misreadings.join('；')}。`
      + '请完整观看并实听，依据画面和声音本身评价：人物身份是否前后一致、服装、动作、手部与道具、画面连贯、构图取景，以及音频质量、音频内容和音画同步。只依据实际看到和听到的内容，不要根据歌名或其它信息推断。' + PERFORMANCE_REVIEW + LOCOMOTION_REVIEW + EVIDENCE_REVIEW,
  };
}
export function assemblyReviewText(title: string, plan: MVDirectionPlanV2, seconds: number): { goal: string; criteria: string } {
  return {
    goal: `独立检查歌曲《${title}》的完整 MV。`,
    criteria: `这是歌曲《${title}》的完整 MV（${plan.aspect_ratio === '9:16' ? '竖屏' : '横屏'}，约 ${seconds.toFixed(1)} 秒，带烧录字幕）。整片要达到的目标：${plan.brief}。叙事设想：${plan.premise}。`
      + '请完整观看并实听，评价镜头之间的连贯与剪辑点、人物身份是否一致、画面与歌曲是否契合、字幕与歌声是否同步且可读，以及音频质量。只依据实际看到和听到的内容，不要根据歌名或其它信息推断。'
      + '逐个切点对照前镜最后实际交付帧、后镜第一实际交付帧，再带原音连续观看接缝两侧：动作相位、人物位置与朝向、视线与轴线、服装道具、空间拓扑、时间和光照是否连续；明确的时空变化与反打按剪辑关系判断，不一概要求两帧相同。不能用首帧图代替真实交付帧，不能用叠化掩盖身份、空间或动作跳变。'
      + `镜头时钟（当前视频相对秒）：${plan.shots.map(shot => `${shot.id} ${((shot.deliver.start_frame - plan.window.start_frame) / 24).toFixed(3)}–${((shot.deliver.end_frame - plan.window.start_frame) / 24).toFixed(3)} ${shot.performance}${shot.connection ? ` ${shot.connection.mode}：${shot.connection.reason}` : ''}`).join('；')}。`
      + PERFORMANCE_REVIEW + LOCOMOTION_REVIEW + EVIDENCE_REVIEW,
  };
}
export function keyframeReviewText(title: string, shot: MVShotV2): { goal: string; criteria: string } {
  return {
    goal: `独立检查歌曲《${title}》MV 镜头 ${shot.id} 的首帧。`,
    criteria: `这是歌曲《${title}》MV 镜头 ${shot.id} 的首帧静态画面（容器里的声音只是占位静音，不评价声音）。这个镜头要达到的目标：${shot.goal_text}。下列读法属于误读，不得采用：${shot.prohibited_misreadings.join('；')}。`
      + '只评价画面：人物身份、服装、手部与道具、构图取景。只依据实际看到的内容，不要根据歌名或其它信息推断。',
  };
}

// ---- the driver -------------------------------------------------------------------------------------------------------------------
export interface ReviewTarget { kind: 'window' | 'shot' | 'assembly' | 'keyframe'; shot_id: string | null; version: number | null; index: number | null }
export interface ReviewSpec {
  target: ReviewTarget; projectId: string; judgeNode: string; ledgerPrefix: string; kind: string;
  /** Directory of report.json / receipt.json / criteria.txt, and the file that records the individual runs. */
  reviewDir: string; runsFile: string;
  /** Only these final checks decide the verdict (window: the two audio checks; keyframe: the picture checks). */
  checks?: readonly string[];
  /** Uploads the reviewed file and adds the (idempotent) judge nodes. */
  ensureNodes(): Promise<void>;
  meta?: Json;
}
interface RunRecord { n: number; ledger_id: string; started_at: string; outcome: 'completed' | 'technical_failure' | 'unknown' | 'busy'; node_run_id: string | null; reason: string | null }
interface RunsFile extends Json { runs: RunRecord[]; technical_failures: number; receipt: Json | null }
export type ReviewDrive =
  | { kind: 'settled'; receipt: MVReviewReceipt; fresh: boolean; technical_failures: number }
  | { kind: 'busy'; reason: string; technical_failures: number }
  /** The Runtime was draining: the run was not started, nothing was recorded as an attempt or as unknown. */
  | { kind: 'retry_later'; reason: string; technical_failures: number }
  | { kind: 'unknown'; ledger_id: string; node_run_id: string | null; reason: string; technical_failures: number };

function readRuns(spec: ReviewSpec): RunsFile {
  return existsSync(spec.runsFile) ? readJsonFile(spec.runsFile) : { schema: 'mv-review-runs-v1', target: spec.target, runs: [], technical_failures: 0, receipt: null };
}
const writeRuns = (spec: ReviewSpec, runs: RunsFile): void => writeJsonAtomic(spec.runsFile, runs);

function completedReceipt(paths: RunPaths, deps: MvDeps, spec: ReviewSpec, runs: RunsFile, attempt: Extract<ReviewAttempt, { kind: 'completed' }>): MVReviewReceipt {
  mkdirSync(spec.reviewDir, { recursive: true });
  const reportFile = join(spec.reviewDir, 'report.json');
  writeJsonAtomic(reportFile, attempt.fetched.report);
  const verdict = judge(attempt.fetched.report, spec.checks);
  const receipt = MVReviewReceipt.parse({ schema: 'mv-review-receipt-v1', target: spec.target, status: 'completed', verdict: verdict.verdict, final_fail_checks: verdict.final_fail_checks, consensus_score: verdict.consensus_score,
    technical_failures: Math.min(runs.technical_failures, TRIES), report_path: relPath(paths, reportFile), report_sha256: sha256Hex(readFileSync(reportFile)), run_id: attempt.fetched.node_run_id, started_at: iso(attempt.started_at), finished_at: iso(deps.now()) });
  writeJsonAtomic(join(spec.reviewDir, 'receipt.json'), receipt);
  return receipt;
}
function unavailableReceipt(deps: MvDeps, spec: ReviewSpec, runs: RunsFile): MVReviewReceipt {
  mkdirSync(spec.reviewDir, { recursive: true });
  const receipt = MVReviewReceipt.parse({ schema: 'mv-review-receipt-v1', target: spec.target, status: 'review_unavailable', verdict: null, final_fail_checks: null, consensus_score: null,
    technical_failures: Math.min(runs.technical_failures, TRIES), report_path: null, report_sha256: null, run_id: null, started_at: iso(runs.runs[0]?.started_at ?? deps.now()), finished_at: iso(deps.now()) });
  writeJsonAtomic(join(spec.reviewDir, 'receipt.json'), receipt);
  return receipt;
}

/** Drives one object's review until it has a receipt, the OMP lock is taken (busy) or an outcome is unknown. Never runs the judge twice for an unknown outcome. */
export async function driveReview(deps: MvDeps, paths: RunPaths, spec: ReviewSpec): Promise<ReviewDrive> {
  let runs = readRuns(spec);
  for (;;) {
    if (runs.receipt) return { kind: 'settled', receipt: MVReviewReceipt.parse(runs.receipt), fresh: false, technical_failures: runs.technical_failures };
    const unknown = runs.runs.find(r => r.outcome === 'unknown');
    let attempt: ReviewAttempt;
    if (unknown) {
      // The previous run's outcome was unknown: look it up, never run it again.
      attempt = await resolveUnknownReview(deps, paths, { projectId: spec.projectId, judgeNode: spec.judgeNode, ledgerId: unknown.ledger_id, kind: spec.kind, startedAt: unknown.started_at });
      if (attempt.kind === 'completed') { unknown.outcome = 'completed'; unknown.node_run_id = attempt.fetched.node_run_id; }
      else if (attempt.kind === 'technical_failure') { unknown.outcome = 'technical_failure'; runs.technical_failures += 1; }
      else { writeRuns(spec, runs); return { kind: 'unknown', ledger_id: unknown.ledger_id, node_run_id: unknown.node_run_id ?? (attempt.kind === 'unknown' ? attempt.node_run_id : null), reason: attempt.kind === 'unknown' ? attempt.reason : unknown.reason ?? '审查结果未知', technical_failures: runs.technical_failures }; }
    } else {
      if (runs.technical_failures >= TRIES) { runs = { ...runs, receipt: unavailableReceipt(deps, spec, runs) }; writeRuns(spec, runs); continue; }
      await spec.ensureNodes();
      const n = runs.runs.length + 1, ledgerId = `${spec.ledgerPrefix}:r${n}`;
      attempt = await runReviewOnce(deps, paths, { projectId: spec.projectId, judgeNode: spec.judgeNode, ledgerId, kind: spec.kind, meta: { ...(spec.meta ?? {}), target: spec.target } });
      if (attempt.kind === 'busy') return { kind: 'busy', reason: attempt.reason, technical_failures: runs.technical_failures };
      if (attempt.kind === 'retry_later') return { kind: 'retry_later', reason: attempt.reason, technical_failures: runs.technical_failures };
      runs.runs.push({ n, ledger_id: ledgerId, started_at: attempt.started_at, outcome: attempt.kind === 'completed' ? 'completed' : attempt.kind === 'technical_failure' ? 'technical_failure' : 'unknown',
        node_run_id: attempt.kind === 'completed' ? attempt.fetched.node_run_id : attempt.kind === 'unknown' ? attempt.node_run_id : null, reason: attempt.kind === 'technical_failure' || attempt.kind === 'unknown' ? attempt.reason : null });
      if (attempt.kind === 'technical_failure') runs.technical_failures += 1;
      if (attempt.kind === 'unknown') { writeRuns(spec, runs); return { kind: 'unknown', ledger_id: ledgerId, node_run_id: attempt.node_run_id, reason: attempt.reason, technical_failures: runs.technical_failures }; }
    }
    if (attempt.kind === 'completed') {
      const receipt = completedReceipt(paths, deps, spec, runs, attempt);
      runs = { ...runs, receipt }; writeRuns(spec, runs);
      return { kind: 'settled', receipt, fresh: true, technical_failures: runs.technical_failures };
    }
    writeRuns(spec, runs);
  }
}

// ---- building the specs -----------------------------------------------------------------------------------------------------------
async function uploadVideo(deps: MvDeps, paths: RunPaths, projectId: string, key: string, file: string, name: string): Promise<string> {
  return (await ensureMaterial(deps, paths, projectId, key, file, { type_id: 'video', mime_type: 'video/mp4', name, source: 'mv-review' })).material_id;
}
async function probeFile(deps: MvDeps, file: string): Promise<{ width: number; height: number; seconds: number }> {
  const probe = await deps.engine.probeMedia(file), video = probe.video[0];
  if (!video) throw new MvRefusal('MV_REVIEW_NOT_VIDEO', `${file} 没有视频轨`, '审查对象必须是可解码的视频。');
  return { width: video.width, height: video.height, seconds: probe.duration_seconds };
}

function shotSpec(deps: MvDeps, paths: RunPaths, projectId: string, title: string, shot: MVShotV2, version: number): ReviewSpec {
  const dir = paths.versionDir(shot.id, version), reviewDir = join(dir, 'review'), slug = nodeSlug(shot.id);
  return { target: { kind: 'shot', shot_id: shot.id, version, index: null }, projectId, judgeNode: `rv_${slug}_v${version}_judge`, ledgerPrefix: `review:${shot.id}:v${version}`, kind: 'shot_review', reviewDir, runsFile: join(reviewDir, 'runs.json'),
    async ensureNodes() {
      const file = join(dir, 'review.mp4');
      if (!existsSync(file)) throw new MvRefusal('MV_REVIEW_FILE_MISSING', `镜头 ${shot.id} 第 ${version} 版没有 review.mp4`, '先 acp mv fetch。');
      const info = await probeFile(deps, file), text = shotReviewText(title, shot, info.seconds), sha = sha256Hex(readFileSync(file));
      mkdirSync(reviewDir, { recursive: true }); writeFileSync(join(reviewDir, 'criteria.txt'), text.criteria);
      const materialId = await uploadVideo(deps, paths, projectId, `review_${shot.id}_v${version}_${short(sha)}`, file, `${shot.id}-v${version}-review.mp4`);
      const nodes = judgeNodes({ videoNode: `rv_${slug}_v${version}_video`, judgeNode: `rv_${slug}_v${version}_judge`, materialId, title: `${shot.id} 第${version}版 审查视频（交付帧 + 母带切片）`, judgeTitle: `${shot.id} 第${version}版 双审（Gemini + Qwen）`,
        aspect: info.width < info.height ? '9:16' : '16:9', width: info.width, height: info.height, durationSeconds: info.seconds, goal: text.goal, criteria: text.criteria, refs: identityRefs(shot.references) });
      await applyIdempotentPatch(deps.api, projectId, nodes, `MV 镜头 ${shot.id} 第${version}版审查节点`);
    } };
}
function assemblySpec(deps: MvDeps, paths: RunPaths, projectId: string, title: string, plan: MVDirectionPlanV2, k: number): ReviewSpec {
  const dir = asmDir(paths, k), reviewDir = join(dir, 'review');
  return { target: { kind: 'assembly', shot_id: null, version: null, index: k }, projectId, judgeNode: `rv_asm_a${k}_judge`, ledgerPrefix: `review:assembly:a${k}`, kind: 'assembly_review', reviewDir, runsFile: join(reviewDir, 'runs.json'),
    async ensureNodes() {
      const record = readAssemblyRecord(paths, k);
      if (!record) throw new MvRefusal('MV_NO_ASSEMBLY', `没有第 ${k} 版成片`, '先 acp mv assemble。');
      const file = join(paths.root, record.outputs.mv.path), info = await probeFile(deps, file), text = assemblyReviewText(title, plan, info.seconds);
      mkdirSync(reviewDir, { recursive: true }); writeFileSync(join(reviewDir, 'criteria.txt'), text.criteria);
      const materialId = await uploadVideo(deps, paths, projectId, `review_assembly_a${k}_${short(record.outputs.mv.sha256)}`, file, `assembly-a${k}-mv.mp4`);
      const nodes = judgeNodes({ videoNode: `rv_asm_a${k}_video`, judgeNode: `rv_asm_a${k}_judge`, materialId, title: `整片第${k}版 审查视频`, judgeTitle: `整片第${k}版 双审（Gemini + Qwen）`, aspect: plan.aspect_ratio, width: info.width, height: info.height, durationSeconds: info.seconds, goal: text.goal, criteria: text.criteria, refs: castRefs(plan) });
      await applyIdempotentPatch(deps.api, projectId, nodes, `MV 整片第${k}版审查节点`);
    } };
}
function keyframeSpec(deps: MvDeps, paths: RunPaths, projectId: string, title: string, shot: MVShotV2, k: number): ReviewSpec {
  const dir = join(paths.shotDir(shot.id), 'keyframe', `v${k}`), reviewDir = join(dir, 'review'), slug = nodeSlug(shot.id);
  return { target: { kind: 'keyframe', shot_id: shot.id, version: k, index: null }, projectId, judgeNode: `rv_${slug}_kf${k}_judge`, ledgerPrefix: `review:${shot.id}:kf${k}`, kind: 'keyframe_review', reviewDir, runsFile: join(reviewDir, 'runs.json'), checks: KEYFRAME_REVIEW_CHECKS,
    async ensureNodes() {
      const image = ['keyframe.png', 'keyframe.jpg', 'keyframe.jpeg'].map(name => join(dir, name)).find(existsSync);
      if (!image) throw new MvRefusal('MV_KEYFRAME_MISSING', `镜头 ${shot.id} 没有第 ${k} 版首帧（${dir}/keyframe.png|jpg）`, '把首帧图放到这个目录再审查。');
      const container = join(reviewDir, 'container.mp4');
      mkdirSync(reviewDir, { recursive: true });
      if (!existsSync(container)) {
        const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-loop', '1', '-framerate', '24', '-i', image, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '3', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
          '-c:v', 'libx264', '-tune', 'stillimage', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', container], { timeout_ms: 120_000 });
        if (run.code !== 0) throw new MvRefusal('MV_CONTAINER_FAILED', `首帧容器生成失败：${run.stderr.slice(-300)}`, '检查 ffmpeg 和首帧图。');
      }
      const info = await probeFile(deps, container), text = keyframeReviewText(title, shot), sha = sha256Hex(readFileSync(container));
      writeFileSync(join(reviewDir, 'criteria.txt'), text.criteria);
      const materialId = await uploadVideo(deps, paths, projectId, `review_${shot.id}_kf${k}_${short(sha)}`, container, `${shot.id}-kf${k}-review.mp4`);
      const nodes = judgeNodes({ videoNode: `rv_${slug}_kf${k}_video`, judgeNode: `rv_${slug}_kf${k}_judge`, materialId, title: `${shot.id} 首帧第${k}版 审查容器（静态画面）`, judgeTitle: `${shot.id} 首帧第${k}版 双审（Gemini + Qwen）`, aspect: info.width < info.height ? '9:16' : '16:9', width: info.width, height: info.height, durationSeconds: info.seconds, goal: text.goal, criteria: text.criteria, refs: identityRefs(shot.references) });
      await applyIdempotentPatch(deps.api, projectId, nodes, `MV 镜头 ${shot.id} 首帧第${k}版审查节点`);
    } };
}
function windowSpec(deps: MvDeps, paths: RunPaths, projectId: string, title: string, aspect: '16:9' | '9:16', k: number): ReviewSpec {
  const dir = join(paths.window, `w${k}`);
  return { target: { kind: 'window', shot_id: null, version: null, index: k }, projectId, judgeNode: `win_w${k}_judge`, ledgerPrefix: `window:w${k}`, kind: 'window_review', reviewDir: join(dir, 'review'), runsFile: join(dir, 'review.json'), checks: WINDOW_REVIEW_CHECKS,
    async ensureNodes() {
      const prepared = join(dir, 'prepared.json'), container = join(dir, 'container.mp4');
      if (!existsSync(prepared) || !existsSync(container)) throw new MvRefusal('MV_WINDOW_NOT_PREPARED', `候选窗口 ${k} 还没有审查容器`, '先 acp mv window：它会切片、装容器并审查全部候选。');
      const info = readJsonFile(prepared), text = windowCriteria(title, info.seconds), w = aspect === '9:16' ? 756 : 1344, h = aspect === '9:16' ? 1344 : 756;
      const materialId = await uploadVideo(deps, paths, projectId, `window_w${k}_container`, container, `window-w${k}.mp4`);
      const nodes = judgeNodes({ videoNode: `win_w${k}_video`, judgeNode: `win_w${k}_judge`, materialId, title: `候选窗口 ${k} 审查容器（静态画面 + 母带切片）`, judgeTitle: `候选窗口 ${k} 音频双审（Gemini + Qwen）`, aspect, width: w, height: h, durationSeconds: info.seconds, goal: text.goal, criteria: text.criteria });
      await applyIdempotentPatch(deps.api, projectId, nodes, `MV 窗口候选 ${k} 审查节点`);
    } };
}

// ---- shot ledger update ------------------------------------------------------------------------------------------------------------
/** Copies a settled shot review (or the technical failures so far) into the shot ledger, where shotNextAction reads it. */
export function recordShotReview(paths: RunPaths, shotId: string, version: number, drive: ReviewDrive): void {
  const ledger = readShotLedger(paths, shotId);
  writeShotLedger(paths, { ...ledger, selected: drive.kind === 'settled' && ledger.selected?.version === version ? null : ledger.selected, versions: ledger.versions.map(v => {
    if (v.version !== version) return v;
    if (drive.kind === 'settled') return { ...v, review: { status: drive.receipt.status, verdict: drive.receipt.verdict, final_fail_checks: drive.receipt.final_fail_checks, consensus_score: drive.receipt.consensus_score, technical_failures: drive.receipt.technical_failures, report_sha256: drive.receipt.report_sha256 } };
    return { ...v, review: { ...v.review, technical_failures: Math.min(drive.technical_failures, TRIES) } };
  }) });
}

// ---- the command ----------------------------------------------------------------------------------------------------------------------
function view(paths: RunPaths, spec: ReviewSpec, receipt: MVReviewReceipt): Json {
  let nonPass: string[] = [];
  if (receipt.report_path && existsSync(join(paths.root, receipt.report_path))) nonPass = judge(readJsonFile(join(paths.root, receipt.report_path)), spec.checks).non_pass;
  return { status: receipt.status, verdict: receipt.verdict, final_fail_checks: receipt.final_fail_checks, consensus_score: receipt.consensus_score, technical_failures: receipt.technical_failures, non_pass_checks: nonPass, report_path: receipt.report_path, report_sha256: receipt.report_sha256, run_id: receipt.run_id, receipt_path: relPath(paths, join(spec.reviewDir, 'receipt.json')) };
}

export async function runMvReview(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot);
  const shotId = flagString(flags, 'shot'), version = flagInt(flags, 'version'), windowIndex = flagInt(flags, 'window'), assemblyIndex = flagInt(flags, 'assembly'), keyframe = flagString(flags, 'keyframe');
  const chosen = [shotId !== undefined || version !== undefined, windowIndex !== undefined, assemblyIndex !== undefined, keyframe !== undefined].filter(Boolean).length;
  if (chosen !== 1) throw new MvRefusal('MV_REVIEW_TARGET', '审查对象必须四选一：--shot S --version k、--window k、--assembly k、--keyframe S:k', '例如 acp mv review --run-root <R> --shot S1 --version 2');
  if ((shotId === undefined) !== (version === undefined)) throw new MvRefusal('MV_REVIEW_TARGET', '--shot 和 --version 必须同时给', '例如 --shot S1 --version 2');
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths);
  // A window is reviewed before any plan exists; every other object needs the frozen plan.
  const plan = windowIndex === undefined ? readFrozenPlan(paths) : null;
  if (state.aspect_ratio === null) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅', '先问用户画幅。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（16:9 或 9:16）。' });
  const findShot = (id: string): MVShotV2 => { const shot = plan!.shots.find(s => s.id === id); if (!shot) throw new MvRefusal('MV_UNKNOWN_SHOT', `方案里没有镜头 ${id}`, `镜头：${plan!.shots.map(s => s.id).join('、')}`); return shot; };

  let spec: ReviewSpec, afterSettled: (drive: ReviewDrive) => void = () => {};
  if (shotId !== undefined) {
    const shot = findShot(shotId), ledger = readShotLedger(paths, shotId);
    if (!ledger.versions.some(v => v.version === version)) throw new MvRefusal('MV_UNKNOWN_VERSION', `镜头 ${shotId} 没有第 ${version} 版（已取回的版本：${ledger.versions.map(v => v.version).join('、') || '无'}）`, '先 acp mv fetch / acp mv resume。');
    spec = shotSpec(deps, paths, project.project_id, lock.title, shot, version!);
    afterSettled = drive => { recordShotReview(paths, shotId, version!, drive); settleShots(paths, deps, {}); refreshRunState(paths, deps, readState(paths)); };
  } else if (assemblyIndex !== undefined) {
    if (!readAssemblyRecord(paths, assemblyIndex)) throw new MvRefusal('MV_NO_ASSEMBLY', `没有第 ${assemblyIndex} 版成片`, '先 acp mv assemble。');
    spec = assemblySpec(deps, paths, project.project_id, lock.title, plan!, assemblyIndex);
  } else if (windowIndex !== undefined) {
    if (!existsSync(join(paths.window, `w${windowIndex}`))) throw new MvRefusal('MV_UNKNOWN_WINDOW', `没有候选窗口 ${windowIndex}`, '先 acp mv window --dry-run 看候选列表。');
    spec = windowSpec(deps, paths, project.project_id, lock.title, state.aspect_ratio, windowIndex);
  } else {
    const match = /^([A-Za-z][A-Za-z0-9_-]{0,31}):(\d+)$/.exec(keyframe!);
    if (!match) throw new MvRefusal('MV_REVIEW_TARGET', `--keyframe 形如 S1:2（镜头:版本），收到 ${keyframe}`, '例如 --keyframe S1:1');
    spec = keyframeSpec(deps, paths, project.project_id, lock.title, findShot(match[1]!), Number(match[2]));
  }

  const runLock = acquireRunLock(paths, deps);
  try {
    const drive = await driveReview(deps, paths, spec);
    const target = spec.target;
    if (drive.kind !== 'busy' && drive.kind !== 'retry_later') afterSettled(drive);
    if (drive.kind === 'retry_later') {
      // Refused by a drain before any run was created: not a review attempt, not an unknown outcome. The same command, after the drain, starts the review.
      const again = sameCommand('review', flags);
      return { schema: SCHEMA, ok: false, state: 'retry_later', exit_code: 26, code: 'RUNTIME_MAINTENANCE', message: `Runtime 正在维护排空，审查没有开始（没有创建运行，不算一次审查，也不是结果未知）：${drive.reason}`, target: spec.target,
        fix: `排空结束后重跑同一条命令：${again}`, next: { actor: 'agent', action: 'retry_later', detail: 'Runtime 正在维护排空：稍后重跑同一条 acp mv review；acp service maintenance-status 看何时回到 normal。', command: again } };
    }
    if (drive.kind === 'busy') return { schema: SCHEMA, ok: true, state: 'in_progress', exit_code: 24, code: 'MV_REVIEW_BUSY', message: drive.reason, target,
      next: { actor: 'none', action: 'wait', detail: '审查只能串行（OMP 锁被占用）：稍后重跑同一条 acp mv review；已有的有效报告不会重审。' } };
    if (drive.kind === 'unknown') {
      setPhase(paths, deps, readState(paths), 'reconcile_required', { blocked_reason: `审查 ${spec.ledgerPrefix} 的结果未知（${drive.reason}）` }, 'review_unknown');
      return { schema: SCHEMA, ok: true, state: 'reconcile_required', exit_code: 25, code: 'MV_REVIEW_UNKNOWN', message: `审查结果未知：${drive.reason}`, target, ledger_id: drive.ledger_id, node_run_id: drive.node_run_id,
        next: { actor: 'agent', action: 'mv_reconcile', detail: `审查不会被重放：先运行 acp mv reconcile --run-root <run_root> --review ${drive.ledger_id} 查找原运行；查到结果后重跑同一条 acp mv review。` } };
    }
    const receipt = drive.receipt, block = view(paths, spec, receipt);
    if (target.kind === 'assembly') setPhase(paths, deps, readState(paths), 'final_reviewed', { blocked_reason: null }, 'assembly_reviewed');
    else if (target.kind === 'shot' && readState(paths).phase === 'reconcile_required') refreshRunState(paths, deps, readState(paths));
    const passed = receipt.status === 'completed' && receipt.verdict === 'pass';
    const next = passed ? done({ actor: 'cli', action: target.kind === 'assembly' ? 'mv_propose' : target.kind === 'shot' ? 'mv_status' : 'none', detail: '审查通过。' })
      : receipt.status === 'review_unavailable' ? { actor: 'cli' as const, action: 'rank_as_cannot_judge', detail: `审查技术失败 ${receipt.technical_failures} 次，记为 review_unavailable：排名时按 cannot_judge 处理。` }
      : { actor: 'cli' as const, action: 'mv_status', detail: `已记录模型结论 ${receipt.verdict}（未通过项：${(block.non_pass_checks as string[]).join('、') || '见报告'}）；不自动重做，技术核验后供人工最终接受。` };
    return { schema: SCHEMA, ok: passed, state: passed ? 'review_passed' : receipt.status === 'review_unavailable' ? 'review_unavailable' : 'review_not_passed', exit_code: passed ? 0 : 2, ...(passed ? {} : { code: receipt.status === 'review_unavailable' ? 'MV_REVIEW_UNAVAILABLE' : 'MV_REVIEW_NOT_PASSED' }),
      target, review: block, already_reviewed: !drive.fresh, next };
  } finally { runLock.release(); }
}
