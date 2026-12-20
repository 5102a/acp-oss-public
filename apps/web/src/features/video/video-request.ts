/**
 * 视频工作区的纯逻辑：按镜头整理样片与成片、工作版、样片认可状态，以及认可后的成片阶段状态和交接口令。
 *
 * 一个镜头只生成一次，约1MP（短边768，竖屏 768×1344）。用户认可其中一条样片后，样片就是成片：Agent 把它登记为成片，不再重新生成，不额外付费。页面只负责“认可”这一个用户决定；
 * 准备成片、提交生成和付费都是 Agent 的步骤，页面不做。工作版只标记这一镜头当前用哪一条，不代表认可。
 */
import { MOTION_PROMPT_FIX, MOTION_PROMPT_REQUIRED, RunVideoWorkspaceInput, type VideoBindingCatalog, type VideoInputMode, type VideoStage, type VideoWorkspaceView } from '@acp/contract/video/workspace';
import type { MaterialDescriptor } from '@acp/contract';
export type { VideoInputMode } from '@acp/contract/video';
import { HUMAN_ONLY_MESSAGE } from '../../human-only.ts';
import type { UsageEstimate } from '../workbench/UsageLine.tsx';

export const FIRST_FRAME_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const MAX_FIRST_FRAME_BYTES = 20 * 1024 * 1024;
export type VideoCandidate = VideoWorkspaceView['candidates'][number];
export type PreparedNode = VideoWorkspaceView['prepared'][number];
export type VideoApproval = VideoWorkspaceView['sample_approvals'][number];
export type VideoShotStage = VideoWorkspaceView['shots'][number];
export const MODE_LABEL: Record<VideoInputMode, string> = { first_frame: '首帧生成', text: '纯文本生成', reference_video: '图片与参考视频生成' };
export const PROMPT_MODE_NOTE = {
  direct: '使用本次固定的提示词生成', captioner: '提示词先经云端理解、改写，再用于生成',
  auto_reference: '从图片与参考视频自动生成提示词，不接收额外文字',
} as const;
export const SAMPLE_STAGE: VideoStage = 'sample';
export const FINAL_STAGE: VideoStage = 'final';

/** Only registered project/public materials may be handed to the Agent; the Runtime verifies their bytes again before preparing. */
export function referenceVideoInput(projectId: string, binding: VideoBindingCatalog['bindings'][number], source: MaterialDescriptor, video: MaterialDescriptor, prompt: string) {
  if (!binding.ready || binding.input_mode !== 'reference_video') throw new Error('当前方案不是已就绪的参考视频路线，请刷新后重选。');
  for (const [material, type, label] of [[source, 'image', '参考图片'], [video, 'video', '参考视频']] as const) {
    if (material.project_id !== null && material.project_id !== projectId) throw new Error(`${label}不属于当前项目或公共素材库。`);
    if (material.type_id !== type || !material.mime_type.startsWith(`${type}/`)) throw new Error(`${label}的素材类型不正确。`);
  }
  if (binding.prompt_mode === 'auto_reference' ? Boolean(prompt.trim()) : !prompt.trim()) throw new Error(binding.prompt_mode === 'auto_reference'
    ? '本路线自动理解参考素材，提示词必须留空。'
    // A direct reference-video route has no describe node: the six-part prompt is the agent's to write.
    : binding.prompt_mode === 'direct' ? `请填写提示词：${MOTION_PROMPT_REQUIRED}。${MOTION_PROMPT_FIX}` : '请填写提示词；云端改写路线会先理解、改写这段文字。');
  return RunVideoWorkspaceInput.parse({ binding_id: binding.binding_id, input_mode: 'reference_video', prompt, prompt_format: binding.prompt_mode === 'direct' ? 'standard' : 'natural_language',
    source: { material_id: source.material_id, sha256: source.sha256 }, reference_video: { material_id: video.material_id, sha256: video.sha256 } });
}

export type ShotRow = { shot_id: string; shot_title: string; working: { material_id: string; sha256: string } | null; working_missing: boolean;
  candidates: Array<VideoCandidate & { number: number; is_working: boolean }>; prepared: PreparedNode[];
  /** The sample and final stages of this shot (the final is generated only after the user approved a sample). */
  stages: VideoShotStage | null;
  /** Every approval recorded for this shot's samples, newest first; `approval` is the one the Runtime currently counts. */
  approvals: VideoApproval[]; approval: VideoApproval | null };
export type ShotCandidate = ShotRow['candidates'][number];

