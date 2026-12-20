import { PlatformError } from '@acp/contract';

/**
 * Whether this Runtime treats the local GPU as an execution option (docs/product-spec.md 4.3). Off unless `ACP_LOCAL_GPU_ENABLED` is `1`/`true`/`yes`: today the local GPU
 * is in repair, so node backends default to the RunningHub cloud, the health endpoints report no local GPU details and no capability counts a local route as available.
 * The probe code in health.ts stays; it only is not reported (and not run) while this is off.
 */
export function localGpuEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.ACP_LOCAL_GPU_ENABLED?.trim() ?? "");
}

export function assertLocalGpuEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!localGpuEnabled(env)) throw new PlatformError('GENERATION_DISABLED_BY_POLICY', '本地 GPU 已关闭，不能提交新的本地生成任务', '选择 RunningHub 云端；只有明确恢复本地 GPU 后才设置 ACP_LOCAL_GPU_ENABLED=1。', 403);
}
