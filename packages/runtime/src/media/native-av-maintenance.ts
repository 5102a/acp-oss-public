import { dirname, relative, isAbsolute, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { NativeAVReconcileInput, NativeAVReconcileResult, PlatformError } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import { assertActiveRuntimeHostOwnership } from '../bootstrap/host-heartbeat.ts';
import { reconcileNativeAVLockInStore, reconcileNativeAVCompletedImageFailure, reconcileNativeAVGatewayResponseLostInStore } from './native-av-lock-reconcile.ts';

/** Uses this Runtime's existing connection. The caller cannot select or open a different database. */
export function reconcileNativeAVMaintenance(svc: RuntimeService, kind: 'lock' | 'completed-image' | 'gateway-lost', raw: unknown, isRunActive: (id: string) => boolean = () => false) {
  const input = NativeAVReconcileInput.parse(raw);
  const file = svc.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (typeof file !== 'string' || !file) throw new PlatformError('TASK_NOT_RUNNABLE', '维护操作需要持久 Runtime 数据库', '在目标 Runtime 上运行维护操作。', 409);
  if (svc.getStore().schemaMode === 'versioned') {
    try { assertActiveRuntimeHostOwnership(file); }
    catch (error) {
      if (error instanceof Error && /^RUNTIME_HOST_(HEARTBEAT_NOT_ACTIVE|LEASE_NOT_FRESH_AND_OWNED|DATABASE_MISMATCH)$/.test(error.message))
        throw new PlatformError('TASK_NOT_RUNNABLE', error.message, '目标Runtime未持有有效宿主租约；恢复正确宿主后再核对原回执，此次未写入。', 409);
      throw error;
    }
  }
  if (isRunActive(input.node_run_id)) throw new PlatformError('GRAPH_CONFLICT', '原运行仍被执行器占用，不能对账', '等待原执行释放后再核对相同回执；不会重新提交。', 409);
  const root = realpathSync.native(dirname(file));
  if (input.data_root) {
    let assertedRoot: string;
    try { assertedRoot = realpathSync.native(resolve(input.data_root)); } catch { throw new PlatformError('VALIDATION_FAILED', 'data_root 不存在或不可读', '通过 --base-url 选择目标 Runtime；data_root 仅用于核对。', 422); }
    if (assertedRoot !== root) throw new PlatformError('GRAPH_CONFLICT', 'data_root 与目标 Runtime 不一致', '通过 --base-url 选择正确 Runtime；不会打开输入指定的数据库。', 409);
  }
  if (kind !== 'gateway-lost' && input.gateway_log !== undefined) throw new PlatformError('VALIDATION_FAILED', '此对账操作不接受 gateway_log', '仅网关丢失对账使用归档日志。', 422);
  const db = svc.getStore().db;
  if (kind === 'gateway-lost') {
    if (!input.gateway_log) throw new PlatformError('VALIDATION_FAILED', '缺少归档网关日志', '提供目标数据目录内的 gateway_log。', 422);
    let log: string;
    try { log = realpathSync.native(resolve(root, input.gateway_log)); } catch { throw new PlatformError('VALIDATION_FAILED', '归档网关日志不存在或不可读', '提供目标数据目录内已存在的 gateway_log。', 422); }
    const rel = relative(root, log);
    if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) throw new PlatformError('VALIDATION_FAILED', '归档日志不在 Runtime 数据目录内', '将已验证日志保存到目标数据目录并引用其路径。', 422);
    return NativeAVReconcileResult.parse(reconcileNativeAVGatewayResponseLostInStore(db, input.node_run_id, input.expected_receipt_sha256, log));
  }
  return NativeAVReconcileResult.parse(kind === 'lock' ? reconcileNativeAVLockInStore(db, root, input.node_run_id, input.expected_receipt_sha256) : reconcileNativeAVCompletedImageFailure(db, root, input.node_run_id, input.expected_receipt_sha256));
}
