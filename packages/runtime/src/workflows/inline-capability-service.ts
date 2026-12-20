import { join } from 'node:path';
import { InlineCapabilityCatalog, InlineCapabilityEntry, InlineCapabilityQuery, PlatformError } from '@acp/contract';
import { RunningHubWorkflowOwnershipRejectedError, compilePlanSha256, compiledInlineCarrier } from '@acp/adapter-runninghub';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { INLINE_PLAN_DRIFT, PENDING_QUALIFICATION, inlineCompilePreview, siteCompileMessage } from '../execution/runninghub-inline.ts';
import { LOCAL_COMFY_DOWN_REASON } from '../execution/local-inline.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertRunningHubFrozenRequest } from '../execution/workflow-runner-cloud.ts';
import { capabilityInlineBindings, graphCanonicalSha256, graphJsonSha256, type CapabilityInlineBinding } from '../execution/capability-inline-graphs.ts';
import { singingProbeKit } from '../execution/singing-probe-kit.ts';
import { sopStageProbeKit } from '../execution/sop-stage-probe-kit.ts';
import { runtimeConfigDir } from '../system/runtime-config-dir.ts';
import { localGpuEnabled } from '../system/local-gpu.ts';
import { localCatalogSource, type LocalCatalogSource } from '../execution/local-inline.ts';
import { createHash } from 'node:crypto';
import type { RuntimeService } from '../store.ts';

type Qualification = NonNullable<InlineCapabilityEntry['qualification']>;
/** SHA-256 of a value's JSON text: how a local inline receipt hashes its compile plan and compiled prompt (the request digest is the canonical snapshot hash). */
const jsonSha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type InlineRouteMode = 'qualified' | 'probe';

/** The owned-workflows registry of a Runtime: an explicit file, `ACP_RUNNINGHUB_REGISTRY_FILE`, or `runninghub-owned-workflows.json` in the config folder next to its database; undefined without a persistent database. */
export function runtimeRegistryFile(runtime: RuntimeService, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const env = process.env.ACP_RUNNINGHUB_REGISTRY_FILE?.trim();
  if (env) return env;
  const file = runtime.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  return typeof file === 'string' && file ? join(runtimeConfigDir(file), 'runninghub-owned-workflows.json') : undefined;
}

/** The inline carrier the registry names for a site, or undefined (no registry, no carrier, unreadable): never throws. */
export function registeredInlineCarrier(registryFile: string | undefined, site: 'cn' | 'international'): string | undefined {
  if (!registryFile) return undefined;
  try { return compiledInlineCarrier(registryFile, site); } catch { return undefined; }
}

/**
 * Where a capability stands on a site (docs/plans/portable-runninghub-workflows-20261110.md, phase 2): the canonical graph is a repo resource; the evidence that it
 * works on the site is a succeeded inline run of exactly that graph there (its receipt names the graph hashes and the compile plan), so there is nothing to copy into
 * a config file and no second step after the probe. A run of an older plan (the compile rules or the site's node catalog changed since) is `drift` until it is run once more.
 * Nothing here submits or writes; the site is only asked for its node definitions.
 */
export class InlineCapabilityService {
  constructor(private readonly runtime: RuntimeService, private readonly clients: RunningHubClientResolver = defaultRunningHubClient, private readonly registryFile?: string,
    /** Where a local entry's node catalog is read from (the Runtime's own ComfyUI by default); tests pass a fake. */
    private readonly local: LocalCatalogSource = localCatalogSource()) {}

  /** The registry file of this Runtime (the same one the clients enforce): an explicit file, the environment's, or the config folder next to the database. */
  registry(): string | undefined { return runtimeRegistryFile(this.runtime, this.registryFile); }
  carrier(site: 'cn' | 'international'): string | undefined { return registeredInlineCarrier(this.registry(), site); }

