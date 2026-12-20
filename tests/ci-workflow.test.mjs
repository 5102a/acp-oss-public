import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { validateCiWorkflow } from '../scripts/check-ci-workflow.mjs';

const root = resolve(import.meta.dirname, '..');
const workflow = readFileSync(resolve(root, '.github/workflows/verify.yml'), 'utf8');
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const replace = (from, to) => { assert.ok(workflow.includes(from), `fixture line missing: ${from}`); return workflow.replace(from, to); };
const rejected = (text, check) => {
  const result = validateCiWorkflow(text, packageJson);
  assert.equal(result.passed, false, `expected rejection: ${check}`);
  assert.ok(result.errors.some(error => error.check === check || error.check.startsWith(check)), `expected ${check}, got ${result.errors.map(error => error.check).join(', ')}`);
};

test('repository workflow satisfies the read-only CI contract', () => {
  const result = validateCiWorkflow(workflow, packageJson);
  assert.equal(result.passed, true, JSON.stringify(result.errors, null, 2));
});

test('triggers and permissions fail closed', () => {
  rejected(replace('  workflow_dispatch:\n', ''), 'triggers');
  rejected(replace('      - main\n', '      - develop\n'), 'triggers');
  rejected(replace('  contents: read\n', '  contents: write\n'), 'read_only_permissions');
  rejected(replace('  pull_request:\n', '  pull_request_target:\n'), 'no_pull_request_target');
});

test('action pins, credential persistence, and versions are fixed', () => {
  rejected(replace('actions/checkout@11d5960a326750d5838078e36cf38b85af677262', 'actions/checkout@v4'), 'pinned_actions');
  rejected(replace('          persist-credentials: false', '          persist-credentials: true'), 'checkout_credentials');
  rejected(replace('          node-version: 24.19.0', '          node-version: 24'), 'node_pnpm_versions');
  rejected(replace('          version: 11.22.0', '          version: 11'), 'node_pnpm_versions');
});

test('required checks cannot be skipped or made non-blocking', () => {
  rejected(replace('      - name: Typecheck\n', '      - name: Typecheck\n        if: false\n'), 'no_conditionals');
  rejected(replace('      - name: Typecheck\n', '      - name: Typecheck\n        continue-on-error: true\n'), 'no_continue_on_error');
  rejected(replace('        run: pnpm build:web', '        run: pnpm build:web || true'), 'no_failure_masking');
  rejected(replace('        run: pnpm test:packages', '        run: pnpm deploy:prod'), 'no_mutating_commands');
  rejected(replace('        run: pnpm test:packages', '        run: echo skipped'), 'required:pnpm test:packages');
});

test('ffmpeg toolchain installation stays cross-platform and time limited', () => {
  rejected(replace('        timeout-minutes: 10\n', ''), 'ffmpeg_toolchain');
  rejected(replace('choco install ffmpeg --yes --no-progress --limit-output', 'echo windows'), 'ffmpeg_toolchain');
  rejected(replace('sudo apt-get update -qq && sudo apt-get install --yes --no-install-recommends ffmpeg', 'echo ubuntu'), 'ffmpeg_toolchain');
  rejected(replace('        shell: bash\n', '        shell: sh\n'), 'ffmpeg_toolchain');
});

test('platform matrix and resource caps remain constrained', () => {
  rejected(replace('          - windows-latest\n', ''), 'matrix_job');
  rejected(replace('      fail-fast: false', '      fail-fast: true'), 'matrix_fail_fast');
  rejected(replace('  ACP_TEST_CONCURRENCY: "1"', '  ACP_TEST_CONCURRENCY: "0"'), 'resource:ACP_TEST_CONCURRENCY');
  rejected(replace('  ACP_TYPECHECK_JOBS: "1"', '  ACP_TYPECHECK_JOBS: "999"'), 'resource:ACP_TYPECHECK_JOBS');
});