/** Every shot of the work, in the order it was prepared: its candidates (newest first, numbered oldest = #1), its prepared nodes, stages, approvals and working version. */
export function shotsOf(view: VideoWorkspaceView): ShotRow[] {
  const order: string[] = [], seen = new Set<string>();
  const add = (id: string) => { if (!seen.has(id)) { seen.add(id); order.push(id); } };
  view.prepared.forEach(item => add(item.shot_id));
  [...view.candidates].reverse().forEach(item => add(item.shot_id));
  Object.keys(view.selected_shots).forEach(add);
  view.shots.forEach(item => add(item.shot_id));
  return order.map(shotId => {
    const candidates = view.candidates.filter(item => item.shot_id === shotId), prepared = view.prepared.filter(item => item.shot_id === shotId);
    const working = view.selected_shots[shotId] ?? null;
    const isWorking = (item: VideoCandidate) => working !== null && working.material_id === item.material_id && working.sha256 === item.sha256;
    const stages = view.shots.find(item => item.shot_id === shotId) ?? null;
    const approvals = view.sample_approvals.filter(item => item.shot_id === shotId).sort((a, b) => b.created_at.localeCompare(a.created_at));
    const approval = (stages?.approved_sample ? approvals.find(item => item.approval_id === stages.approved_sample!.approval_id) : null) ?? null;
    return { shot_id: shotId, shot_title: stages?.shot_title ?? candidates[0]?.shot_title ?? prepared[0]?.shot_title ?? shotId, working,
      working_missing: working !== null && !candidates.some(isWorking),
      candidates: candidates.map((item, index) => ({ ...item, number: candidates.length - index, is_working: isWorking(item) })), prepared, stages, approvals, approval };
  });
}

export const samplesOf = (shot: ShotRow): ShotCandidate[] => shot.candidates.filter(item => item.stage !== FINAL_STAGE);
export const finalsOf = (shot: ShotRow): ShotCandidate[] => shot.candidates.filter(item => item.stage === FINAL_STAGE);

/** What the approve button of one sample does: approved already, available, blocked because another sample of this shot is approved, or hidden (not a sample). */
export type ApproveState =
  | { kind: 'approved'; approval: VideoApproval }
  | { kind: 'available' }
  | { kind: 'other_approved'; approval: VideoApproval }
  | { kind: 'not_a_sample' };
export function approveStateOf(shot: ShotRow, candidate: ShotCandidate): ApproveState {
  if (candidate.stage === FINAL_STAGE) return { kind: 'not_a_sample' };
  const own = shot.approvals.find(item => item.node_run_id === candidate.node_run_id);
  if (own) return { kind: 'approved', approval: own };
  if (shot.approval) return { kind: 'other_approved', approval: shot.approval };
  return { kind: 'available' };
}

/** The final stage after the user's approval: waiting for the agent, being generated, or done. Null while no sample of the shot is approved. */
export type FinalStatus =
  | { phase: 'waiting_agent'; text: string; command: string }
  | { phase: 'in_flight'; text: string }
  | { phase: 'done'; text: string };
export function finalStatusOf(shot: ShotRow, workName: string): FinalStatus | null {
  const stages = shot.stages, approval = shot.approval;
  if (stages?.final) return { phase: 'done', text: `成片已定：${stages.final.width}×${stages.final.height}（你认可的样片直接定为成片，没有重新生成，不额外付费）` };
  if (stages?.final_in_flight) return { phase: 'in_flight', text: '成片生成中：Agent 已提交，完成后会出现在下面“成片”里' };
  if (!approval) return null;
  return { phase: 'waiting_agent', text: `你已认可样片（${approval.final_size.width}×${approval.final_size.height}）：它直接定为成片，不再重新生成、不额外付费；等 Agent 登记成片`, command: finalHandoffLine(workName, shot.shot_title, approval) };
}
/** The line the user pastes to the Agent after approving; the page never prepares or submits the final itself. */
export function finalHandoffLine(workName: string, shotTitle: string, approval: Pick<VideoApproval, 'approval_id'>): string {
  return `继续：为视频作品「${workName}」镜头 ${shotTitle} 登记成片（认可的样片直接定为成片，approval_id ${approval.approval_id}）`;
}
/** The final's cost as the usage line shows it (0 coins: the approved sample is the final); undefined when the Runtime sends none. */
export function finalEstimateOf(stages: VideoShotStage | null): UsageEstimate | undefined {
  const estimate = stages?.final_estimate;
  return estimate ? { coins: estimate.expected_coins, basis: estimate.note, label: '成片' } : undefined;
}

