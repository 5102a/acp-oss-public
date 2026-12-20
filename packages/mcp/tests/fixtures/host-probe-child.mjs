// The grandchild of host-probe-server.mjs: one line every 5 s while it lives (stops by itself after 30 minutes).
import { appendFileSync } from 'node:fs';
const LOG = process.env.PROBE_LOG;
const started = Date.now();
const timer = setInterval(() => {
  try { appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ppid: process.ppid, event: 'child_beat' }) + '\n'); } catch { /* best effort */ }
  if (Date.now() - started > 30 * 60_000) clearInterval(timer);
}, 5000);
