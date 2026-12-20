#!/usr/bin/env node
// Dependency-free contract check for the public snapshot's read-only CI workflow.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = '.github/workflows/verify.yml';
const EXPECTED_NODE = '24.19.0';
const EXPECTED_PNPM = '11.22.0';
const ACTIONS = Object.freeze({
  'actions/checkout': '11d5960a326750d5838078e36cf38b85af677262',
  'pnpm/action-setup': 'b906affcce14559ad1aafd4ab0e942779e9f58b1',
  'actions/setup-node': '49933ea5288caeca8642d1e84afbd3f7d6820020',
});
const RESOURCE_CAPS = Object.freeze({ ACP_VERIFY_JOBS: 2, ACP_TEST_CONCURRENCY: 2, ACP_TYPECHECK_JOBS: 2 });

function parseScalar(value) {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}
function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) { if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}
/** Parse the deliberately small YAML subset used by this workflow. */
export function parseWorkflowYaml(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/), root = {}, stack = [{ indent: -1, value: root }];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.includes('\t')) throw new Error(`tab character at line ${i + 1}`);
    const line = stripComment(raw).replace(/\s+$/, '');
    if (!line.trim() || ['---', '...'].includes(line.trim())) continue;
    const indent = line.length - line.trimStart().length, content = line.trim();
    while (stack.length && indent <= stack.at(-1).indent) stack.pop();
    if (!stack.length) throw new Error(`invalid indentation at line ${i + 1}`);
    const parent = stack.at(-1).value;
    if (content.startsWith('- ')) {
      if (!Array.isArray(parent)) throw new Error(`list item without list at line ${i + 1}`);
      const item = content.slice(2).trim(), pair = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(item);
      if (!pair) { parent.push(parseScalar(item)); continue; }
      const value = pair[2] === undefined || pair[2] === '' ? null : parseScalar(pair[2]);
      const obj = { [pair[1]]: value }; parent.push(obj);
      stack.push({ indent, value: value === null ? obj[pair[1]] : obj });
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(content);
    if (!pair) throw new Error(`unsupported YAML line ${i + 1}`);
    const [, key, rest] = pair;
    if (rest !== undefined && rest !== '') { parent[key] = parseScalar(rest); continue; }
    const next = lines.slice(i + 1).find(value => stripComment(value).trim());
    const nextIndent = next ? stripComment(next).length - stripComment(next).trimStart().length : -1;
    const container = next && nextIndent > indent && stripComment(next).trimStart().startsWith('- ') ? [] : {};
    parent[key] = container; stack.push({ indent, value: container });
  }
  if (!Object.keys(root).length) throw new Error('empty workflow');
  return root;
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const commandOf = step => isObject(step) && typeof step.run === 'string' ? step.run : '';
const actionOf = value => typeof value === 'string' ? /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})$/i.exec(value) : null;

