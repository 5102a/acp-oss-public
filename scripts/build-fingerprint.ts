import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BuildFingerprint } from '../packages/contract/src/system/build-fingerprint.ts';

/** Explicit source roots only. Never visits runtime data, credentials, ignored artifacts or symlinks. */
function sourceFiles(root: string, roots: string[]): string[] {
  const files: string[] = [];
  const walk = (path: string) => {
    if (!existsSync(path)) throw new Error('Missing fingerprint source: ' + relative(root, path));
    if (lstatSync(path).isFile()) { files.push(path); return; }
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const file = join(path, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|tsx|json|sql|css|html)$/.test(entry.name)) files.push(file);
    }
  };
  for (const path of roots) walk(join(root, path));
  return files.sort();
}
/** Line endings are normalized before hashing: the deploy compares the web page's fingerprint (built in the main checkout) with the Runtime's (production checkout), and a
 * working tree whose files were rewritten with CRLF is the same source (2026-11-08: four CRLF contract files in the main checkout failed the web check). */
function sourceBytes(file: string): Buffer {
  const bytes = readFileSync(file);
  return bytes.includes(13) ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : bytes;
}
function digest(root: string, files: string[]): string {
  const hash = createHash('sha256');
  for (const file of files) hash.update(relative(root, file).replaceAll('\\', '/')).update('\0').update(sourceBytes(file)).update('\0');
  return hash.digest('hex');
}
export function captureBuildFingerprint(root: string, component: 'runtime' | 'web'): BuildFingerprint {
  let revision: string | null = null;
  try { const value = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim(); if (/^[a-f0-9]{40}$/.test(value)) revision = value; } catch { /* exported source tree */ }
  const sourceRoots = component === 'web' ? ['apps/web/src', 'packages/sdk/src', 'packages/contract/src'] :
    ['packages/runtime/src', 'packages/runtime/migrations', 'packages/sdk/src', 'packages/contract/src', ...readdirSync(join(root, 'packages')).filter(name => name.startsWith('adapter-')).map(name => `packages/${name}/src`)];
  for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json', 'scripts/build-fingerprint.ts', ...(component === 'web' ? ['apps/web/vite.config.ts', 'apps/web/performance-assets.ts', 'apps/web/web-human-token.ts', 'apps/web/package.json'] : ['packages/runtime/package.json'])]) if (existsSync(join(root, file))) sourceRoots.push(file);
  if (component === 'runtime') for (const name of readdirSync(join(root, 'packages')).filter(name => name.startsWith('adapter-'))) if (existsSync(join(root, 'packages', name, 'resources'))) sourceRoots.push(`packages/${name}/resources`);
  const files = sourceFiles(root, sourceRoots);
  let dirty: boolean | null = null;
  if (revision) try {
    const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 }).split('\0'));
    const changed = execFileSync('git', ['diff', '--name-only', 'HEAD', '--', ...sourceRoots], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    dirty = Boolean(changed.trim()) || files.some(file => !tracked.has(relative(root, file).replaceAll('\\', '/')));
  } catch { /* source hash remains available without Git metadata */ }
  return Object.freeze({ schema: 'acp-build-fingerprint-v1', component, version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    git_revision: revision, git_dirty: dirty, source_sha256: digest(root, files), contract_sha256: digest(root, sourceFiles(root, ['packages/contract/src'])),
    captured_at: new Date().toISOString(), capture: 'source_snapshot_at_initialization' });
}
