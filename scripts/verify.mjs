#!/usr/bin/env node
// Runs the public snapshot verification gates in order and reports each real exit code.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const STEPS = [
  ['ci-workflow-contract', 'node scripts/check-ci-workflow.mjs'],
  ['ci-workflow-tests', 'node --test tests/ci-workflow.test.mjs'],
  ['oss-hygiene', 'node scripts/check-oss-hygiene.mjs'],
  ['typecheck', 'pnpm typecheck'],
  ['build-web', 'pnpm build:web'],
  ['package-tests', 'pnpm test:packages'],
];
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const jobs = Number(process.env.ACP_VERIFY_JOBS ?? '1');
if (!Number.isInteger(jobs) || jobs < 1) { console.error(`ACP_VERIFY_JOBS 须为正整数：${process.env.ACP_VERIFY_JOBS}`); process.exit(2); }

const run = ([name, command]) => new Promise(done => {
  const started = Date.now(), output = [];
  const child = spawn(command, { cwd: root, env: process.env, shell: true, windowsHide: true });
  child.stdout.on('data', chunk => output.push(chunk));
  child.stderr.on('data', chunk => output.push(chunk));
  child.on('error', error => { output.push(Buffer.from(String(error))); });
  child.on('close', code => done({ name, command, exit_code: code ?? 2, seconds: Math.round((Date.now() - started) / 100) / 10, output: Buffer.concat(output).toString('utf8') }));
});

const queue = [...STEPS], results = [];
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
  for (let step = queue.shift(); step; step = queue.shift()) results.push(await run(step));
}));
for (const name of STEPS.map(([name]) => name)) {
  const result = results.find(item => item.name === name);
  if (result.exit_code !== 0) console.error(`--- ${name} 输出末尾 ---\n${result.output.split(/\r?\n/).slice(-40).join('\n')}`);
}
const steps = STEPS.map(([name, command]) => { const { exit_code, seconds } = results.find(item => item.name === name); return { name, command, exit_code, seconds }; });
const passed = steps.every(step => step.exit_code === 0);
console.log(JSON.stringify({ passed, steps }, null, 2));
if (!passed) process.exitCode = 2;
