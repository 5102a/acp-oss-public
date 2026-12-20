#!/usr/bin/env node
// Host probe for docs/plans/mcp-capability-boundary-plan-20261107.md item B6a: a stdio MCP server with one tool that only sleeps, so a host's behaviour with long tool calls
// can be measured (its default tool timeout, whether progress notifications extend it, whether it sends notifications/cancelled, whether it ends the server's process tree when
// it exits). Every event is one JSON line in the file named by PROBE_LOG. Not part of the acp server; nothing here touches the platform.
//   PROBE_LOG=<file> node packages/mcp/tests/fixtures/host-probe-server.mjs
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const LOG = process.env.PROBE_LOG;
if (!LOG) { console.error('PROBE_LOG is required'); process.exit(2); }
const log = (event, extra = {}) => { try { appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...extra }) + '\n'); } catch { /* best effort */ } };
log('server_start', { ppid: process.ppid, argv: process.argv.slice(2) });

// A grandchild that beats every 5 s: if it keeps beating after the host is gone, the host did not end the server's process tree.
const child = spawn(process.execPath, [fileURLToPath(new URL('./host-probe-child.mjs', import.meta.url))], { stdio: 'ignore', env: { ...process.env, PROBE_LOG: LOG } });
log('child_spawned', { child_pid: child.pid });

process.stdin.on('end', () => log('stdin_end'));
process.stdin.on('close', () => log('stdin_close'));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => { log('signal', { signal }); process.exit(0); });
process.on('exit', code => log('exit', { code }));

const server = new McpServer({ name: 'host-probe', version: '1' });
const sleep = ms => new Promise(done => setTimeout(done, ms));
server.registerTool('sleep_probe', {
  description: 'Sleeps for the given number of seconds and then returns. With progress_every > 0 it sends a progress notification that often (when the caller gave a progress token). Used only to measure how the host handles long tool calls.',
  inputSchema: { seconds: z.number().int().min(1).max(1800), progress_every: z.number().int().min(0).max(600).default(0) },
}, async ({ seconds, progress_every }, extra) => {
  const token = extra._meta?.progressToken;
  log('call_start', { seconds, progress_every, has_progress_token: token !== undefined, request_id: extra.requestId });
  extra.signal.addEventListener('abort', () => log('call_aborted', { reason: String(extra.signal.reason ?? '') }));
  for (let s = 1; s <= seconds; s++) {
    await sleep(1000);
    if (extra.signal.aborted) { log('call_stopped_after_abort', { elapsed_s: s }); return { content: [{ type: 'text', text: `aborted after ${s} s` }] }; }
    if (progress_every > 0 && token !== undefined && s % progress_every === 0) {
      await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: s, total: seconds, message: `slept ${s} s` } });
      log('progress_sent', { s });
    }
  }
  log('call_done', { elapsed_s: seconds });
  return { content: [{ type: 'text', text: `slept ${seconds} s` }] };
});
await server.connect(new StdioServerTransport());
log('connected');
