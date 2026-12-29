import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CreateProjectInput, MusicCreateDefaults, MusicCreateOmpRunRecord, MusicCreativeOmpRequest, MusicCreativeOmpResponse, PlatformError, SongMaterialIdentity, canonicalCreativeJson, creativeWriterProofIdentity, creativeWriterGeneration, validateOmpEvents } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import { GraphService } from '../graph-service.ts';
import { assertRuntimeAcceptingNewWork } from '../runtime-maintenance.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { assertMusicModelHost, beginMusicModelReview } from './music-model-boundary.ts';
import { closeOrphanedCreativeOmp, creativeOmpLockAlive, creativeOmpTerminalEvidence, executeCreativeOmp, ompOverlay, resolveOmpCli, type OmpDeps } from './creative-omp-runner.ts';
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
function fail(message: string): never { throw new PlatformError('VALIDATION_FAILED', message, '保留原 label 的 events/run/lock，只恢复原回执；核对目标 Runtime、创作策略与冻结来源。', 422); }
function contained(root: string, path: string): string {
  let actual: string; try { actual = realpathSync(path); } catch { fail('创作目录或来源文件不存在'); }
  const rel = relative(root, actual!); if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) fail('创作目录或来源文件越过目标 Runtime'); return actual!;
}
function noLinks(root: string): void { for (const entry of readdirSync(root, {withFileTypes:true})) { if (entry.isSymbolicLink()) fail('创作目录含链接，须先显式迁移真实文件'); if (entry.isDirectory()) noLinks(join(root, entry.name)); } }
type Options = { assertOwned?: () => void; omp?: OmpDeps; repo?: string };
/** One fixed no-tools lead-writer session, using the existing creative policy and original run receipt. */
export class MusicCreativeOmpService {
  constructor(private readonly runtime: RuntimeService, private readonly options: Options = {}) {}
  async run(raw: unknown): Promise<MusicCreativeOmpResponse> {
    assertZeroPaidAllowed('omp_cli', 'MusicCreativeOmpService.run');
    const input = MusicCreativeOmpRequest.parse(raw), store = this.runtime.getStore();
    const database = store.db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')?.file;
    if (store.schemaMode !== 'versioned' || typeof database !== 'string' || !database) fail('创作执行要求目标 Runtime 的持久版本化数据库');
    const root = realpathSync(dirname(database)); if (realpathSync(input.data_root) !== root) fail('data_root 与目标 Runtime 不一致');
    const runRoot = contained(root, input.run_root); noLinks(runRoot);
    const creative = input.revision === null ? join(runRoot, 'creative') : join(runRoot, `revision-${input.revision}`, 'creative'), directory = contained(runRoot, join(creative, 'omp'));
    const prefix = (suffix: string) => join(directory, `${input.label}-${suffix}`), designPath = contained(runRoot, join(runRoot, 'creative', 'design.json'));
    const p = { prompt: prefix('prompt.txt'), events: prefix('events.jsonl'), stderr: prefix('stderr.txt'), run: prefix('run.json'), lock: prefix('omp.lock'), sessions: prefix('sessions'), overlay: join(directory, 'run-overlay.yml') };
    if (sha(readFileSync(designPath)) !== input.design_sha256 || sha(readFileSync(contained(directory, p.prompt))) !== input.prompt_sha256) fail('创作设计或prompt SHA变化');
    const policyPath = join(this.options.repo ?? repo, 'docs', 'music-qishui-douyin-policy.json');
    if (sha(readFileSync(policyPath)) !== input.policy_sha256) fail('创作policy不是目标 Runtime 当前固定策略');
    const policy = json(policyPath), lead = policy.creative_consensus?.lead_designer, selector = lead?.verified_selector;
    if (lead?.executor !== 'local_OMP' || lead?.silent_model_fallback_allowed !== false || typeof selector !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(selector)) fail('创作policy没有固定的无回退OMP主创配置');
    const defaults = MusicCreateDefaults.parse(json(join(this.options.repo ?? repo, 'docs', 'music-create-defaults.json')));
    const label = /^(draft|final|revise)(?:-r(\d+))?(?:-(\d+))?$/.exec(input.label)!;
    if ((input.revision !== null ? label[1] !== 'revise' : label[1] === 'revise') || Number(label[3] ?? 1) > defaults.omp.max_attempts_per_round) fail('创作label不属于当前版本或超过既有重试预算');
    if (existsSync(p.run)) {
      const run = MusicCreateOmpRunRecord.parse(json(p.run)); if (run.prompt_sha256 !== input.prompt_sha256 || run.model_selector !== selector) fail('原run回执绑定其他prompt或模型');
      const request = run.request_material ? SongMaterialIdentity.parse(run.request_material) : null;
      if (request && sha(this.runtime.readMaterialV2Bytes(request.material_id).bytes) !== request.sha256) fail('原创作请求CAS变化');
      return MusicCreativeOmpResponse.parse({ state: creativeOmpTerminalEvidence(run, p.events) ? 'executed' : 'unknown', project_id: run.project_id ?? null, request_material: request, run });
    }
    if (existsSync(p.lock) || existsSync(p.events)) {
      let alive = false; try { alive = creativeOmpLockAlive(json(p.lock)); } catch { /* Original unknown is observed, never resubmitted. */ }
      // A host that ended mid-run left the lock: the request is closed as interrupted (its receipt is terminal), never resubmitted under this label.
      const closed = alive ? null : closeOrphanedCreativeOmp(p, { selector, promptSha: input.prompt_sha256, now: () => new Date().toISOString() });
      if (closed) return MusicCreativeOmpResponse.parse({ state: 'executed', project_id: typeof closed.project_id === 'string' ? closed.project_id : null,
        request_material: closed.request_material ? SongMaterialIdentity.parse(closed.request_material) : null, run: closed });
      return MusicCreativeOmpResponse.parse({ state: alive ? 'in_progress' : 'unknown', project_id: null, request_material: null, run: null });
    }
    const labels = new Set(readdirSync(directory).flatMap(name => /^(.*?)\-(?:omp\.lock|events\.jsonl|run\.json)$/.exec(name)?.slice(1) ?? []));
    for (const previousLabel of labels) {
      const prior = join(directory, `${previousLabel}-run.json`);
      if (!existsSync(prior)) {
        const priorPaths = { ...p, prompt: join(directory, `${previousLabel}-prompt.txt`), events: join(directory, `${previousLabel}-events.jsonl`), run: prior, lock: join(directory, `${previousLabel}-omp.lock`) };
        if (existsSync(priorPaths.prompt)) closeOrphanedCreativeOmp(priorPaths, { selector, promptSha: sha(readFileSync(priorPaths.prompt)), now: () => new Date().toISOString() });
      }
      if (!existsSync(prior) || !creativeOmpTerminalEvidence(MusicCreateOmpRunRecord.parse(json(prior)), join(directory, `${previousLabel}-events.jsonl`)))
        fail(`原label ${previousLabel} 没有终态证据，不能换label绕过未决创作请求`);
    }
    let retryOf: string | null = null;
    const attempt = Number(label[3] ?? 1);
    if (attempt > 1) {
      const base = label[2] ? `${label[1]}-r${label[2]}` : label[1]!;
      retryOf = attempt === 2 ? base : `${base}-${attempt - 1}`;
      const priorPath = join(directory, `${retryOf}-run.json`);
      if (!existsSync(priorPath) || existsSync(join(directory, `${retryOf}-response.json`))) fail('重试label没有已结束的技术失败前序');
      const previous = MusicCreateOmpRunRecord.parse(json(priorPath));
      if (previous.outcome === 'ok' && previous.validation?.ok !== false) fail('前序结果未失败，不能用新label重新请求');
    }
    assertRuntimeAcceptingNewWork(store, '音乐文本创作'); const owned = this.options.assertOwned ?? (() => assertMusicModelHost(database)); owned();
    const design = json(designPath), autoPath = join(runRoot, 'auto-state.json'), auto = existsSync(autoPath) ? json(autoPath) : null;
    const projectIds = [input.project_id, design.runtime_project_id, auto?.project_id].filter((v): v is string => typeof v === 'string' && !!v);
    if (new Set(projectIds).size > 1) fail('创作run的项目关联不一致');
    const graph = new GraphService(store), markerId = `creative_${sha(runRoot).slice(0,24)}`;
    const project = store.transaction(() => {
      const marked = this.runtime.listProjects().filter(p => graph.getGraph(p.project_id).nodes.some(n => n.id === markerId && n.params.creative_run_root === runRoot));
      if (marked.length > 1 || (marked[0] && projectIds[0] && marked[0].project_id !== projectIds[0])) fail('同一创作run绑定多个项目');
      const found = marked[0] ?? (projectIds[0] ? this.runtime.getProject(projectIds[0]) : null);
      if (found && found.status !== 'active') fail('创作项目不是活动状态');
      const chosen = found ?? this.runtime.createProject(CreateProjectInput.parse({ name: `歌曲创作·${String(design.title ?? design.song?.title ?? '未命名')}` }));
      const current = graph.getGraph(chosen.project_id);
      if (!current.nodes.some(n => n.id === markerId)) graph.applyGraphPatch(chosen.project_id, { base_revision: current.revision, note: '绑定音乐文字创作run', ops: [{ op: 'add_node', node: { id: markerId, title: '音乐文字创作', kind: 'material', ports: [], params: { type_id: 'material.text', mode: 'import', creative_run_root: runRoot, workbench_kind: 'music-creative-v1' } } }] });
      return chosen;
    });
    if (!design.runtime_project_id) { const temp = `${designPath}.${process.pid}.tmp`; writeFileSync(temp, JSON.stringify({ ...design, runtime_project_id: project.project_id }, null, 2) + '\n'); renameSync(temp, designPath); }
    if (existsSync(p.overlay) && readFileSync(p.overlay, 'utf8') !== ompOverlay(selector)) fail('原OMP overlay与固定无工具策略不一致');
    const cli = this.options.omp?.command?.file ?? resolveOmpCli();
    owned(); assertRuntimeAcceptingNewWork(store, '音乐文本创作');
    const release = beginMusicModelReview(store, `creative:${runRoot}:${input.revision}:${input.label}`, project.project_id);
    try {
      const material = this.runtime.registerMaterial({ project_id: project.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable', metadata_json: {}, bytes_base64: Buffer.from(JSON.stringify({ ...input, data_root: root, run_root: runRoot, project_id: project.project_id, selector, cli_sha256: sha(readFileSync(cli)) })).toString('base64') });
      const request = { material_id: material.material_id, sha256: material.sha256 };
      const run = await executeCreativeOmp({ directory, p, cli, selector, label: input.label, promptSha: input.prompt_sha256, timeoutMs: input.timeout_ms, stallMs: input.stall_ms,
        pollMs: defaults.omp.poll_s * 1000, retryOf, now: () => new Date().toISOString(), od: this.options.omp, binding: { project_id: project.project_id, request_material: request } });
      const terminal = run && creativeOmpTerminalEvidence(run, p.events);
      if (terminal) store.transaction(() => {
        const events = readFileSync(p.events), prompt = readFileSync(p.prompt, 'utf8');
        let check: ReturnType<typeof validateOmpEvents> | null = null;
        if (run!.exit_code === 0 && run!.outcome === 'ok') {
          try { check = validateOmpEvents(events.toString('utf8'), { selector, prompt }); } catch { /* Malformed model output remains a terminal receipt, never a proof. */ }
        }
        const proofSha = check?.ok ? sha(canonicalCreativeJson(creativeWriterProofIdentity({ provider: check.provider, observed_model: check.model, session_id: check.session, stop_reason: check.stopReason, usage: check.usage }))) : null;
        const generationSha = check?.ok && typeof check.parsed.style === 'string' && typeof check.parsed.lyrics_text === 'string'
          ? sha(canonicalCreativeJson(creativeWriterGeneration(check.parsed))) : null;
        const archived = this.runtime.registerMaterial({ project_id: project.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'durable', metadata_json: { creative_request_material_id: request.material_id }, bytes_base64: Buffer.from(JSON.stringify(run)).toString('base64') });
        store.db.prepare('INSERT INTO music_creative_omp_receipts(request_material_id,project_id,run_material_id,run_sha256,events_sha256,model_proof_sha256,generation_sha256) VALUES(?,?,?,?,?,?,?)')
          .run(request.material_id, project.project_id, archived.material_id, archived.sha256, sha(events), proofSha, generationSha);
      });
      return MusicCreativeOmpResponse.parse({ state: run ? (terminal ? 'executed' : 'unknown') : 'in_progress', project_id: project.project_id, request_material: request, run });
    } finally { release(); }
  }
}
