import { randomInt, randomUUID } from 'node:crypto';
import { PlatformError, SingerVoice, StartVoiceAuditionInput, VoiceAudition, VoiceAuditionView, type GraphPatchOp, type VoiceAuditionState, type WorkflowIOSchema } from '@acp/contract';
import { runningHubDefinitionSha256, type RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import type { Store } from '../db.ts';
import type { RuntimeService } from '../store.ts';
import type { GraphService } from '../graph-service.ts';
import type { WorkflowService } from '../workflows/workflow-service.ts';
import type { GraphJobService, GraphJobView } from '../graph-job-service.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { medianCoinsOfWorkflow } from '../execution/coin-history.ts';

/**
 * 音色试听 (user 2026-11-09): a short spoken clip of a person asset's designed voice. The voice text (timbre, range, style tags) and the person's description become the
 * Qwen3-TTS VoiceDesign instruction, read on RunningHub (international site first) through the public workflow registered for it; there is no reference audio.
 * Each start is one paid cloud task with a new seed, submitted through the graph job path so the paid gate applies like for any other run. The row is the durable
 * intent; the state shown is read from the graph job every time.
 */

export interface VoiceAuditionWorkflow {
  region: 'international' | 'cn';
  workflow_id: string;
  /** The definition registered for it (acp workflows register-public); a readback that differs is refused before anything is prepared. */
  definition_sha256?: string;
  label: string;
}
/** Registered 2026-11-09 (acp workflows register-public): RunningHub post 2017197843307569154, Text → Qwen3TTSVoiceDesign → SaveAudio. */
export const DEFAULT_VOICE_AUDITION_WORKFLOW: VoiceAuditionWorkflow = {
  region: 'international', workflow_id: '2017197843307569154', definition_sha256: '4407cea20a2d1b6993aef84119ffefc436d019fb6c9d134377c5cf7d97a2bfea', label: 'Qwen3-TTS 声音设计（RunningHub 国际站）',
};

type Row = {
  audition_id: string; asset_id: string; idempotency_key: string; voice_json: string; instruct: string; script: string; seed: number;
  project_id: string | null; node_id: string | null; job_id: string | null; audio_material_id: string | null; error: string | null; created_at: string; updated_at: string;
};
export interface VoiceAuditionOwner { get(id: string): { asset_id: string; category: string; name: string; appearance_brief: string; voice?: SingerVoice; output_purpose?: 'user' | 'debug' } }
/** The workflow's nodes this service writes and reads, found in the readback (never guessed by position). */
interface Mapping { instruct: { node: string; field: string }; script: { node: string; field: string }; seed: { node: string; field: string }; output: string }

const JOB_KEY_PREFIX = 'voice-audition:';
const SEED_MAX = 2 ** 31 - 1;
const nowIso = () => new Date().toISOString();
const unavailable = (message: string, fix: string): never => { throw new PlatformError('ADAPTER_UNAVAILABLE', message, fix, 503); };
const isLink = (value: unknown): value is [string, number] => Array.isArray(value) && value.length === 2 && typeof value[0] === 'string';

/** The VoiceDesign instruction: the voice the profile describes, as one natural-language description. */
export function auditionInstruction(person: { appearance_brief: string }, voice: SingerVoice): string {
  const brief = person.appearance_brief.replace(/\s+/g, ' ').trim().slice(0, 200);
  return [brief ? `人物：${brief}。` : '', `音色：${voice.timbre}。`, `音域：${voice.range}。`, `声音风格：${voice.style_tags.join('、')}。`,
    '没写年龄时是 18 到 24 岁年轻成年人的声音。用自然、清晰的普通话说话，语气贴合人物。'].join('');
}
/** The line the clip speaks: the same text for every person, with the name, so two voices can be compared. */
export function auditionScript(name: string): string {
  return `你好，我是${name.trim().slice(0, 20)}。这是我的声音试听：今天的风很温柔，我想把心里的那首歌，慢慢唱给你听。`;
}

/** Finds the instruction, script, seed and output nodes in a read-back VoiceDesign workflow; anything ambiguous is refused, nothing is guessed. */
export function mapVoiceDesignWorkflow(prompt: RunningHubWorkflowPrompt): Mapping {
  const entries = Object.entries(prompt);
  const designs = entries.filter(([, node]) => /VoiceDesign/i.test(node.class_type));
  const saves = entries.filter(([, node]) => /^SaveAudio/i.test(node.class_type));
  if (designs.length !== 1 || saves.length !== 1) unavailable('试听工作流的结构无法识别（需要正好一个声音设计节点和一个保存音频节点）', '核对登记的 RunningHub 工作流；没有提交任何任务。');
  const [designId, design] = designs[0]!;
  const texts = Object.entries(design.inputs).filter(([, value]) => isLink(value)).flatMap(([name, value]) => {
    // Only text nodes feeding the design node count (the model loader also has string widgets).
    const candidate = prompt[(value as [string, number])[0]], source = candidate && /text|string/i.test(candidate.class_type) && !/loader/i.test(candidate.class_type) ? candidate : undefined;
    const field = source ? Object.keys(source.inputs).find(key => typeof source.inputs[key] === 'string') : undefined;
    return source && field ? [{ name, node: (value as [string, number])[0], field }] : [];
  });
  const instructs = texts.filter(text => /instruct|desc|描述|指令|音色|声音|voice|提示/i.test(text.name));
  const scripts = texts.filter(text => !instructs.includes(text));
  if (texts.length !== 2 || instructs.length !== 1 || scripts.length !== 1) unavailable('试听工作流里分不清“声音描述”和“朗读文本”两个输入', '核对登记的 RunningHub 工作流；没有提交任何任务。');
  if (typeof design.inputs.seed !== 'number') unavailable('试听工作流的声音设计节点没有数值 seed', '核对登记的 RunningHub 工作流；没有提交任何任务。');
  return { instruct: { node: instructs[0]!.node, field: instructs[0]!.field }, script: { node: scripts[0]!.node, field: scripts[0]!.field }, seed: { node: designId, field: 'seed' }, output: saves[0]![0] };
}

/** A workflow document and named ports for the read-back graph: each port names its field by position in the node's own named widgets. */
function documentFor(prompt: RunningHubWorkflowPrompt, mapping: Mapping): { doc: Record<string, unknown>; io_schema: WorkflowIOSchema } {
  const widgets = (id: string) => Object.fromEntries(Object.entries(prompt[id]!.inputs).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)));
  const nodes = Object.keys(prompt).map(id => ({ id: Number(id), type: prompt[id]!.class_type, widgets_values_named: widgets(id) }));
  const port = (name: string, label: string, type: 'scalar.text' | 'scalar.number', at: { node: string; field: string }) => ({
    port: name, label, type, direction: 'in' as const, required: true, advanced: false, bind: { kind: 'widget' as const, node_id: Number(at.node), widget_index: Object.keys(widgets(at.node)).indexOf(at.field) } });
  return {
    doc: { nodes, links: [], extra: { acp: { usage: '音色试听：Qwen3-TTS VoiceDesign，按文字描述的声音朗读试听句' } } },
    io_schema: { inputs: [port('instruct', '声音描述', 'scalar.text', mapping.instruct), port('script', '朗读文本', 'scalar.text', mapping.script), port('seed', '随机种子', 'scalar.number', mapping.seed)],
      outputs: [{ port: 'audio', label: '试听音频', type: 'material.audio', direction: 'out', required: true, advanced: false, bind: { kind: 'artifact', node_id: Number(mapping.output), file_index: 0 } }] },
  };
}