  /** Succeeded inline runs of this binding and graph on its site, newest first, each one re-checked against its frozen receipt. */
  private qualifyingRuns(def: CapabilityInlineBinding, expected: string, canonical: string): Qualification[] {
    const store = this.runtime.getStore();
    if (!store.hasTable('graph_provider_tasks') || !store.hasTable('graph_node_runs')) return [];
    const rows = store.db.prepare(`SELECT p.node_run_id, p.external_task_id, p.receipt_json, p.request_hash, p.workflow_id, p.workflow_revision, p.updated_at, r.status AS run_status
        FROM graph_provider_tasks p LEFT JOIN graph_node_runs r ON r.node_run_id = p.node_run_id
        WHERE p.provider='runninghub' AND p.state='succeeded' AND json_valid(p.receipt_json) AND json_extract(p.receipt_json,'$.submit_mode')='inline'
          AND json_extract(p.receipt_json,'$.inline_graph_ref.kind')=? AND json_extract(p.receipt_json,'$.inline_graph_ref.binding_id')=?
        ORDER BY p.rowid DESC LIMIT 60`).all(def.kind, def.binding_id) as unknown as Array<{ node_run_id: string; external_task_id: string | null; receipt_json: string; request_hash: string; workflow_id: string; workflow_revision: number; updated_at: string | null; run_status: string | null }>;
    const runs: Qualification[] = [];
    for (const row of rows) {
      if (!row.external_task_id || row.run_status !== 'succeeded') continue;
      let receipt: Record<string, any>;
      try { receipt = JSON.parse(row.receipt_json) as Record<string, any>; assertRunningHubFrozenRequest(receipt, row.request_hash, row.workflow_id, row.workflow_revision); } catch { continue; }
      if (receipt.runninghub_site?.region !== def.site || receipt.provider_prompt_sha256 !== expected || receipt.canonical_graph_sha256 !== canonical
        || receipt.inline_graph_ref?.binding_id !== def.binding_id || typeof receipt.compile_plan_sha256 !== 'string') continue;
      runs.push({ node_run_id: row.node_run_id, external_task_id: row.external_task_id, observed_at: row.updated_at ?? '', compile_plan_sha256: receipt.compile_plan_sha256 });
    }
    return runs;
  }

  /** Succeeded local inline runs (this machine's ComfyUI, `comfyui.direct` receipts) of this binding and graph, newest first, each one checked against its frozen request. */
  private localQualifyingRuns(def: CapabilityInlineBinding, expected: string, canonical: string): Qualification[] {
    const store = this.runtime.getStore();
    if (!store.hasTable('graph_provider_tasks') || !store.hasTable('graph_node_runs')) return [];
    const rows = store.db.prepare(`SELECT p.node_run_id, p.external_task_id, p.receipt_json, p.request_hash, p.updated_at, r.status AS run_status
        FROM graph_provider_tasks p LEFT JOIN graph_node_runs r ON r.node_run_id = p.node_run_id
        WHERE p.provider='comfyui.direct' AND p.state='succeeded' AND json_valid(p.receipt_json) AND json_extract(p.receipt_json,'$.context.inline.submit_mode')='inline'
          AND json_extract(p.receipt_json,'$.context.inline.inline_graph_ref.kind')=? AND json_extract(p.receipt_json,'$.context.inline.inline_graph_ref.binding_id')=?
        ORDER BY p.rowid DESC LIMIT 60`).all(def.kind, def.binding_id) as unknown as Array<{ node_run_id: string; external_task_id: string | null; receipt_json: string; request_hash: string; updated_at: string | null; run_status: string | null }>;
    const runs: Qualification[] = [];
    for (const row of rows) {
      if (!row.external_task_id || row.run_status !== 'succeeded') continue;
      let context: Record<string, any>;
      try { context = (JSON.parse(row.receipt_json) as { context: Record<string, any> }).context; } catch { continue; }
      const inline = context?.inline as Record<string, any> | undefined;
      if (!inline || snapshotHash(context) !== row.request_hash || inline.target !== 'local' || inline.provider_prompt_sha256 !== expected || inline.canonical_graph_sha256 !== canonical
        || typeof inline.compile_plan_sha256 !== 'string' || jsonSha256(inline.compile_plan) !== inline.compile_plan_sha256 || jsonSha256(context.prompt) !== inline.compiled_workflow_sha256) continue;
      runs.push({ node_run_id: row.node_run_id, external_task_id: row.external_task_id, observed_at: row.updated_at ?? '', compile_plan_sha256: inline.compile_plan_sha256 });
    }
    return runs;
  }

