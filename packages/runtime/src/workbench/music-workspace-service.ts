import { GraphNode, MusicWorkbenchBindings, MusicWorkbenchCandidates, PlatformError, PrepareMusicCandidateInput, PreparedMusicCandidate, PrepareSimpleMusicCandidateInput, PreparedSimpleMusicCandidate, SimpleMusicCandidateRequest, CompleteSimpleMusicCandidateInput, NativeComfyPosthocArchive, type Song } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { GraphService } from '../graph-service.ts';
import { libraryDocSha256, type WorkflowService } from '../workflows/workflow-service.ts';
import type { ProductionPlanService } from '../tasks/production-plan-service.ts';
import { SongService } from '../music/song-service.ts';
import { SongProductionService } from '../music/song-production-service.ts';
import { SongCreativeFreezeService } from '../music/song-creative-freeze-service.ts';
import { creativeFreezeSha256 } from '../music/song-creative-freeze-service.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import {
  buildNativeComfyMusicNode, loadNativeComfyMusicBindings, nativeComfyMusicPins, nativeComfyBindingPins, NATIVE_COMFY_MUSIC_REASON, nativeComfyOverrides, nativeComfyTemplate, qualifyNativeComfyCloud,
  type NativeComfyMusicBinding, type NativeComfyMusicPins,
} from '../music/native-comfy-music-binding.ts';
import { createHash } from 'node:crypto';
import { readSimpleMusicCandidateInput, simpleMusicCandidateRequest } from '../music/simple-candidate-input.ts';
import { collectNativeComfyYuE2JobProof, collectNativeComfyYuE2SongVersionProof } from '../music/native-comfy-yue2-source-proof.ts';
import { OFFICIAL_YUE2_BINDING_ID } from '../music/official-yue2.ts';
import { prepareInstrumentalCandidate } from '../music/instrumental-candidate.ts';

const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原请求键和任务；核对来源，不自动新建付费尝试。', 409); };
type MusicRequest = ReturnType<typeof PrepareMusicCandidateInput.parse>;
export type MusicBindingIdentity = { binding_id: string; route: 'native'; region: 'cn' | 'international'; cloud_workflow_id: string; prompt_sha256: string | null;
  logical_workflow_id: string | null };
