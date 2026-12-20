// The CLI reaches the Runtime only through the facades its package.json declares (docs/architecture/test-gates.md, "CLI 与 Runtime 的分层").
// The architecture gate checks the import lines; this proves the facades load and that `packages/cli/src/index.ts` still starts under plain Node (no tsx, type stripping only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../../..');
const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.name.startsWith('.acp-release-') ? [] : entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);

test('every @acp/runtime facade the CLI imports is declared in the Runtime exports and loads', async () => {
  const declared = new Set(Object.keys(JSON.parse(readFileSync(join(repo, 'packages/runtime/package.json'), 'utf8')).exports));
  const used = new Set<string>();
  for (const file of sourceFiles(join(repo, 'packages/cli/src')))
    for (const match of readFileSync(file, 'utf8').matchAll(/['"]@acp\/runtime(\/[a-z0-9-]+)?['"]/g)) used.add(match[1] ? `.${match[1]}` : '.');
  assert.ok(used.size >= 7, `the CLI should use the facades: ${[...used].join(', ')}`);
  for (const key of used) assert.ok(declared.has(key), `${key} is imported by the CLI but not declared in packages/runtime/package.json exports`);
  for (const key of used) if (key !== '.') assert.ok(Object.keys(await import(`@acp/runtime/${key.slice(2)}`)).length > 0, `${key} exports nothing`);
});

test('plain Node starts the CLI entry (type stripping only): erasable TypeScript all the way down the entry\'s static imports', () => {
  const run = spawnSync(process.execPath, [join(repo, 'packages/cli/src/index.ts'), 'whoami'], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, ACP_URL: 'http://127.0.0.1:9', NODE_OPTIONS: '' } });
  assert.equal(run.status, 0, run.stderr.slice(-2000));
  assert.equal(JSON.parse(run.stdout).schema, 'acp-whoami-v1');
});