  /**
   * A local entry: no carrier and no paid gate; usable only while the local GPU is switched on. The graph is compiled for this machine's node catalog; the evidence is a
   * succeeded local inline run of the same graph and plan. A listing never starts ComfyUI: with ComfyUI down an entry that has a run stays qualified (the run itself starts
   * ComfyUI and compiles again before anything is uploaded), one without a run is pending.
   */
  private async localStatus(def: CapabilityInlineBinding, base: Record<string, unknown>, graph: ReturnType<CapabilityInlineBinding['graph']>, expected: string, canonical: string): Promise<InlineCapabilityEntry> {
    const blocked = (reason: string, compile_problems: InlineCapabilityEntry['compile_problems'] = []) =>
      InlineCapabilityEntry.parse({ ...base, state: 'blocked', ready: false, reason, compile_plan_sha256: null, compile_problems, qualification: null });
    if (!localGpuEnabled()) return blocked('本机 GPU 未启用（ACP_LOCAL_GPU_ENABLED），本机路线不可用');
    const runs = this.localQualifyingRuns(def, expected, canonical);
    let preview;
    try { preview = await inlineCompilePreview(this.local, 'local', graph); }
    catch (error) {
      if (!(error instanceof PlatformError)) throw error;
      if (runs[0]) return InlineCapabilityEntry.parse({ ...base, state: 'qualified', ready: true, reason: LOCAL_COMFY_DOWN_REASON, compile_plan_sha256: runs[0].compile_plan_sha256, compile_problems: [], qualification: runs[0] });
      return InlineCapabilityEntry.parse({ ...base, state: 'pending', ready: false, reason: `本机 ComfyUI 当前读不到节点目录（${error.message}）；还没有本机成功运行`, compile_plan_sha256: null, compile_problems: [], qualification: null });
    }
    if (!preview.plan) return blocked(`原件图无法在本机 ComfyUI 上编译：${siteCompileMessage({ problems: preview.problems })}`, preview.problems.map(problem => ({ code: problem.code, node_id: problem.node_id, class_type: problem.class_type, ...(problem.input ? { input: problem.input } : {}), detail: problem.detail })));
    const plan = compilePlanSha256(preview.plan), current = runs.find(run => run.compile_plan_sha256 === plan);
    const okay = { ...base, compile_plan_sha256: plan, compile_problems: [] };
    if (current) return InlineCapabilityEntry.parse({ ...okay, state: 'qualified', ready: true, reason: '本机内联：平台原件图按本机 ComfyUI 节点目录编译预检通过，且已有本机该图、该编译计划的真实成功运行；免费，不过付费闸门；提交时再次校验', qualification: current });
    if (runs[0]) return InlineCapabilityEntry.parse({ ...okay, state: 'drift', ready: false, reason: INLINE_PLAN_DRIFT, qualification: runs[0] });
    return InlineCapabilityEntry.parse({ ...okay, state: 'pending', ready: false, reason: PENDING_QUALIFICATION, qualification: null });
  }

