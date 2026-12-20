import { createHash } from 'node:crypto';
import { pipelineStageJobs, pipelineStageStateFromJobs, pipelineJobLog, VideoPipelineStage, type GraphJob, type PipelineJobInput, type VideoWorkspaceView } from '@acp/contract';
import { videoConfigurationSha256 } from '@acp/adapter-comfyui';
import type { RuntimeService } from '../../../store.ts';
import { nearVideoSize } from './video-public-output.ts';
import { frozenVideoGate } from '../../../execution/local-inline.ts';

/** A real decode of a video, recorded when the approved sample was adopted as the shot's final. */
export type MeasuredVideo = { width: number; height: number; duration_seconds: number };

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const json = (value: unknown) => { try { return record(JSON.parse(String(value))); } catch { return null; } };
const timestamp = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const key = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

/**
 * Only persisted evidence proves a check ran. Preparation and a successful render do not prove authorization, geometry or human acceptance.
 * `adopted` holds the real decode of each adopted final, by the sample's run id.
 */
export function videoPipeline(runtime: RuntimeService, view: VideoWorkspaceView, adopted: ReadonlyMap<string, MeasuredVideo> = new Map()): VideoPipelineStage[] {
  const store = runtime.getStore(), db = store.db;
  const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  const nodes = new Map([...view.prepared, ...view.candidates].map(item => [item.node_id, { node_id: item.node_id, shot_id: item.shot_id, shot_title: item.shot_title }]));
  // Include failed/unknown attempts even when their editable canvas node was removed.
  for (const job of view.jobs) if (!nodes.has(job.node_id)) {
    const row = db.prepare('SELECT snapshot_json FROM graph_jobs WHERE job_id=?').get(job.job_id), snapshot = json(row?.snapshot_json);
    const revision = snapshot && store.getGraphRevision(view.project_id, Number(snapshot.graph_revision));
    const node = revision && (JSON.parse(revision.graph_json).nodes as Array<{ id: string; params: Record<string, unknown> }>).find(node => node.id === job.node_id);
    if (node && (node.params.workbench_video_candidate || node.params.workbench_motion_binding)) nodes.set(job.node_id, { node_id: job.node_id,
      shot_id: String(node.params.workbench_video_shot_id ?? node.params.workbench_motion_shot_id), shot_title: String(node.params.workbench_video_shot_title ?? node.params.workbench_motion_shot_title) });
  }
  return [...nodes.values()].flatMap(node => {
    const attempts = view.jobs.filter(job => job.node_id === node.node_id).sort((a, b) => a.created_at.localeCompare(b.created_at));
    return (attempts.length ? attempts : [null]).map((job: GraphJob | null, index) => {
      const providers = (job?.run_ids ?? []).map(runId => db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(runId));
      const gates = providers.map(provider => {
        const frozen = frozenVideoGate(json(provider?.receipt_json)), gate = frozen?.gate;
        return gate && frozen.sha256 === videoConfigurationSha256(gate) ? gate : null;
      });
      const gate = gates.length > 0 && gates.every(Boolean) ? gates[0] : null;
      const sample = view.candidates.find(candidate => candidate.node_id === node.node_id && candidate.stage === 'sample' && (!job || job.run_ids.includes(candidate.node_run_id)));
      const approval = sample && view.sample_approvals.find(item => item.node_run_id === sample.node_run_id && item.sample_sha256 === sample.sha256 && item.sample_material_id === sample.material_id);
      const final = approval && view.candidates.find(item => item.stage === 'final' && item.approval_id === approval.approval_id && item.material_id === sample!.material_id && item.sha256 === sample!.sha256);
      const payments = has('paid_submissions') ? (job?.run_ids ?? []).map(runId => db.prepare('SELECT decision,mode,deny_reason,submission_id FROM paid_submissions WHERE node_run_id=?').get(runId)) : [];
      const denied = payments.find(payment => payment?.decision === 'would_deny');
      // Audit mode records what enforcement would have refused and lets the run go on: an unenforced check, never an authorization, and nothing anyone can still do.
      const audited = denied?.mode === 'audit';
      const unknown = job?.status === 'reconciling' || providers.some(provider => !provider || provider.state === 'unknown' || provider.state === 'submitting' || job?.status === 'failed' && provider.state === 'submitted');
      const canRecover = job?.status === 'failed' && providers.length > 0 && providers.every(provider => provider?.provider === 'runninghub' && provider.external_task_id && /^[a-f0-9]{64}$/.test(String(provider.request_hash)));
      const recoverCommand = canRecover ? `'${JSON.stringify({ confirmed: true, original_tasks: providers.map(provider => ({ node_run_id: provider!.node_run_id, external_task_id: provider!.external_task_id, request_hash: provider!.request_hash })) }).replace(/'/g, "''")}' | acp graph reconcile-cloud ${job!.job_id} --input-file -` : null;
      const action: PipelineJobInput['action'] = recoverCommand && recoverCommand.length <= 2000 ? { kind: 'resume', label: '对账原任务（不重新生成）', command: recoverCommand }
        : job ? { kind: 'agent_command', label: '查看原任务身份', command: `acp graph provider-tasks ${job.job_id}` } : { kind: 'open', label: '查看已准备的节点', where: `/canvas?project_id=${encodeURIComponent(view.project_id)}` };
      const finished = job && ['succeeded', 'failed', 'canceled'].includes(job.status);
      const missingState = finished || unknown ? 'blocked' : 'queued';
      const make = (id: string, label: string, state: PipelineJobInput['state'], detail: string, extra: Partial<PipelineJobInput> = {}): PipelineJobInput => ({ id, label, state, detail: detail.slice(0, 1000), owner: 'system', ...extra });
      const metadata = sample ? record(runtime.getMaterialV2(sample.material_id).metadata_json) : null;
      const geometry = record(metadata?.public_video_geometry);
      const motion = record(metadata?.motion_output), motionSize = record(motion?.sample);
      const measured = geometry ?? (motion?.run_id === sample?.node_run_id && motion?.video_sha256 === sample?.sha256 ? motionSize : null) ?? (final ? adopted.get(final.node_run_id) ?? null : null);
      const width = Number(measured?.width), height = Number(measured?.height), params = record(gate?.parameters) ?? record(gate?.sample);
      const geometryPass = Boolean(sample && measured && Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
        && nearVideoSize(width, Number(params?.width)) && nearVideoSize(height, Number(params?.height)));
      // An own cloud route is not decoded at registration: the Runtime decodes the sample when it adopts the approved sample as the final.
      const decodedAtAdoption = Boolean(sample && gate && !measured && !final && !motion && gate.binding_family !== 'registered_public');
      const evidence = sample ? Object.entries(sample.outputs).slice(0, 16).map(([label, output]) => ({ material_id: output.material_id, sha256: output.sha256, label })) : [];
      const jobs: PipelineJobInput[] = [
        make('inputs', '来源 SHA、参考音轨时长与提示词', gate ? 'passed' : missingState, gate ? '原执行闸门已核对冻结来源和实际输入；详见原任务回执' : '没有完整的原执行输入闸门回执；准备节点不代表执行校验通过', { action }),
        make('binding', '执行绑定资格', gate ? 'passed' : missingState, gate ? '原提交保存了绑定与实际执行图的核验回执' : '等待执行时核验绑定资格；不使用今天的配置推断历史通过'),
        make('paid', '付费门禁', denied ? (audited ? 'skipped' : 'blocked') : payments.length && payments.every(payment => payment?.decision === 'allowed') ? 'passed' : missingState,
          denied ? (audited ? `审计模式只记录、不拦截：原账本 would_deny（${denied.deny_reason}），这次运行没有付费授权` : `原账本为 ${denied.mode} / would_deny：${denied.deny_reason}；已运行不等于授权通过`)
            : payments.length && payments.every(Boolean) ? `原提交账本：${payments.map(payment => `${payment!.submission_id} / ${payment!.mode} / ${payment!.decision}`).join('；')}` : '尚无原提交的付费门禁账本，不推断已授权'),
        make('generate', '云端生成与产物登记', !job ? 'queued' : unknown ? 'blocked' : job.status === 'failed' ? 'failed' : job.status === 'canceled' ? 'canceled' : job.status === 'succeeded' ? sample ? 'passed' : 'blocked' : job.status === 'queued' ? 'queued' : 'running',
          !job ? '已准备，尚未提交生成' : unknown ? `原任务 ${job.job_id} 正在对账或结果未知；保留原身份，不重新提交` : job.error?.message ?? (sample ? `原任务 ${job.job_id} 已登记 ${Object.keys(sample.outputs).length} 个产物` : `原任务 ${job.job_id}：${job.status}${job.status === 'succeeded' ? '，缺少可核验的视频候选' : ''}`),
          { started_at: timestamp(job?.created_at), finished_at: timestamp(job?.finished_at), attempt: { n: job ? index + 1 : 0, max: null }, recoverable: Boolean(recoverCommand && recoverCommand.length <= 2000), action, evidence,
            ...(job?.error ? { log: pipelineJobLog([job.error.message, job.error.fix].filter(Boolean).join('\n')) } : {}) }),
        make('geometry', '产物真实几何校验', geometryPass ? 'passed' : decodedAtAdoption ? 'queued' : sample || finished ? 'blocked' : 'queued',
          geometryPass ? `真实解码回执 ${width}×${height}，与冻结尺寸一致` : decodedAtAdoption ? '定为成片时由 Runtime 解码实测尺寸；生成参数不算实测' : '没有与冻结尺寸一致的真实解码回执；不能把生成参数视为实测', { evidence }),
        make('approve', '你认可样片', approval ? 'passed' : sample ? 'waiting_user' : 'queued', approval ? `已记录本人认可 ${approval.approval_id}` : sample ? '请先预览，再通过原页面的确认步骤认可样片' : '等待可预览的样片',
          { owner: 'user', finished_at: timestamp(approval?.created_at), action: sample && !approval ? { kind: 'open', label: '去认可样片', where: `#vw-approve-${sample.node_run_id}` } : null }),
        make('adopt', '认可样片定为成片', final ? 'passed' : 'queued', final ? '已沿用认可样片的同一产物与 SHA，额外生成 0 次、费用 0 币' : approval ? '本人认可已登记，等待 Agent 沿用该样片登记成片；不重新生成' : '等待本人认可样片', { owner: 'agent', evidence: final ? [{ material_id: final.material_id, sha256: final.sha256, label: '成片（沿用样片）' }] : [] }),
      ];
      const built = pipelineStageJobs(jobs);
      return VideoPipelineStage.parse({ id: key(job?.job_id ?? node.node_id), label: `${node.shot_title} · ${job ? `尝试 ${index + 1}` : '待提交'}`, detail: job?.job_id ?? `节点 ${node.node_id} 仅已准备`, state: pipelineStageStateFromJobs(built.jobs) ?? 'pending', ...built });
    });
  });
}
