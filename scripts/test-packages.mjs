#!/usr/bin/env node
// Runs all package unit tests retained in the public snapshot (self-contained, no external helpers).
// Tests that depended on excluded root-level scripts/fixtures or CSS asset loaders were removed in Phase3.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS = [
  'packages/adapter-agent-omp/tests/local-omp-adapter.test.ts',
  'apps/web/tests/asr-result-warnings.test.ts',
  'apps/web/tests/music-generation-settings.test.ts',
  'packages/adapter-comfyui/tests/h3-rgb-motion.test.ts',
  'packages/adapter-comfyui/tests/singing-atomic.test.ts',
  'packages/adapter-comfyui/tests/upscale-native-memory-policy.test.ts',
  'packages/adapter-comfyui/tests/video-generation-stage.test.ts',
  'packages/adapter-publisher/tests/production-boundary.test.ts',
  'packages/adapter-publisher/tests/publisher.test.ts',
  'packages/cli/tests/autopilot-result.test.ts',
  'packages/cli/tests/entry.test.ts',
  'packages/cli/tests/runtime-client.test.ts',
  'packages/cli/tests/runtime-facades.test.ts',
  'packages/cli/tests/schema-export.test.ts',
  'packages/mcp/tests/catalog-tools.test.ts',
  'packages/mcp/tests/cli-process.test.ts',
  'packages/mcp/tests/entry.test.ts',
  'packages/mcp/tests/executor.test.ts',
  'packages/mcp/tests/image-workspace-run.test.ts',
  'packages/mcp/tests/mcp-refusal.test.ts',
  'packages/mcp/tests/music-workspace-run.test.ts',
  'packages/mcp/tests/sop-tools.test.ts',
  'packages/mcp/tests/surface-marker.test.ts',
  'packages/mcp/tests/video-workspace-run.test.ts',
  'packages/runtime/tests/avs-contract-v1.test.ts',
  'packages/runtime/tests/mv-eval.test.ts',
  'packages/runtime/tests/avs-offline-e2e.test.ts',
  'packages/runtime/tests/avs-paid-gate-fail-closed.test.ts',
  'packages/runtime/tests/mv-matrix-zero-paid-e2e.test.ts',
  'packages/runtime/tests/seedance-offline.test.ts',
  'packages/runtime/tests/external-music-import.test.ts',
  'packages/runtime/tests/h3-motion-duration-policy.test.ts',
  'packages/runtime/tests/h3-motion-sop.test.ts',
  'packages/runtime/tests/list-query-indexes.test.ts',
  'packages/runtime/tests/redos-user-text-bounds.test.ts',
  'packages/runtime/tests/runninghub-usage.test.ts',
  'packages/runtime/tests/skill-reference-fallback.test.ts',
  'packages/runtime/tests/storyboard-image-dimensions.test.ts',
  'packages/runtime/tests/storyboard-mask-validation.test.ts',
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const concurrency = process.env.ACP_TEST_CONCURRENCY ?? '1';
if (!/^[1-9]\d*$/.test(concurrency)) { console.error(`ACP_TEST_CONCURRENCY 须为正整数：${concurrency}`); process.exit(2); }
// Tests must never reach a real Runtime or ComfyUI instance.
const env = { ...process.env, ACP_URL: 'http://127.0.0.1:9', ACP_COMFYUI_URL: 'http://127.0.0.1:9' };
const child = spawn(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, ...TESTS], { cwd: root, env, stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error(error.message); process.exitCode = 2; });
child.on('close', code => { process.exitCode = code ?? 2; });