  async status(def: CapabilityInlineBinding): Promise<InlineCapabilityEntry> {
    const graph = def.graph(), expected = graphJsonSha256(graph), canonical = graphCanonicalSha256(graph);
    if (def.site === 'local') {
      const base = { kind: def.kind, binding_id: def.binding_id, logical_id: def.logical_id, site: def.site, title: def.title, carrier_workflow_id: null,
        expected_provider_prompt_sha256: expected, canonical_graph_sha256: canonical, probe: def.kind === 'singing' ? { ...def.probe, ...singingProbeKit(def, null) } : def.kind === 'sop_stage' ? { ...def.probe, ...sopStageProbeKit(def, null) } : def.probe };
      return this.localStatus(def, base, graph, expected, canonical);
    }
    const site = def.site;
    const carrier = this.carrier(site) ?? null;
    const base = { kind: def.kind, binding_id: def.binding_id, logical_id: def.logical_id, site: def.site, title: def.title, carrier_workflow_id: carrier,
      expected_provider_prompt_sha256: expected, canonical_graph_sha256: canonical, probe: carrier && def.kind === 'singing' ? { ...def.probe, ...singingProbeKit(def, carrier) } : carrier && def.kind === 'sop_stage' ? { ...def.probe, ...sopStageProbeKit(def, carrier) } : def.probe };
    const blocked = (reason: string, compile_problems: InlineCapabilityEntry['compile_problems'] = []) =>
      InlineCapabilityEntry.parse({ ...base, state: 'blocked', ready: false, reason, compile_plan_sha256: null, compile_problems, qualification: null });
    if (!carrier) return blocked(`登记表没有 ${def.site} 站的内联载体（compiled_inline.carriers.${def.site}），内联提交不可用`);
    const client = this.clients(site);
    try { client.assertWorkflowOwnership({ workflowId: carrier }); client.assertInlineSubmissionEnabled(carrier); }
    catch (error) {
      if (error instanceof RunningHubWorkflowOwnershipRejectedError) return blocked(`内联载体 ${carrier} 未通过登记表核验（${error.reason}）或 compiled_inline.enabled 未打开`);
      throw error;
    }
    let preview;
    try { preview = await inlineCompilePreview(client, site, graph); }
    catch (error) { if (error instanceof PlatformError) return blocked(error.message); throw error; }
    if (!preview.plan) return blocked(`原件图无法为 ${site} 站编译：${siteCompileMessage({ problems: preview.problems })}`, preview.problems.map(problem => ({ code: problem.code, node_id: problem.node_id, class_type: problem.class_type, ...(problem.input ? { input: problem.input } : {}), detail: problem.detail })));
    const plan = compilePlanSha256(preview.plan), runs = this.qualifyingRuns(def, expected, canonical), current = runs.find(run => run.compile_plan_sha256 === plan);
    const okay = { ...base, compile_plan_sha256: plan, compile_problems: [] };
    if (current) return InlineCapabilityEntry.parse({ ...okay, state: 'qualified', ready: true, reason: '内联提交：平台原件图按本站节点目录编译预检通过，且已有本站该图、该编译计划的真实成功运行；提交时再次校验', qualification: current });
    if (runs[0]) return InlineCapabilityEntry.parse({ ...okay, state: 'drift', ready: false, reason: INLINE_PLAN_DRIFT, qualification: runs[0] });
    return InlineCapabilityEntry.parse({ ...okay, state: 'pending', ready: false, reason: PENDING_QUALIFICATION, qualification: null });
  }

  async list(raw: unknown = {}): Promise<InlineCapabilityCatalog> {
    const query = InlineCapabilityQuery.parse(raw);
    const defs = capabilityInlineBindings().filter(def => (!query.kind || def.kind === query.kind) && (!query.site || def.site === query.site) && (!query.binding_id || def.binding_id === query.binding_id));
    return InlineCapabilityCatalog.parse({ capabilities: await Promise.all(defs.map(def => this.status(def))) });
  }

  /**
   * The entry a prepare path may use: `qualified` for normal work, or `probe` for the one run that qualifies it (a pending or drifted entry is allowed; a blocked one
   * never is, as it cannot even be compiled). Refuses before anything is created or submitted.
   */
  async require(def: CapabilityInlineBinding, mode: InlineRouteMode): Promise<InlineCapabilityEntry> {
    const entry = await this.status(def);
    if (entry.state === 'blocked') throw new PlatformError('GRAPH_CONFLICT', `内联路线不可用：${entry.reason}`, '修正登记表、站点节点目录或原件图后重新核验；本次没有外部提交。', 409);
    if (mode === 'qualified' && !entry.ready) throw new PlatformError('GRAPH_CONFLICT', `内联路线尚未资格化：${entry.reason}`, `在本站做一次探测运行（${def.probe.command}），或改用已保存工作流路线；本次没有外部提交。`, 409);
    return entry;
  }
}