/** Prepare the existing song/render/source-review plan; provider submission stays in ProductionPlan and GraphJob. */
export class MusicWorkspaceService {
  private readonly qualifications = new Map<string, { song_id: string; version_id: string; job_id: string; fingerprint: string }>();
  /** `clients` and `nativePins` exist for CPU tests; the Runtime always uses the default client and the source-proof pins. */
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly workflows: WorkflowService,
    private readonly plans: ProductionPlanService, private readonly clients: RunningHubClientResolver = defaultRunningHubClient,
    private readonly nativePins: NativeComfyMusicPins = nativeComfyMusicPins()) {}

  private nativeBindings(): NativeComfyMusicBinding[] {
    return loadNativeComfyMusicBindings(this.runtime);
  }
  private pins(binding: NativeComfyMusicBinding) { return nativeComfyBindingPins(binding.binding_id, this.nativePins); }

  /**
   * Each binding `catalog()` can list, with its fixed region, cloud workflow, pinned prompt digest and the catalog `logical_workflow_id` as configured,
   * for the read-only binding evidence projection.
   */
  bindingIdentities(): MusicBindingIdentity[] {
    return this.nativeBindings().map(b => ({ binding_id: b.binding_id, route: 'native' as const, region: b.region,
      cloud_workflow_id: this.pins(b).libraries[b.region]?.cloud ?? '', prompt_sha256: this.pins(b).prompt_sha256, logical_workflow_id: b.logical_workflow_id ?? null }));
  }

  private nativeSource(binding: NativeComfyMusicBinding) {
    const doc = this.pins(binding).libraries[binding.region]?.doc;
    return this.workflows.findLibrarySources(binding.library_workflow_id, binding.library_revision).sources.find(s => s.doc_sha256 === doc) ?? null;
  }

  /** Re-hash source bytes and all proof inputs before reusing the expensive full-audio proof. */
  private qualificationFingerprint(binding: NativeComfyMusicBinding, identity: { song_id: string; version_id: string; job_id: string }): string {
    const db = this.runtime.getStore().db, songs = new SongService(this.runtime), song = songs.get(identity.song_id), version = songs.getVersion(identity.song_id, identity.version_id);
    const job = db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(identity.job_id);
    if (!job) return conflict('原生验收的原Job不存在');
    const runIds = JSON.parse(String(job.run_ids_json)) as string[];
    const runs = runIds.map(id => db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id));
    const providers = runIds.map(id => db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id));
    const source = this.nativeSource(binding);
    if (!source) return conflict('原生验收的固定库修订不存在');
    const template = this.workflows.getWorkflow(source.project_id, binding.library_workflow_id, binding.library_revision);
    const libraries = providers.map(provider => provider ? this.workflows.getWorkflow(song.project_id, String(provider.workflow_id), Number(provider.workflow_revision)) : null);
    if (libraries.some(library => !library || snapshotHash(library.io_schema) !== snapshotHash(template.io_schema)))
      return conflict('原生绑定的库输入输出与成功来源证明不一致');
    const materials = [...new Set(version.assets.flatMap(asset => [asset.material_id, ...asset.source_refs.map(ref => ref.material_id)]))].sort().map(id => ({
      descriptor: this.runtime.getMaterialV2(id), sha256: createHash('sha256').update(this.runtime.readMaterialV2Bytes(id).bytes).digest('hex'),
      lineages: db.prepare('SELECT * FROM material_lineages WHERE material_id=? ORDER BY lineage_id').all(id),
    }));
    return snapshotHash({ binding, pins: this.pins(binding), project: this.runtime.getProject(song.project_id), songs: songs.list(song.project_id), version, job, runs, providers,
      graphs: runs.map(run => run ? this.runtime.getStore().getGraphRevision(String(run.project_id), Number(run.graph_revision)) : null),
      template, libraries, materials });
  }

  private async nativeQualification(binding: NativeComfyMusicBinding) {
    const cached = this.qualifications.get(binding.binding_id);
    if (cached) {
      try { if (this.qualificationFingerprint(binding, cached) === cached.fingerprint) return cached; } catch { /* Re-derive from remaining intact sources. */ }
      this.qualifications.delete(binding.binding_id);
    }
    const db = this.runtime.getStore().db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_versions'").get()) return null;
    const candidates = db.prepare(`SELECT DISTINCT v.song_id,v.version_id,j.job_id FROM song_versions v
      JOIN graph_jobs j ON j.project_id=v.project_id JOIN json_each(CASE WHEN json_valid(j.run_ids_json) THEN j.run_ids_json ELSE '[]' END) r
      JOIN graph_provider_tasks p ON p.node_run_id=r.value
      WHERE j.status='succeeded' AND p.state='succeeded' AND p.provider='runninghub' AND p.workflow_id=? AND p.workflow_revision=?
      AND json_extract(CASE WHEN json_valid(p.receipt_json) THEN p.receipt_json ELSE '{}' END,'$.runninghub_site.region')=?
      AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(v.payload_json) THEN v.payload_json ELSE '{}' END,'$.assets') a
        WHERE json_extract(CASE WHEN json_valid(a.value) THEN a.value ELSE '{}' END,'$.label')='native_comfy_source_evidence')
      ORDER BY v.created_at DESC`).all(binding.library_workflow_id, binding.library_revision, binding.region) as Array<{ song_id: string; version_id: string; job_id: string }>;
    for (const identity of candidates) {
      try {
        const before = this.qualificationFingerprint(binding, identity);
        const proof = await collectNativeComfyYuE2SongVersionProof(this.runtime, identity.song_id, identity.version_id, identity.job_id);
        const pins = this.pins(binding), pin = pins.libraries[binding.region];
        if (!pin) continue;
        if (proof.source.region !== binding.region || proof.source.runninghub_workflow_id !== pin.cloud || proof.source.library_doc_sha256 !== pin.doc
          || proof.source.provider_prompt_sha256 !== pins.prompt_sha256 || proof.source.implementation_func_sha256 !== pins.func_sha256
          || this.qualificationFingerprint(binding, identity) !== before) continue;
        const verified = { ...identity, fingerprint: before };
        this.qualifications.set(binding.binding_id, verified);
        return verified;
      } catch { /* A damaged, incomplete or unrelated version cannot qualify this route. */ }
    }
    return null;
  }

  async catalog(): Promise<MusicWorkbenchBindings> {
    const native = await Promise.all(this.nativeBindings().map(async binding => {
      const source = this.nativeSource(binding);
      const official = binding.binding_id === OFFICIAL_YUE2_BINDING_ID;
      const proof = source && (binding.region === 'international' || official) ? await this.nativeQualification(binding) : null;
      return { binding_id: binding.binding_id, region: binding.region, workflow_id: binding.library_workflow_id, workflow_revision: binding.library_revision,
        preparation_ready: Boolean(source), simple_candidate_ready: Boolean(source) && ((!official && binding.region === 'cn') || proof !== null), reason: source ? (official ? 'YuE2官方原生节点链：音频和ABC两产物，无自定义Python加载或精度审计；先qualify真实生成，未观测精度不冒称已验证。' : NATIVE_COMFY_MUSIC_REASON)
          + (official ? proof ? `；原Job ${proof.job_id} 与版本 ${proof.version_id} 的两产物来源已重验，普通run可使用。` : '；尚无真实成功来源：沿当前冻结歌曲做首次qualify。' : binding.region === 'cn' ? '；普通run使用此已成功的CN原生节点链，创作未审核。' : proof
            ? `；国际原Job ${proof.job_id} 与版本 ${proof.version_id} 的三CAS来源已重验，普通run可优先使用。`
            : '；国际路线尚无完整成功来源证明：冻结创作后用 acp music-workspace qualify 准备一次验收，沿原Job完成并登记版本后再读 bindings。')
          : '缺少与原生固定摘要一致的工作流修订' };
    }));
    return MusicWorkbenchBindings.parse({ unavailable_reason: native.length ? null : '尚未配置原生YuE2绑定', bindings: native });
  }

  /** The plan is the one this preparation created (its idempotency key is the node id), so another plan reusing the node cannot make it ambiguous. */
  private result(projectId: string, node: GraphNode): PreparedMusicCandidate {
    const row = this.runtime.getStore().db.prepare('SELECT plan_id FROM production_plans WHERE project_id=? AND idempotency_key=?').get(projectId, node.id) as { plan_id: string } | undefined;
    const plan = row ? this.plans.get(row.plan_id) : null;
    if (!plan || plan.recipe_id !== 'music-produce-new-v2' || !plan.stages.some(stage => stage.definition.kind === 'node' && stage.definition.node_id === node.id)
      || typeof node.params.workbench_song_id !== 'string') conflict('候选与歌曲或制作计划没有唯一关联');
    const song = new SongService(this.runtime).get(node.params.workbench_song_id as string);
    if (song.project_id !== projectId) conflict('歌曲不属于当前项目');
    return PreparedMusicCandidate.parse({ song, node_id: node.id, plan });
  }

  list(projectId: string): MusicWorkbenchCandidates {
    this.runtime.getProject(projectId);
    return MusicWorkbenchCandidates.parse({ candidates: this.graph.getGraph(projectId).nodes
      .filter(node => typeof node.params.workbench_music_request_sha256 === 'string').map(node => this.result(projectId, node)) });
  }

  /** Ordinary candidates use the same fixed render and GraphJob; complete creative plans keep prepare() below. */
  async prepareSimple(projectId: string, raw: PrepareSimpleMusicCandidateInput): Promise<PreparedSimpleMusicCandidate> {
    assertZeroPaidAllowed('non_commercial_music_generation', 'MusicWorkspaceService.prepareSimple');
    return this.prepareNativeCandidate(projectId, raw, false);
  }

  /** An explicit one-candidate proof run; it grants no readiness and retains the normal freeze, round and paid submission gates. */
  async prepareQualification(projectId: string, raw: PrepareSimpleMusicCandidateInput): Promise<PreparedSimpleMusicCandidate> {
    assertZeroPaidAllowed('non_commercial_music_generation', 'MusicWorkspaceService.prepareQualification');
    return this.prepareNativeCandidate(projectId, raw, true);
  }

  private async prepareNativeCandidate(projectId: string, raw: PrepareSimpleMusicCandidateInput, qualification: boolean, full?: { input: MusicRequest; digest: string }): Promise<PreparedSimpleMusicCandidate> {
    const input = PrepareSimpleMusicCandidateInput.parse(raw), nodeId = 'music_simple_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const existing = this.graph.getGraph(projectId).nodes.find(node => node.id === nodeId);
    const songs = new SongService(this.runtime);
    if (existing) {
      const source = readSimpleMusicCandidateInput(this.runtime, projectId, existing)!;
      const request = simpleMusicCandidateRequest(existing, { music_candidate_input: source });
      if (!request || snapshotHash(request.input) !== snapshotHash(input)) conflict('同一个普通候选请求键的内容已改变');
      if (full && existing.params.workbench_music_request_sha256 !== full.digest) conflict('同一个完整准备请求键的内容已改变');
      return PreparedSimpleMusicCandidate.parse({ song: songs.get(request!.song_id), node_id: nodeId, input, creative_review: 'not_reviewed' });
    }
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    const available = (await this.catalog()).bindings.find(binding => binding.binding_id === input.binding_id);
    if (qualification && available?.simple_candidate_ready) return conflict('此原生绑定已有成功来源证明，请用普通 music-workspace run，不重复验收生成');
    if (!available || !(qualification || input.brief.kind === 'instrumental' ? available.preparation_ready : available.simple_candidate_ready) || input.region && available.region !== input.region) throw new PlatformError('ADAPTER_UNAVAILABLE',
      available?.reason ?? '普通音乐候选绑定不存在', qualification
        ? '运行 acp music-workspace bindings，选择 preparation_ready=true 且尚无成功证明的同区域原生绑定；先修正库修订，不手填验收结果。'
        : '运行 acp music-workspace bindings，选择simple_candidate_ready=true的同模型同区域原生绑定。', 503);
    const present = songs.list(projectId), prior = input.song_id ? songs.get(input.song_id) : present.length === 1 ? present[0]! : null;
    if (present.length > 1 && !input.song_id) conflict('项目存在多首歌曲，须明确song_id；不自动另建歌曲');
    if (prior && prior.project_id !== projectId) conflict('既有歌曲不属于目标项目');
    if (!prior && present.length) conflict('项目已有歌曲，不自动另建歌曲');
    // Production rules (spec section 1): the render must be the song's latest creative freeze, and the round must have room. Replays were answered above.
    new SongProductionService(this.runtime).assertPrepareAllowed(prior?.song_id ?? null, { brief: input.brief, lyrics: input.lyrics, freeze_sha256: input.freeze_sha256 });
    const binding = this.nativeBindings().find(binding => binding.binding_id === input.binding_id);
    if (!binding) return conflict('普通候选只使用已资格化的原生YuE2绑定');
    if (input.brief.kind === 'instrumental') {
      if (full || !prior) return conflict('纯音乐须先冻结创作，再用 music-workspace auto 提交普通候选');
      return prepareInstrumentalCandidate(this.runtime, this.graph, this.workflows, projectId, nodeId, input, prior, binding.region, this.clients);
    }
    const route = await this.nativeRoute(projectId, nodeId, input, binding, prior);
    const current = (await this.catalog()).bindings.find(entry => entry.binding_id === input.binding_id);
    const raced = this.graph.getGraph(projectId).nodes.find(node => node.id === nodeId);
    if (raced) return this.prepareNativeCandidate(projectId, input, qualification, full);
    if (!current || (qualification ? !current.preparation_ready || current.simple_candidate_ready : !current.simple_candidate_ready)
      || snapshotHash(this.nativeBindings().find(entry => entry.binding_id === input.binding_id) ?? null) !== snapshotHash(binding))
      return conflict('原生绑定或成功来源证明在准备期间改变，请重新读取 bindings；未建立候选');
    if (this.runtime.getProject(projectId).status !== 'active') conflict('目标项目在准备期间已归档，未建立歌曲或候选');
    this.assertNativeSong(projectId, prior);
    new SongProductionService(this.runtime).assertPrepareAllowed(prior?.song_id ?? null, { brief: input.brief, lyrics: input.lyrics, freeze_sha256: input.freeze_sha256 });
    if (full) this.assertFullDossier(projectId, prior!.song_id, full.input.dossier);
    return this.runtime.getStore().transaction(() => {
      const build = route.build();
      const song = prior ?? songs.create(projectId, { idempotency_key: `workbench:${nodeId}`, brief: input.brief });
      const request = SimpleMusicCandidateRequest.parse({ project_id: projectId, song_id: song.song_id, input, creative_review: 'not_reviewed', native_template: route.prompt });
      const material = this.runtime.registerMaterial({ project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project',
        bytes_base64: Buffer.from(JSON.stringify(request)).toString('base64'), metadata_json: { source: 'music_workspace_candidate', creative_review: 'not_reviewed' } });
      const node = build(nodeId, song.song_id, { material_id: material.material_id, sha256: material.sha256 });
      Object.assign(node.params, { workbench_song_id: song.song_id });
      if (full) Object.assign(node.params, { workbench_music_request_sha256: full.digest });
      const graph = this.graph.getGraph(projectId);
      this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops: [{ op: 'add_node', node }], note: '准备普通音乐候选：未做创作审核，提交沿用付费门禁' });
      if (full) this.plans.create(projectId, { idempotency_key: nodeId, recipe_id: 'music-produce-new-v2', mode: 'production',
        source_refs: [{ ...full.input.dossier, role: 'creative_dossier' }], stages: [
          { stage_id: 'source_review', capability_id: 'music.creative.preflight', kind: 'review', scope: 'source', depends_on: [] },
          { stage_id: 'render', capability_id: 'music.song', kind: 'node', node_id: nodeId, depends_on: ['source_review'] },
        ] });
      return PreparedSimpleMusicCandidate.parse({ song, node_id: nodeId, input, creative_review: 'not_reviewed' });
    });
  }

  async completeSimple(projectId: string, nodeId: string, raw: CompleteSimpleMusicCandidateInput) {
    const input = CompleteSimpleMusicCandidateInput.parse(raw), node = this.graph.getGraph(projectId).nodes.find(node => node.id === nodeId);
    if (!node) return conflict('原普通音乐候选不存在');
    const source = readSimpleMusicCandidateInput(this.runtime, projectId, node);
    if (!source) return conflict('目标节点不是普通音乐候选');
    const request = simpleMusicCandidateRequest(node, { music_candidate_input: source })!;
    const db = this.runtime.getStore().db, job = db.prepare('SELECT project_id,node_id,status,snapshot_json,run_ids_json FROM graph_jobs WHERE job_id=?').get(input.job_id);
    if (!job || job.project_id !== projectId || job.node_id !== nodeId || job.status !== 'succeeded') conflict('候选只登记同项目同节点成功的原Job');
    const snapshot = JSON.parse(String(job!.snapshot_json));
    if (snapshot.input_material_ids?.music_candidate_input !== source.material_id) conflict('原Job没有冻结对应普通候选输入');
    const runs = JSON.parse(String(job!.run_ids_json));
    const instrumental = node.params.instrumental_yue2_binding_id !== undefined;
    if (!Array.isArray(runs) || runs.length !== 1) conflict('普通候选的原始运行链不完整');
    if (instrumental && node.params.instrumental_stage !== 'music_instrumental') return conflict('写谱任务不能登记为音频版本');
    if (!instrumental && node.params.native_comfy_yue2_binding_id === undefined) return conflict('候选不是当前原生YuE2路线');
    if (!request.native_template) return conflict('原生候选缺少原始固定API模板');
    const archive = NativeComfyPosthocArchive.parse({ schema: 'acp-native-comfy-yue2-posthoc-evidence-v1', record_kind: 'posthoc_archive_not_provider_ack', api_prompt: request.native_template });
    const bytes = Buffer.from(JSON.stringify(archive)), digest = createHash('sha256').update(bytes).digest('hex');
    const metadata = { source: 'music_workspace_native_source', node_id: nodeId, job_id: input.job_id };
    const saved = db.prepare('SELECT material_id,sha256 FROM materials_v2 WHERE project_id=? AND sha256=? AND metadata_json=? ORDER BY rowid LIMIT 1')
      .get(projectId, digest, JSON.stringify(metadata));
    const archived = saved ? { material_id: String(saved.material_id), sha256: String(saved.sha256) } : this.runtime.registerMaterial({
      project_id: projectId, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project', bytes_base64: bytes.toString('base64'), metadata_json: metadata });
    const evidence = { material_id: archived.material_id, sha256: archived.sha256 };
    const proof = await collectNativeComfyYuE2JobProof(this.runtime, request.song_id, input.job_id, evidence);
    const version = new SongService(this.runtime).createVersion(request.song_id, { idempotency_key: `simple:${nodeId}:${input.job_id}`, brief: request.input.brief,
      lyrics: proof.lyrics, assets: proof.assets, usage: { subject: { kind: 'unknown', identity: 'music-workspace-candidate' }, purpose: 'research', description: '原生YuE2歌曲候选；许可未评估，待真人试听，不代表定稿或发行' },
      notes: `原生YuE2候选；creative_review=not_reviewed；原Job、固定字段、${proof.source.artifact_count}份产物CAS及完整原音已技术重验；无可恢复Plan，不是native17，许可未评估；未自动选版、定稿或发行。` });
    // The render's own facts (seed, the site it actually ran on and why, the freeze it carried) are kept for the production view.
    new SongProductionService(this.runtime).recordRender(version, { node_id: nodeId, job_id: input.job_id, seed: request.input.seed,
      site_reason: request.input.site_reason ?? null, freeze_sha256: creativeFreezeSha256(request.input.brief, request.input.lyrics) });
    return version;
  }

  async prepare(projectId: string, raw: PrepareMusicCandidateInput): Promise<PreparedMusicCandidate> {
    assertZeroPaidAllowed('non_commercial_music_generation', 'MusicWorkspaceService.prepare');
    const input = PrepareMusicCandidateInput.parse(raw), digest = snapshotHash(input), key = `full_${snapshotHash(input.idempotency_key)}`;
    const legacyId = 'music_' + snapshotHash(input.idempotency_key).slice(0, 24), nodeId = 'music_simple_' + snapshotHash(key).slice(0, 24);
    const nodes = this.graph.getGraph(projectId).nodes, existing = nodes.find(node => node.id === legacyId || node.id === nodeId && node.params.workbench_music_request_sha256 !== undefined);
    if (existing) {
      if (existing.params.workbench_music_request_sha256 !== digest) conflict('同一个准备请求键的内容已改变');
      return this.result(projectId, existing);
    }
    this.runtime.assertProjectWritable(projectId);
    // An unknown or removed binding is named first: it is a configuration fact, so the agent picks a current binding instead of chasing the freeze.
    if (!this.nativeBindings().some(binding => binding.binding_id === input.binding_id))
      throw new PlatformError('ADAPTER_UNAVAILABLE', '音乐执行绑定不存在', '运行 acp music-workspace bindings，选择原生YuE2绑定。', 503);
    const songs = new SongService(this.runtime), present = songs.list(projectId), song = input.song_id ? songs.get(input.song_id) : present.length === 1 ? present[0]! : null;
    if (song && song.project_id !== projectId) conflict('既有歌曲不属于目标项目');
    new SongProductionService(this.runtime).assertPrepareAllowed(song?.song_id ?? null, input);
    const freeze = new SongCreativeFreezeService(this.runtime).require(song!.song_id);
    this.assertFullDossier(projectId, song!.song_id, input.dossier);
    const prepared = await this.prepareNativeCandidate(projectId, { idempotency_key: key, binding_id: input.binding_id, song_id: song!.song_id,
      brief: input.brief, lyrics: input.lyrics, seed: input.seed, cfg_scale: input.cfg_scale, instance_type: input.instance_type, freeze_sha256: freeze.freeze_sha256 }, false, { input, digest });
    return this.result(projectId, this.graph.getGraph(projectId).nodes.find(node => node.id === prepared.node_id)!);
  }

  private assertFullDossier(projectId: string, songId: string, identity: MusicRequest['dossier']): void {
    const freeze = new SongCreativeFreezeService(this.runtime).require(songId);
    const source = this.runtime.getMaterialV2(identity.material_id), actual = this.runtime.readMaterialV2Bytes(identity.material_id);
    const evidence = JSON.parse(this.runtime.readMaterialV2Bytes(freeze.creative_evidence!.material_id).bytes.toString('utf8'));
    if ((source.project_id !== null && source.project_id !== projectId) || source.sha256 !== identity.sha256
      || createHash('sha256').update(actual.bytes).digest('hex') !== identity.sha256
      || createHash('sha256').update(evidence.dossier).digest('hex') !== identity.sha256) conflict('完整准备的档案不是此歌曲创作冻结核验的原档案');
  }

  /** The source proof binds the only Song of the Project, so this route refuses a project that has (or would get) a second Song. */
  private assertNativeSong(projectId: string, priorSong: Song | null): void {
    const present = new SongService(this.runtime).list(projectId);
    if (priorSong ? present.length !== 1 || present[0]!.song_id !== priorSong.song_id : present.length !== 0)
      conflict('原生Comfy YuE2路线要求项目内只有这一首歌；多歌项目请改用新项目');
  }

  /**
   * Everything the native source proof would check after generation, checked now: plus and cfg_scale 1, one Song per Project, the dossier's title/style/
   * lyrics, the pinned library digest, the fresh cloud graph and node catalog, and the 34-port template. Refusals create nothing (not even a library import):
   * the import is the returned step, run by prepare after its re-checks.
   */
  private async nativeRoute(projectId: string, nodeId: string, input: MusicRequest | ReturnType<typeof PrepareSimpleMusicCandidateInput.parse>, binding: NativeComfyMusicBinding, priorSong: Song | null, dossier?: Buffer)
    : Promise<{ prompt: Awaited<ReturnType<typeof qualifyNativeComfyCloud>>; build: () => (nodeId: string, songId: string, candidateInput?: { material_id: string; sha256: string }) => GraphNode }> {
    if (input.instance_type !== 'plus' || input.cfg_scale !== 1) conflict('原生Comfy YuE2路线只接受plus实例和cfg_scale=1；其他质量参数保持固定模板');
    this.assertNativeSong(projectId, priorSong);
    if ('dossier' in input) {
      let doc: { title?: unknown; generation_input?: { style?: unknown; lyrics?: unknown } } | null = null;
      try { doc = JSON.parse(dossier!.toString('utf8')); } catch { /* refused below */ }
      if (doc?.title !== input.brief.title || doc?.generation_input?.style !== input.brief.style || doc?.generation_input?.lyrics !== input.lyrics)
        conflict('创作档案的标题、风格或歌词与本次原生请求不一致');
    }
    const pins = this.pins(binding), pin = pins.libraries[binding.region], source = this.nativeSource(binding);
    if (!pin) return conflict('此原生协议未配置该区域');
    if (!source) return conflict('缺少与原生固定摘要一致的工作流修订');
    const template = this.workflows.getWorkflow(source.project_id, binding.library_workflow_id, binding.library_revision);
    const prompt = await qualifyNativeComfyCloud(binding, pins, this.clients);
    const overrides = nativeComfyOverrides(nativeComfyTemplate(template, prompt), { style: input.brief.style, lyrics: input.lyrics, seed: input.seed, prefix: `acp_${nodeId}` });
    return { prompt, build: () => {
      this.workflows.importLibraryWorkflow(projectId, { source_project_id: source.project_id, workflow_id: binding.library_workflow_id, revision: binding.library_revision, expected_doc_sha256: pin.doc });
      const library = this.workflows.getWorkflow(projectId, binding.library_workflow_id, binding.library_revision);
      if (libraryDocSha256(library.doc) !== pin.doc || snapshotHash(library.io_schema) !== snapshotHash(template.io_schema)) conflict('导入的原生工作流修订与固定摘要不一致');
      return (id, songId, candidateInput) => GraphNode.parse(buildNativeComfyMusicNode({ node_id: id, title: input.brief.title, binding, pins, library, overrides,
        ...('dossier' in input ? { dossier_material_id: input.dossier.material_id } : { candidate_input: candidateInput }), song_id: songId }));
    } };
  }
}