export function validateCiWorkflow(text, packageJson) {
  const checks = [], errors = [];
  const check = (name, ok, message) => { checks.push({ name, ok: Boolean(ok) }); if (!ok) errors.push({ check: name, message }); };
  let workflow;
  try { if (!text.trim() || text.includes('\t')) throw new Error('empty workflow or tab character'); workflow = parseWorkflowYaml(text); check('yaml_subset', true, 'parsed'); }
  catch (error) { check('yaml_subset', false, error.message); return { passed: false, checks, errors }; }
  const events = isObject(workflow.on) ? workflow.on : {};
  check('triggers', Object.keys(events).sort().join(',') === 'pull_request,push,workflow_dispatch' && isObject(events.pull_request) && !Object.keys(events.pull_request).length && isObject(events.workflow_dispatch) && !Object.keys(events.workflow_dispatch).length && isObject(events.push) && Object.keys(events.push).join(',') === 'branches' && Array.isArray(events.push.branches) && events.push.branches.length === 1 && events.push.branches[0] === 'main', 'only pull_request, main push, and workflow_dispatch are allowed');
  check('no_pull_request_target', !('pull_request_target' in events), 'pull_request_target is forbidden');
  check('read_only_permissions', isObject(workflow.permissions) && Object.keys(workflow.permissions).join(',') === 'contents' && workflow.permissions.contents === 'read', 'only contents: read is allowed');
  check('no_secrets', !/\$\{\{\s*secrets\b|\bsecrets\s*\./i.test(text), 'workflow must not reference repository secrets');
  check('no_failure_masking', !/(\|\|\s*true|\bexit\s+0\b)/i.test(text), 'workflow must not mask command failures');
  check('no_mutating_commands', !/\b(deploy:prod|deploy-production|git\s+push|publish|paid|spend|sign|gh\s+release|--confirm|runtime-data)\b/i.test(text), 'workflow must not deploy, publish, spend, or access private runtime data');
  const jobs = isObject(workflow.jobs) ? workflow.jobs : {}, jobKeys = Object.keys(jobs), job = isObject(jobs.verify) ? jobs.verify : {};
  check('one_job', jobKeys.length === 1 && jobKeys[0] === 'verify', 'exactly one verification job is required');
  check('matrix_job', job['runs-on'] === '${{ matrix.os }}' && Array.isArray(job.strategy?.matrix?.os) && job.strategy.matrix.os.length === 2 && job.strategy.matrix.os.includes('ubuntu-latest') && job.strategy.matrix.os.includes('windows-latest'), 'job must run on Ubuntu and Windows');
  check('matrix_fail_fast', job.strategy?.['fail-fast'] === false, 'matrix fail-fast must be false');
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const nodes = [workflow, ...Object.values(jobs).filter(isObject), ...steps.filter(isObject)];
  check('no_conditionals', nodes.every(node => !Object.hasOwn(node, 'if')), 'conditional steps or jobs can skip required checks');
  check('no_continue_on_error', nodes.every(node => !Object.hasOwn(node, 'continue-on-error') || node['continue-on-error'] === false), 'continue-on-error must be omitted or false');
  const uses = steps.filter(step => isObject(step) && Object.hasOwn(step, 'uses'));
  check('pinned_actions', uses.length === 3 && uses.every(step => { const action = actionOf(step.uses); return action && ACTIONS[action[1]] === action[2].toLowerCase(); }), 'each action must use its allowlisted full commit SHA');
  for (const [repo, sha] of Object.entries(ACTIONS)) check(`action:${repo}`, uses.some(step => step.uses === `${repo}@${sha}`), `${repo} must use its pinned SHA`);
  const byAction = repo => steps.findIndex(step => isObject(step) && step.uses?.startsWith(repo + '@'));
  const checkout = byAction('actions/checkout'), pnpm = byAction('pnpm/action-setup'), node = byAction('actions/setup-node'), install = steps.findIndex(step => /^pnpm install\b/.test(commandOf(step)));
  check('setup_order', checkout === 0 && pnpm === 1 && node === 2 && install === 3, 'setup order must be checkout, pnpm, Node, dependency install');
  check('checkout_credentials', checkout >= 0 && steps[checkout].with?.['persist-credentials'] === false, 'checkout must not persist credentials');
  check('node_pnpm_versions', steps[pnpm]?.with?.version === EXPECTED_PNPM && steps[node]?.with?.['node-version'] === EXPECTED_NODE && packageJson?.packageManager === `pnpm@${EXPECTED_PNPM}` && Number(/^>=\s*(\d+)/.exec(packageJson?.engines?.node ?? '')?.[1]) <= Number(EXPECTED_NODE.split('.')[0]), 'Node and pnpm versions must match repository metadata');
  check('pnpm_cache_and_lock', steps[node]?.with?.cache === 'pnpm' && /--frozen-lockfile\b/.test(commandOf(steps[install])), 'enable pnpm cache and install from the frozen lockfile');
  for (const [key, max] of Object.entries(RESOURCE_CAPS)) { const raw = String(workflow.env?.[key] ?? ''); check(`resource:${key}`, /^[1-9]\d*$/.test(raw) && Number(raw) <= max, `${key} must be between 1 and ${max}`); }
  const commands = steps.map(commandOf);
  const toolchain = steps.findIndex(step => /\$RUNNER_OS/.test(commandOf(step)) && /choco install ffmpeg\b/.test(commandOf(step)) && /apt-get install\b[^&]*\bffmpeg\b/.test(commandOf(step)));
  const packageTests = steps.findIndex(step => /^pnpm test:packages\b/.test(commandOf(step)));
  const toolchainTimeout = steps[toolchain]?.['timeout-minutes'];
  check('ffmpeg_toolchain', toolchain > install && toolchain < packageTests && steps[toolchain]?.shell === 'bash' && Number.isInteger(toolchainTimeout) && toolchainTimeout > 0 && toolchainTimeout <= 15, 'ffmpeg/ffprobe must be installed on Ubuntu and Windows by a time-limited shell step before package tests');
  const required = ['pnpm install --frozen-lockfile --prefer-offline', 'node scripts/check-ci-workflow.mjs', 'node --test tests/ci-workflow.test.mjs', 'node scripts/check-oss-hygiene.mjs', 'pnpm typecheck', 'pnpm build:web', 'pnpm test:packages'];
  for (const run of required) check(`required:${run}`, commands.includes(run), `required workflow command is missing: ${run}`);
  return { passed: errors.length === 0, checks, errors };
}
function main() {
  const path = join(ROOT, WORKFLOW);
  if (!existsSync(path)) { console.error(`${WORKFLOW} is missing`); process.exitCode = 2; return; }
  const result = validateCiWorkflow(readFileSync(path, 'utf8'), JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')));
  console.log(JSON.stringify({ workflow: WORKFLOW, ...result }, null, 2));
  if (!result.passed) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