export class VoiceAuditionService {
  private readonly store: Store;
  private readonly running = new Map<string, Promise<VoiceAudition>>();
  private readonly driving = new Set<string>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(private readonly runtime: Pick<RuntimeService, 'getStore' | 'createProject' | 'getProject'>, private readonly graph: Pick<GraphService, 'applyGraphPatch'>,
    private readonly workflows: Pick<WorkflowService, 'createWorkflow'>, private readonly jobs: Pick<GraphJobService, 'get' | 'submit'> & Partial<Pick<GraphJobService, 'subscribe'>>,
    private readonly owners: VoiceAuditionOwner, private readonly clients: RunningHubClientResolver = defaultRunningHubClient,
    private readonly workflow: VoiceAuditionWorkflow = DEFAULT_VOICE_AUDITION_WORKFLOW) {
    this.store = runtime.getStore();
    // A clip that finishes while nobody looks is still recorded and kept like the asset.
    this.unsubscribe = jobs.subscribe?.(job => { if (job.status === 'succeeded') this.settle(job); }) ?? (() => {});
  }
  close(): void { this.closed = true; this.unsubscribe(); }
  private ready(): boolean { return this.store.hasTable('asset_voice_auditions'); }

  view(assetId: string): VoiceAuditionView {
    const asset = this.owners.get(assetId), estimate = this.estimate();
    const reason = asset.category !== 'person' ? '只有人物资产有声音试听。' : !asset.voice ? '这个人物还没有声音设定：新建时勾选“生成音色”，或填写音色、音域、声音风格。' : !this.ready() ? '试听记录尚未迁移。' : null;
    const rows = this.ready() ? this.store.db.prepare('SELECT * FROM asset_voice_auditions WHERE asset_id=? ORDER BY created_at DESC, rowid DESC LIMIT 20').all(assetId) as unknown as Row[] : [];
    return VoiceAuditionView.parse({ asset_id: assetId, available: reason === null, reason, model_label: this.workflow.label, estimate_coins: estimate.median, estimate_samples: estimate.samples, auditions: rows.map(row => this.auditionOf(row)) });
  }
  private estimate() { try { return medianCoinsOfWorkflow(this.store.db, this.workflow.workflow_id, this.workflow.region); } catch { return { median: null, samples: 0 }; } }

