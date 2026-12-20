#!/usr/bin/env node
// Cross-platform entry of the acp CLI. Same program as acp.cmd (`node --import tsx packages/cli/src/index.ts`), but:
//   - it runs from any working directory (tsx is resolved from the repo, not from the cwd), on any OS and in any shell;
//   - the arguments reach the CLI untouched (no cmd.exe re-parsing of `& % ^ "`).
// Use `node bin/acp.mjs <args>` anywhere, `./acp <args>` in a POSIX shell, `./acp.ps1 <args>` in PowerShell.
// ACP_NODE=<path to node> runs the CLI with that Node: the entry starts it again only when it differs from the Node running now.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), '..');
const args = process.argv.slice(2);

const real = path => { try { return realpathSync(path); } catch { return resolve(path); } };
const sameFile = (a, b) => process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b);

const wanted = process.env.ACP_NODE?.trim();
if (wanted && !process.env.ACP_NODE_REEXEC && !sameFile(wanted, process.execPath)) {
  const child = spawnSync(wanted, [self, ...args], { stdio: 'inherit', windowsHide: true, env: { ...process.env, ACP_NODE_REEXEC: '1' } });
  if (child.error) {
    process.stderr.write(`ACP_NODE=${wanted} 无法启动：${child.error.message}\n`);
    process.exit(10);
  }
  process.exit(child.status ?? 1);
}

// Same as `node --import tsx`: register the TypeScript loader, then run the CLI module (it reads process.argv itself).
await import(import.meta.resolve('tsx'));
await import(pathToFileURL(resolve(root, 'packages', 'cli', 'src', 'index.ts')).href);
