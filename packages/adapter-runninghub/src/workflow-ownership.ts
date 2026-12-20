import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

/**
 * The registered-workflows registry (docs/product-spec.md 4.3). Every workflow id RunningHub is asked to run must be listed here, pinned by its id and region:
 *  - `owned`: a workflow in the user's own workspace (the original entries; an entry without `kind` is `owned`);
 *  - `public_workflow`: a public RunningHub workflow the user chose to use, also pinned by the SHA-256 of its definition (the API-format prompt) read back when it was registered;
 *  - `ai_app`: a RunningHub AI app id, recorded and pinned by id. This repository has no AI-app submission API, so an AI app is registered but never admitted for a run.
 * An id that is not registered is refused before credentials or any HTTP request. The registry file keeps its original shape (`workflows[]` with region, workflow_id, name,
 * ownership, evidence); older files stay valid unchanged.
 */
export type RegisteredWorkflowKind = 'owned' | 'public_workflow' | 'ai_app';
export type WorkflowOwnership = 'verified_my_workspace' | 'verified_my_publications_editor';
export type WorkflowRegion = 'cn' | 'international';
const OWNERSHIPS: readonly string[] = ['verified_my_workspace', 'verified_my_publications_editor'];
const REGIONS: readonly string[] = ['cn', 'international'];
export interface OwnedWorkflowEntry {
  kind?: 'owned'; region: WorkflowRegion; workflow_id: string; name: string; ownership: WorkflowOwnership; evidence?: unknown; evidence_scope?: unknown;
}
export interface PublicWorkflowEntry {
  kind: 'public_workflow'; region: WorkflowRegion; workflow_id: string; name: string;
  /** SHA-256 of JSON.stringify(prompt) as read back when the workflow was registered; a later readback that differs is refused as drift. */
  definition_sha256: string; registered_at: string; reason?: string;
}
export interface AiAppEntry { kind: 'ai_app'; region: WorkflowRegion; workflow_id: string; name: string; registered_at: string; reason?: string }
export type RegisteredWorkflowEntry = OwnedWorkflowEntry | PublicWorkflowEntry | AiAppEntry;
/**
 * Compiled inline submission (docs/plans/portable-runninghub-workflows-20261110.md): the platform sends its own compiled graph in the `workflow` field next to a
 * carrier `workflowId`. It is a second, explicit key: `allow_inline_graph` keeps its literal `false` (a build that predates this key rejects any other value, so
 * rewriting it would block a rollback). `carriers` names the default carrier workflow of each site for cloning a binding onto it.
 */
export interface CompiledInlinePolicy { enabled: boolean; carriers?: { cn?: string; international?: string } }
export interface OwnedWorkflowPolicy {
  /** `account_owned_only` is the original file; `registered_workflows` is required as soon as a public workflow or AI app is listed. */
  mode: 'account_owned_only' | 'registered_workflows';
  allow_inline_graph: false;
  compiled_inline?: CompiledInlinePolicy;
  workflows: RegisteredWorkflowEntry[];
}
/** What the caller of `createTask` states about an inline `workflow`: the SHA-256 of the exact string it sends. */
export interface InlineAdmission { compiled_workflow_sha256: string }
export type RegisteredWorkflowPolicy = OwnedWorkflowPolicy;

export type OwnershipRejectionReason = 'registry_missing' | 'registry_invalid' | 'policy_invalid' | 'inline_graph' | 'workflow_not_owned' | 'ai_app_unsupported' | 'definition_drift';
/** Emitted by the local registry guard before credentials or the create request (a readback mismatch happens before any task exists too). */
export class RunningHubWorkflowOwnershipRejectedError extends Error {
  readonly evidence;
  constructor(readonly reason: OwnershipRejectionReason, message: string) {
    super(message);
    this.name = 'RunningHubWorkflowOwnershipRejectedError';
    this.evidence = { scope: 'local_pre_http_ownership_guard' as const, reason,
      provider_task_created: false as const, http_request_started: false as const };
  }
}

