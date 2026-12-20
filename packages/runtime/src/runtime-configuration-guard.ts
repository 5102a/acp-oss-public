import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PlatformError } from '@acp/contract';
import type { Store } from './db.ts';
import { assertActiveRuntimeHostOwnership } from './bootstrap/host-heartbeat.ts';
import { runtimeMaintenanceStatus } from './system/runtime-maintenance-status.ts';

const canonical = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
function refuse(message: string): never { throw new PlatformError('GRAPH_CONFLICT', message, '核对目标 Runtime 数据目录与宿主，排空并等待原任务结束。', 409); }

export function assertRuntimeConfigurationOwner(store: Store, dataRoot: string): { root: string; file: string } {
  if (store.schemaMode !== 'versioned') refuse('配置维护要求已迁移且由宿主独占的数据库');
  const main = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (typeof main !== 'string' || !main) refuse('配置维护要求持久数据库');
  let file: string, root: string, requested: string;
  try { file = realpathSync.native(main); root = realpathSync.native(dirname(file)); requested = realpathSync.native(resolve(dataRoot)); }
  catch { refuse('目标 Runtime 数据目录或数据库不可核验'); }
  if (canonical(requested!) !== canonical(root!)) refuse('data_root 与目标 Runtime 不一致');
  try { assertActiveRuntimeHostOwnership(file!); }
  catch (error) {
    if (error instanceof Error && ['RUNTIME_HOST_HEARTBEAT_NOT_ACTIVE', 'RUNTIME_HOST_DATABASE_MISMATCH', 'RUNTIME_HOST_LEASE_NOT_FRESH_AND_OWNED'].includes(error.message)) refuse('目标 Runtime 没有当前数据库的有效宿主租约');
    throw error;
  }
  return { root: root!, file: file! };
}

export function assertRuntimeConfigurationWritable(store: Store, dataRoot: string) {
  const { root } = assertRuntimeConfigurationOwner(store, dataRoot), status = runtimeMaintenanceStatus(store);
  if (status.state !== 'draining') refuse('Runtime 尚未排空');
  // The rows are checked one by one before the idle test, so a refusal names the table that still has work in flight (idle also counts restart blockers,
  // whose rows these are, and would otherwise answer with the generic message first).
  for (const table of ['graph_jobs', 'graph_node_runs', 'workitems']) {
    if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      && store.db.prepare(`SELECT 1 FROM ${table} WHERE status IN ('queued','running','reconciling','inspecting') LIMIT 1`).get()) refuse(`${table} 仍有在途执行`);
  }
  if (!status.idle || Object.values(status.in_flight).some(count => count !== 0)) refuse('Runtime 尚未排空');
  return { root, status };
}