/** "已用 n（样片 a / 成片 b）· 累计 X 币" of the work: the Runtime's own counts when it sends them, else the successful candidates on the page (coins then stay unknown). */
export function videoUsageOf(view: VideoWorkspaceView) {
  const usage = view.usage;
  const samples = usage?.samples ?? view.candidates.filter(item => item.stage !== FINAL_STAGE).length, finals = usage?.finals ?? view.candidates.filter(item => item.stage === FINAL_STAGE).length;
  return { used: samples + finals, detail: `样片 ${samples} / 成片 ${finals}`, coinsTotal: usage?.coins_total ?? null };
}

/** A refusal of the approve button in words: HUMAN_ONLY means the page carried no web credential. */
export function approvalFailure(error: unknown): string {
  const failure = error as { code?: unknown; message?: unknown; fix?: unknown } | null;
  if (failure?.code === 'HUMAN_ONLY') return HUMAN_ONLY_MESSAGE;
  const message = typeof failure?.message === 'string' && failure.message ? failure.message : String(error);
  return typeof failure?.fix === 'string' && failure.fix ? `${message} 处理建议：${failure.fix}` : message;
}

/** Resolve only this shot's run IDs; stale choices fall back to its current work and another candidate. */
export function videoComparePair(shot: ShotRow, chosen: [string | null, string | null]) {
  const left = shot.candidates.find(item => item.node_run_id === chosen[0]) ?? shot.candidates.find(item => item.is_working) ?? shot.candidates[0] ?? null;
  const right = shot.candidates.find(item => item.node_run_id === chosen[1] && item.node_run_id !== left?.node_run_id)
    ?? shot.candidates.find(item => item.node_run_id !== left?.node_run_id) ?? null;
  return [left, right] as const;
}

/** The selection the Runtime accepts: this shot, this exact candidate, at the revision the page shows. */
export function selectionFor(view: VideoWorkspaceView, candidate: VideoCandidate) {
  return { shot_id: candidate.shot_id, material_id: candidate.material_id, expected_revision: view.graph_revision };
}

const OUTPUT_LABEL: Record<string, string> = { video: '视频', latent: 'Latent', audio: '音频', last_frame: '尾帧' };
/** Every recorded output of a run, the video first; nothing is dropped. */
export function outputsOf(candidate: VideoCandidate): Array<{ port: string; label: string; material_id: string; sha256: string; mime_type: string }> {
  return Object.entries(candidate.outputs).sort(([a], [b]) => (a === 'video' ? -1 : b === 'video' ? 1 : a.localeCompare(b)))
    .map(([port, output]) => ({ port, label: OUTPUT_LABEL[port] ?? port, ...output }));
}

/** The latest GraphJob of a prepared node; failures and unknown outcomes stay with that job and the shared task view. */
export function jobOf(view: VideoWorkspaceView, nodeId: string): VideoWorkspaceView['jobs'][number] | null {
  return view.jobs.filter(job => job.node_id === nodeId).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] ?? null;
}

export function firstFrameProblem(file: { size: number; type: string }): string | null {
  if (!(FIRST_FRAME_MIME as readonly string[]).includes(file.type)) return `首帧只能是 PNG、JPEG 或 WebP 图片（当前：${file.type || '未知类型'}）`;
  if (!file.size) return '文件是空的';
  if (file.size > MAX_FIRST_FRAME_BYTES) return `图片 ${Math.ceil(file.size / 1024 / 1024)} MB，超过 ${MAX_FIRST_FRAME_BYTES / 1024 / 1024} MB 上限`;
  return null;
}

/** Only the newest read of the work still open may land; a slower read of an earlier moment or of another work is dropped. */
export function latestReads<T extends { project_id: string }>(openWork: () => string | null, land: (value: T) => void) {
  let seq = 0;
  return async (id: string, read: () => Promise<T>) => {
    const request = ++seq, value = await read();
    if (request === seq && openWork() === id && value.project_id === id) land(value);
  };
}

export const REGION_LABEL: Record<string, string> = { cn: '国内站', international: '国际站', local: '本机' };
export const JOB_LABEL: Record<string, string> = { queued: '排队中', running: '生成中', reconciling: '核对原任务', succeeded: '产物已到达', failed: '需要处理', canceled: '已取消' };
export const tasksHref = (projectId: string) => `/tasks?project_id=${encodeURIComponent(projectId)}`;
export const canvasHref = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/canvas`;