const ID = /^\d{12,25}$/, HASH = /^[a-f0-9]{64}$/;
export const entryKind = (entry: RegisteredWorkflowEntry): RegisteredWorkflowKind => entry.kind ?? 'owned';
function validEntry(entry: unknown, mode: string): entry is RegisteredWorkflowEntry {
  const w = entry as Partial<RegisteredWorkflowEntry & { definition_sha256: unknown; registered_at: unknown; ownership: unknown }> | null;
  if (!w || typeof w !== 'object' || !REGIONS.includes(String(w.region)) || typeof w.workflow_id !== 'string') return false;
  const kind = w.kind ?? 'owned';
  if (kind === 'owned') return OWNERSHIPS.includes(String(w.ownership));
  // A listed public workflow or AI app needs the registry to say so (fail closed for a file that only claims the original mode).
  if (mode !== 'registered_workflows' || !ID.test(w.workflow_id) || typeof w.name !== 'string' || !w.name.trim() || typeof w.registered_at !== 'string' || Number.isNaN(Date.parse(w.registered_at))) return false;
  if (kind === 'public_workflow') return typeof w.definition_sha256 === 'string' && HASH.test(w.definition_sha256);
  return kind === 'ai_app';
}
function validCompiledInline(value: unknown): boolean {
  if (value === undefined) return true;
  const policy = value as { enabled?: unknown; carriers?: unknown } | null;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || typeof policy.enabled !== 'boolean' || Object.keys(policy).some(key => !['enabled', 'carriers'].includes(key))) return false;
  if (policy.carriers === undefined) return true;
  const carriers = policy.carriers as Record<string, unknown> | null;
  return !!carriers && typeof carriers === 'object' && !Array.isArray(carriers) && Object.entries(carriers).every(([region, id]) => REGIONS.includes(region) && typeof id === 'string' && ID.test(id));
}
function assertPolicy(policy: OwnedWorkflowPolicy): void {
  if (!policy || !['account_owned_only', 'registered_workflows'].includes(policy.mode) || policy.allow_inline_graph !== false || !Array.isArray(policy.workflows) ||
      !validCompiledInline(policy.compiled_inline) || policy.workflows.some(w => !validEntry(w, policy.mode))) {
    throw new RunningHubWorkflowOwnershipRejectedError('policy_invalid', 'RunningHub ownership policy is invalid; submission blocked');
  }
}

/** The registered entry for this site and id (an id is unique per site), or undefined. */
export function matchRegisteredWorkflow(policy: OwnedWorkflowPolicy, region: string, workflowId: string | undefined): RegisteredWorkflowEntry | undefined {
  return workflowId ? policy.workflows.find(w => w.region === region && w.workflow_id === workflowId) : undefined;
}

/**
 * An inline `workflow` is admitted only as the compiled graph this platform built: the caller states the SHA-256 of the exact string it sends, that string must
 * hash to it, and the registry must have compiled inline submission switched on. A bare `workflow` (no statement) stays refused. The carrier `workflowId` is
 * checked by the caller's usual registry lookup.
 */
function assertInlineAdmitted(policy: OwnedWorkflowPolicy, request: { workflow?: unknown }, inline: InlineAdmission | undefined): void {
  const refuse = (message: string) => new RunningHubWorkflowOwnershipRejectedError('inline_graph', message);
  if (!inline) throw refuse('Inline workflow replacement is disabled. Save the editable graph in your own account and submit nodeInfoList.');
  if (typeof request.workflow !== 'string' || !HASH.test(String(inline.compiled_workflow_sha256)) || createHash('sha256').update(request.workflow).digest('hex') !== inline.compiled_workflow_sha256)
    throw refuse('Inline workflow replacement refused: the workflow string is not the compiled graph the caller stated (SHA-256 mismatch).');
  if (policy.compiled_inline?.enabled !== true) throw refuse('Inline workflow replacement refused: compiled inline submission is not enabled in the registered-workflows registry (compiled_inline.enabled).');
}

export function assertOwnedWorkflow(policy: OwnedWorkflowPolicy, region: string, request: { workflowId?: string; workflow?: unknown }, inline?: InlineAdmission): void {
  assertPolicy(policy);
  if (request.workflow != null) assertInlineAdmitted(policy, request, inline);
  const entry = matchRegisteredWorkflow(policy, region, request.workflowId);
  if (!entry) throw new RunningHubWorkflowOwnershipRejectedError('workflow_not_owned',
    `RunningHub workflow ${request.workflowId ?? '(missing)'} is not verified in your own ${region} workspace and is not a registered public workflow. Public workflows and fallback IDs that are not registered are blocked.`);
  if (entryKind(entry) === 'ai_app') throw new RunningHubWorkflowOwnershipRejectedError('ai_app_unsupported',
    `RunningHub id ${entry.workflow_id} is registered as an AI app; this platform has no AI-app submission API yet, so it cannot be run as a workflow.`);
}
/** Same guard under the name the registry now deserves. */
export const assertRegisteredWorkflow = assertOwnedWorkflow;

