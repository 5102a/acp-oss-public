#!/usr/bin/env node
// pnpm typecheck: `tsc --noEmit` for every workspace package (packages/*, apps/*), side by side instead of one after another.
//   node scripts/typecheck.mjs [--jobs N]   ACP_TYPECHECK_JOBS also caps how many run at once (default: all, at most half the logical CPUs).
// Each package keeps an incremental cache in node_modules/.cache/acp-typecheck/, so a rerun only rechecks what changed.
// A tsc process that dies without reporting any type error (V8 "Fatal error ... unreachable code", exit 134/139 under load) is rerun once
// on its own with a larger heap; type errors are never retried. Exit 0 when every package passes, 1 otherwise.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, constants, setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Below normal priority with every tsc it starts (see scripts/verify.mjs): batch work must not starve the Runtime. ACP_GATE_PRIORITY=normal opts out.
if (process.env.ACP_GATE_PRIORITY !== 'normal') { try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ } }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = createRequire(join(root, 'package.json')).resolve('typescript/bin/tsc');
const cache = join(root, 'node_modules/.cache/acp-typecheck');
const projects = ['packages', 'apps'].flatMap(parent => readdirSync(join(root, parent), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && existsSync(join(root, parent, entry.name, 'tsconfig.json')))
  .map(entry => `${parent}/${entry.name}`)).sort();

const argv = process.argv.slice(2), flag = argv.indexOf('--jobs');
if (argv.some((value, index) => value !== '--jobs' && argv[index - 1] !== '--jobs')) { console.error('用法：node scripts/typecheck.mjs [--jobs N]'); process.exit(2); }
const raw = flag >= 0 ? argv[flag + 1] : process.env.ACP_TYPECHECK_JOBS;
const jobs = raw ? Number(raw) : Math.max(2, Math.min(projects.length, Math.floor(availableParallelism() / 2)));
if (!Number.isInteger(jobs) || jobs < 1) { console.error(`--jobs / ACP_TYPECHECK_JOBS 须为正整数：${raw}`); process.exit(2); }
mkdirSync(cache, { recursive: true });

function check(project, nodeFlags = []) {
  return new Promise(done => {
    const started = Date.now(), chunks = [];
    const info = join(cache, project.replace('/', '__') + '.tsbuildinfo');
    const child = spawn(process.execPath, [...nodeFlags, tsc, '--noEmit', '-p', project, '--incremental', '--tsBuildInfoFile', info], { cwd: root, windowsHide: true });
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    child.on('error', error => chunks.push(Buffer.from(String(error))));
    child.on('close', (code, signal) => done({ project, code, signal, output: Buffer.concat(chunks).toString('utf8'), seconds: Math.round((Date.now() - started) / 100) / 10 }));
  });
}

const crashed = result => result.code !== 0 && !/error TS\d+/.test(result.output);
const results = new Map(), queue = [...projects], started = Date.now();
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => {
  for (let project = queue.shift(); project; project = queue.shift()) results.set(project, await check(project));
}));
for (const project of projects.filter(project => crashed(results.get(project)))) {
  console.error(`typecheck: ${project} 的 tsc 没报类型错误就退出了（exit ${results.get(project).code}${results.get(project).signal ? `, ${results.get(project).signal}` : ''}），单独重跑一次`);
  results.set(project, await check(project, ['--max-old-space-size=12288']));
}
let failed = 0;
for (const project of projects) {
  const result = results.get(project), ok = result.code === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${project} (${result.seconds}s${ok ? '' : `, exit ${result.code}`})`);
  if (!ok) console.log(result.output.trimEnd());
}
console.log(`typecheck: ${projects.length} 个包，${failed ? `${failed} 个失败` : '全部通过'}，同时 ${jobs} 个，用时 ${Math.round((Date.now() - started) / 100) / 10}s`);
process.exitCode = failed ? 1 : 0;
