import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../../..');
const entry = resolve(repo, 'bin/acp.mjs');
// sh wants forward slashes (Git for Windows' sh takes `D:/x` but reads a backslash path as one odd file name).
const launcher = resolve(repo, 'acp').split(String.fromCharCode(92)).join('/');
interface Ran { status: number | null; stdout: string; stderr: string; out: any }
function run(command: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<Ran> {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd ?? repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ACP_URL: 'http://127.0.0.1:9', ...opts.env } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => stdout += d); child.stderr.setEncoding('utf8').on('data', d => stderr += d); child.on('error', reject);
    child.on('close', status => { let out: any = null; try { out = JSON.parse(stdout); } catch { /* not JSON */ } done({ status, stdout, stderr, out }); });
  });
}

/**
 * `acp commands --grep <text>` is a harmless offline command that echoes its argument in `filters.grep`, so what reaches the CLI can be compared with what was sent.
 * These are the arguments that break `acp.cmd`: cmd.exe re-parses its command line, so an unquoted `&` ends the command and runs what follows, `%NAME%` is expanded
 * and `^` is an escape. That is why agents (and every command the CLI prints for them) use `node bin/acp.mjs` or `./acp`, never `acp.cmd`, for text that comes from outside.
 */
const HOSTILE = ['plain', 'two words', 'a&b', 'a & b', 'x & echo pwned', '%PATH%', '100%', '^caret^', 'say "hi"', "it's", 'a|b', '"; & whoami', 'back\\slash', '歌 名 & 100%'];

test('node bin/acp.mjs hands every argument to the CLI untouched, from any working directory (& % ^ " \' | and spaces)', async () => {
  const results = await Promise.all(HOSTILE.map(text => run(process.execPath, [entry, 'commands', '--grep', text], { cwd: tmpdir() })));
  results.forEach((ran, index) => {
    assert.equal(ran.status, 0, `${JSON.stringify(HOSTILE[index])}: ${ran.stdout}${ran.stderr}`);
    assert.equal(ran.out.filters.grep, HOSTILE[index], 'the argument arrived byte for byte');
    assert.equal(ran.out.matched, 0, 'and nothing else was executed with it');
  });
  const eq = await run(process.execPath, [entry, 'commands', `--grep=${HOSTILE[3]}`]);
  assert.equal(eq.out.filters.grep, HOSTILE[3], '--k=v form');
});

test('./acp (POSIX shell) is the same entry; ACP_NODE is only used when it names another Node', async t => {
  const shell = spawnSync('sh', ['-c', 'exit 0'], { windowsHide: true });
  if (shell.error || shell.status !== 0) t.diagnostic('no sh on this machine: ./acp not exercised');
  else {
    const ran = await Promise.all(['a&b', 'say "hi"', '%PATH% ^ |'].map(text => run('sh', [launcher, 'commands', '--grep', text], { env: { ACP_NODE: '' } })));
    assert.deepEqual(ran.map(r => r.out?.filters?.grep ?? `exit ${r.status}: ${r.stderr}`), ['a&b', 'say "hi"', '%PATH% ^ |']);
    const named = await run('sh', [launcher, 'whoami'], { env: { ACP_NODE: process.execPath } });
    assert.equal(named.out.entry, './acp', 'the launcher names itself so doctor can tell it from acp.cmd');
  }
  const same = await run(process.execPath, [entry, 'whoami'], { env: { ACP_NODE: process.execPath } });
  assert.equal(same.status, 0, same.stderr); assert.equal(same.out.entry, 'node bin/acp.mjs');
  const missing = await run(process.execPath, [entry, 'whoami'], { env: { ACP_NODE: resolve(tmpdir(), 'no-such-dir', 'node') } });
  assert.equal(missing.status, 10, 'a different ACP_NODE is started, and when it cannot be the entry says so');
  assert.match(missing.stderr, /ACP_NODE/);
});

test('every launcher exists, the package bin points at the cross-platform entry, and the entry stays a plain-node script', () => {
  for (const file of ['bin/acp.mjs', 'acp', 'acp.ps1', 'acp.cmd']) assert.ok(existsSync(resolve(repo, file)), file);
  const pkg = JSON.parse(readFileSync(resolve(repo, 'packages/cli/package.json'), 'utf8'));
  assert.ok(existsSync(resolve(repo, 'packages/cli', pkg.bin.acp)), 'the package bin names a file that exists');
  assert.equal(resolve(repo, 'packages/cli', pkg.bin.acp), entry, 'and that file is the cross-platform entry, not a copy of it');
  assert.match(readFileSync(entry, 'utf8'), /^#!\/usr\/bin\/env node\n/);
  assert.match(readFileSync(resolve(repo, 'acp'), 'utf8'), /^#!\/bin\/sh\n/);
  for (const file of ['acp', 'acp.ps1', 'bin/acp.mjs']) assert.ok(!readFileSync(resolve(repo, file), 'utf8').includes('\u0007'), `${file} has no stray BEL (a lost backslash escape)`);
});