/** SHA-256 of a read-back workflow prompt, computed the way every qualification in this repo does (JSON.stringify of the API-format prompt). */
export const runningHubDefinitionSha256 = (prompt: unknown): string => createHash('sha256').update(JSON.stringify(prompt)).digest('hex');

/** A registered public workflow must still read back as the definition that was registered. Owned entries and AI apps carry no definition pin. */
export function assertRegisteredDefinition(policy: OwnedWorkflowPolicy, region: string, workflowId: string, readbackSha256: string): void {
  const entry = matchRegisteredWorkflow(policy, region, workflowId);
  if (entry && entryKind(entry) === 'public_workflow' && (entry as PublicWorkflowEntry).definition_sha256 !== readbackSha256) {
    throw new RunningHubWorkflowOwnershipRejectedError('definition_drift',
      `RunningHub public workflow ${workflowId} no longer reads back as the registered definition (registered ${(entry as PublicWorkflowEntry).definition_sha256.slice(0, 12)}, now ${readbackSha256.slice(0, 12)}); it changed upstream. Review it and register it again before running.`);
  }
}

export const DEFAULT_REGISTRY_FILE = (): string => {
  const repoRoot = resolve(process.env.ACP_REPO_ROOT?.trim() || fileURLToPath(new URL('../../../', import.meta.url)));
  const dataDir = resolve(repoRoot, process.env.ACP_DATA_DIR?.trim() || process.env.ACP_DATA_ROOT?.trim() || 'runtime-data/canvas-node-v2-real');
  const configDir = resolve(repoRoot, process.env.ACP_CONFIG_DIR?.trim() || join(existsSync(join(dataDir, 'config')) ? dataDir : dirname(dataDir), 'config'));
  return resolve(repoRoot, process.env.ACP_RUNNINGHUB_REGISTRY_FILE?.trim() || join(configDir, 'runninghub-owned-workflows.json'));
};
const regionOf = (host: string): WorkflowRegion => host.endsWith('.cn') ? 'cn' : 'international';
const isRunningHubHost = (host: string) => ['www.runninghub.cn', 'www.runninghub.ai'].includes(host);

function readPolicy(path: string): OwnedWorkflowPolicy {
  if (!existsSync(path)) throw new RunningHubWorkflowOwnershipRejectedError('registry_missing', 'RunningHub owned-workflow registry is missing; execution is blocked until your workspace ownership is verified.');
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new RunningHubWorkflowOwnershipRejectedError('registry_invalid', 'RunningHub owned-workflow registry could not be read as JSON; submission blocked'); }
}

export function enforceProjectWorkflowOwnership(baseUrl: string, request: { workflowId?: string; workflow?: unknown }, registryFile: string = DEFAULT_REGISTRY_FILE(), inline?: InlineAdmission): void {
  const host = new URL(baseUrl).hostname;
  if (!isRunningHubHost(host)) return;
  assertOwnedWorkflow(readPolicy(registryFile), regionOf(host), request, inline);
}

/**
 * Local pre-check of a compiled inline submission, before any upload: the registry has `compiled_inline.enabled` and lists the carrier on this site. The same facts
 * `createTask` checks again at the outbound boundary (plus the SHA of the final string, which does not exist yet here). A test base URL passes, like every guard here.
 */
export function enforceCompiledInlineEnabled(baseUrl: string, carrierWorkflowId: string, registryFile: string = DEFAULT_REGISTRY_FILE()): void {
  const host = new URL(baseUrl).hostname;
  if (!isRunningHubHost(host)) return;
  const policy = readPolicy(registryFile);
  assertPolicy(policy);
  if (policy.compiled_inline?.enabled !== true) throw new RunningHubWorkflowOwnershipRejectedError('inline_graph', 'Compiled inline submission is not enabled in the registered-workflows registry (compiled_inline.enabled).');
  assertOwnedWorkflow(policy, regionOf(host), { workflowId: carrierWorkflowId });
}