  /** One paid clip. The same key returns the same audition and sends nothing again; a start that never reached the provider is carried on with its key. */
  start(assetId: string, raw: unknown): Promise<VoiceAudition> {
    const input = StartVoiceAuditionInput.parse(raw), key = input.idempotency_key;
    const known = this.running.get(key);
    if (known) return known;
    const work = this.begin(assetId, key).finally(() => { if (this.running.get(key) === work) this.running.delete(key); });
    this.running.set(key, work);
    return work;
  }

  private async begin(assetId: string, key: string): Promise<VoiceAudition> {
    if (!this.ready()) unavailable('试听记录尚未迁移', '应用数据库迁移 0087 后重试；没有提交任何任务。');
    const existing = this.store.db.prepare('SELECT * FROM asset_voice_auditions WHERE idempotency_key=?').get(key) as unknown as Row | undefined;
    if (existing) {
      if (existing.asset_id !== assetId) throw new PlatformError('IDEMPOTENCY_CONFLICT', '这个幂等键已用于另一个人物的试听', '新的试听使用新的幂等键。', 409);
      return existing.job_id || existing.audio_material_id ? this.auditionOf(existing) : this.drive(existing);
    }
    const asset = this.owners.get(assetId);
    if (asset.category !== 'person') throw new PlatformError('VALIDATION_FAILED', '只有人物资产可以生成声音试听', '选择一个人物档案。', 422);
    const voice = asset.voice ? SingerVoice.parse(asset.voice) : undefined;
    if (!voice) throw new PlatformError('VALIDATION_FAILED', '这个人物还没有声音设定', '新建时勾选“生成音色”，或填写音色、音域、声音风格后再试听。', 422);
    // A new key never adds a second paid clip while an earlier one is still on its way: wait for it, or read its state.
    const earlier = (this.store.db.prepare('SELECT * FROM asset_voice_auditions WHERE asset_id=? ORDER BY created_at DESC, rowid DESC LIMIT 5').all(assetId) as unknown as Row[]).map(row => this.auditionOf(row));
    const open = earlier.find(item => item.state === 'submitted' || item.state === 'running' || item.state === 'unknown');
    if (open) throw new PlatformError('TASK_NOT_RUNNABLE', open.state === 'unknown' ? `上一段试听的结果未知，可能已经扣费${open.error ? `：${open.error}` : ''}；没有提交新的试听。` : '上一段试听还在生成', `等它结束后再试：acp asset-generation voice-auditions ${assetId}`, 409);
    const at = nowIso(), row: Row = { audition_id: `voiceaud_${randomUUID()}`, asset_id: assetId, idempotency_key: key, voice_json: JSON.stringify(voice), instruct: auditionInstruction(asset, voice),
      script: auditionScript(asset.name), seed: randomInt(0, SEED_MAX), project_id: null, node_id: null, job_id: null, audio_material_id: null, error: null, created_at: at, updated_at: at };
    this.store.db.prepare(`INSERT INTO asset_voice_auditions(audition_id,asset_id,idempotency_key,voice_json,instruct,script,seed,project_id,node_id,job_id,audio_material_id,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.audition_id, row.asset_id, key, row.voice_json, row.instruct, row.script, row.seed, null, null, null, null, null, at, at);
    return this.drive(row);
  }

  /** Project, prepared node and job, each saved before the next, so a repeated request carries on where the last one stopped. */
  private async drive(start: Row): Promise<VoiceAudition> {
    let row = start;
    this.driving.add(row.audition_id);
    try {
      if (!row.project_id) {
        const debug = this.owners.get(row.asset_id).output_purpose === 'debug';
        row = this.save(row, { project_id: this.runtime.createProject({ name: `声音试听 · ${this.owners.get(row.asset_id).name}`.slice(0, 160), ...(debug ? { output_purpose: 'debug' } : {}) } as Parameters<RuntimeService['createProject']>[0]).project_id });
      }
      if (!row.node_id) row = this.save(row, { node_id: await this.prepare(row) });
      const existing = this.jobOfKey(row);
      const job = existing ?? await this.jobs.submit(row.project_id!, row.node_id!, JOB_KEY_PREFIX + row.audition_id);
      row = this.save(row, { job_id: job.job_id, error: null });
    } catch (error) {
      this.save(this.rowById(row.audition_id) ?? row, { error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      throw error;
    } finally { this.driving.delete(row.audition_id); }
    return this.auditionOf(row);
  }

  private async prepare(row: Row): Promise<string> {
    const client = this.clients(this.workflow.region), prompt = await client.getWorkflowPrompt(this.workflow.workflow_id);
    const digest = runningHubDefinitionSha256(prompt);
    if (this.workflow.definition_sha256 && digest !== this.workflow.definition_sha256)
      throw new PlatformError('GRAPH_CONFLICT', '试听工作流在 RunningHub 上已被作者修改，和登记的版本不一致', '核对新版本后重新登记（acp workflows register-public）；没有提交任何任务。', 409);
    const mapping = mapVoiceDesignWorkflow(prompt), { doc, io_schema } = documentFor(prompt, mapping);
    const nodeId = 'voice_audition';
    const workflow = this.workflows.createWorkflow(row.project_id!, { name: this.workflow.label, doc, io_schema });
    const node = { id: nodeId, kind: 'workflow' as const, title: '声音试听',
      params: { type_id: 'workflow.new', backend: 'runninghub', preferred_backend: 'runninghub', execution_backend: 'runninghub', workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
        runninghub_region: this.workflow.region, runninghub_workflow_id: this.workflow.workflow_id, expected_provider_prompt_sha256: digest,
        instance_overrides: { instruct: row.instruct, script: row.script, seed: row.seed }, voice_audition_id: row.audition_id, voice_audition_asset_id: row.asset_id },
      ports: [{ name: 'audio', kind: 'material.audio' as const, direction: 'out' as const, required: false }] };
    const ops: GraphPatchOp[] = [{ op: 'add_node', node }];
    this.graph.applyGraphPatch(row.project_id!, { base_revision: 0, ops, note: '准备声音试听；尚未提交生成' });
    return nodeId;
  }

  private jobOfKey(row: Row): { job_id: string } | undefined {
    return row.project_id ? this.store.db.prepare('SELECT job_id FROM graph_jobs WHERE project_id=? AND idempotency_key=?').get(row.project_id, JOB_KEY_PREFIX + row.audition_id) as { job_id: string } | undefined : undefined;
  }
  private rowById(id: string): Row | undefined { return this.store.db.prepare('SELECT * FROM asset_voice_auditions WHERE audition_id=?').get(id) as unknown as Row | undefined; }
  private save(row: Row, change: Partial<Pick<Row, 'project_id' | 'node_id' | 'job_id' | 'audio_material_id' | 'error'>>): Row {
    const next = { ...row, ...change, updated_at: nowIso() }, columns = Object.keys(change) as Array<keyof typeof change>;
    this.store.db.prepare(`UPDATE asset_voice_auditions SET ${columns.map(column => `${column}=?`).join(',')}${columns.length ? ',' : ''}updated_at=? WHERE audition_id=?`)
      .run(...columns.map(column => change[column] ?? null), next.updated_at, next.audition_id);
    return next;
  }
  private settle(job: GraphJobView): void {
    if (this.closed) return;
    try {
      if (!this.ready()) return;
      // The job may finish before its row saved the job id: the node's own params name the audition.
      const row = (this.store.db.prepare('SELECT * FROM asset_voice_auditions WHERE (job_id=? OR (project_id=? AND node_id=?)) AND audio_material_id IS NULL').get(job.job_id, job.project_id, job.node_id)) as unknown as Row | undefined;
      if (row) this.auditionOf(row);
    } catch { /* a view reads the same job again */ }
  }

  private auditionOf(saved: Row): VoiceAudition {
    let row = saved;
    if (!row.job_id && !row.audio_material_id) { const found = this.jobOfKey(row); if (found) row = this.save(row, { job_id: found.job_id, error: null }); }
    let state: VoiceAuditionState, error = row.error, audio = row.audio_material_id;
    if (audio) state = 'succeeded';
    else if (!row.job_id) {
      state = this.driving.has(row.audition_id) ? 'submitted' : 'failed';
      error ??= state === 'failed' ? '提交没有完成，没有创建云端任务；用同一个幂等键再提交一次即可继续。' : null;
    } else {
      let job: GraphJobView | undefined;
      try { job = this.jobs.get(row.job_id); } catch { job = undefined; }
      if (!job) { state = 'unknown'; error = `读不到原任务 ${row.job_id}；只读核对（acp graph job-get ${row.job_id}），不要重新提交。`; }
      else if (job.status === 'queued') state = 'submitted';
      else if (job.status === 'running') state = 'running';
      else if (job.status === 'reconciling') { state = job.error?.code === 'PROVIDER_SUBMISSION_UNKNOWN' ? 'unknown' : 'running'; if (state === 'unknown') error = job.error?.message ?? error; }
      else if (job.status === 'succeeded') {
        const output = job.outputs.audio;
        if (typeof output !== 'string' || !output || !this.store.getMaterialV2(output)) { state = 'failed'; error = '任务已成功，但没有可用的试听音频'; }
        else { state = 'succeeded'; audio = output; row = this.record(row, output); error = null; }
      } else if (job.status === 'failed') { state = job.error?.code === 'PROVIDER_OBSERVATION_EXHAUSTED' ? 'unknown' : 'failed'; error = job.error?.message ?? '生成失败'; }
      else { state = 'failed'; error = '任务已取消'; }
    }
    return VoiceAudition.parse({ audition_id: row.audition_id, asset_id: row.asset_id, state, audio_material_id: audio ?? null, voice: JSON.parse(row.voice_json), instruct: row.instruct, script: row.script,
      seed: row.seed, error: state === 'succeeded' ? null : error, project_id: row.project_id, job_id: row.job_id, created_at: row.created_at, updated_at: row.updated_at });
  }
  /** The clip belongs to the asset: kept past the 7-day expiry of generated outputs, like a chosen image. */
  private record(row: Row, audioId: string): Row {
    return this.store.transaction(() => {
      if (this.store.hasTable('generated_output_retention') && !(row.project_id && this.store.isDebugProject(row.project_id))) this.store.db.prepare('UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,?) WHERE material_id=? AND expired_at IS NULL').run(nowIso(), audioId);
      if (!row.project_id || !this.store.isDebugProject(row.project_id)) this.store.db.prepare("UPDATE materials_v2 SET retention_class='durable' WHERE material_id=?").run(audioId);
      return this.save(row, { audio_material_id: audioId, error: null });
    });
  }
}