/** The registry's default carrier workflow for a site (`compiled_inline.carriers`), or undefined. Reads the file; no network. */
export function compiledInlineCarrier(registryFile: string, region: WorkflowRegion): string | undefined {
  const policy = readPolicy(registryFile);
  assertPolicy(policy);
  return policy.compiled_inline?.carriers?.[region];
}

/**
 * Called with every workflow prompt read back from a real RunningHub site: a registered public workflow whose definition changed is refused here, before any upload or task.
 * Anything not registered with a pin (owned workflows, an unreadable registry, a test base URL) passes: ownership itself is enforced by `enforceProjectWorkflowOwnership`.
 */
export function enforceRegisteredDefinition(baseUrl: string, workflowId: string, prompt: unknown, registryFile: string = DEFAULT_REGISTRY_FILE()): void {
  const host = new URL(baseUrl).hostname;
  if (!isRunningHubHost(host) || !existsSync(registryFile)) return;
  let policy: OwnedWorkflowPolicy;
  try { policy = JSON.parse(readFileSync(registryFile, 'utf8')); assertPolicy(policy); } catch { return; }
  assertRegisteredDefinition(policy, regionOf(host), workflowId, runningHubDefinitionSha256(prompt));
}

/** A registration the caller prepared: the workflow definition is read back by the caller, never typed in. */
export interface RegisterWorkflowInput { kind: 'public_workflow' | 'ai_app'; region: WorkflowRegion; workflow_id: string; name: string; reason?: string; now?: Date }
export function registeredEntry(input: RegisterWorkflowInput, readbackSha256?: string): PublicWorkflowEntry | AiAppEntry {
  if (!REGIONS.includes(input.region) || !ID.test(input.workflow_id) || !input.name.trim()) throw new RunningHubWorkflowOwnershipRejectedError('policy_invalid', 'A registration needs a site, a numeric RunningHub id and a name');
  const base = { region: input.region, workflow_id: input.workflow_id, name: input.name.trim(), registered_at: (input.now ?? new Date()).toISOString(), ...(input.reason ? { reason: input.reason } : {}) };
  if (input.kind === 'ai_app') return { kind: 'ai_app', ...base };
  if (!readbackSha256 || !HASH.test(readbackSha256)) throw new RunningHubWorkflowOwnershipRejectedError('policy_invalid', 'A public workflow is registered with the SHA-256 of the definition read back from RunningHub');
  return { kind: 'public_workflow', ...base, definition_sha256: readbackSha256 };
}

/**
 * Add one entry to the registry file (written atomically, nothing else in the file changes except `mode`, which becomes `registered_workflows`). The same id on the same
 * site is never listed twice, and an owned entry is never overwritten by a public one.
 */
export function addRegisteredWorkflow(file: string, entry: PublicWorkflowEntry | AiAppEntry): OwnedWorkflowPolicy {
  const raw = readPolicy(file) as OwnedWorkflowPolicy & Record<string, unknown>;
  assertPolicy(raw);
  if (matchRegisteredWorkflow(raw, entry.region, entry.workflow_id)) throw new RunningHubWorkflowOwnershipRejectedError('policy_invalid', `RunningHub id ${entry.workflow_id} is already registered on the ${entry.region} site`);
  const next = { ...raw, mode: 'registered_workflows' as const, workflows: [...raw.workflows, entry] };
  assertPolicy(next);
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'w' }); renameSync(temporary, file);
  return next;
}

/**
 * Register a public workflow: read its definition back through `client`, pin the SHA, write the entry. `client` is a site-bound RunningHub client (its host decides
 * the site and has to match `region`); the readback is the only network call.
 */
export async function registerPublicWorkflow(client: { baseUrl: string; getWorkflowPrompt(workflowId: string): Promise<unknown> }, file: string,
  input: Omit<RegisterWorkflowInput, 'kind'>): Promise<PublicWorkflowEntry> {
  const host = new URL(client.baseUrl).hostname;
  if (isRunningHubHost(host) && regionOf(host) !== input.region)
    throw new RunningHubWorkflowOwnershipRejectedError('policy_invalid', `The client talks to the ${regionOf(host)} site but the workflow is being registered for ${input.region}`);
  const entry = registeredEntry({ ...input, kind: 'public_workflow' }, runningHubDefinitionSha256(await client.getWorkflowPrompt(input.workflow_id))) as PublicWorkflowEntry;
  addRegisteredWorkflow(file, entry);
  return entry;
}
