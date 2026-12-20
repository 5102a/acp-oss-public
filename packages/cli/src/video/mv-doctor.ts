/** `acp mv doctor`: read-only checks; the optional SyncNet write belongs to the target Runtime maintenance use case. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MV_CAPS } from '@acp/contract/video';
import { done, errorText, readJsonFile, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { MV_H3_CLOUD_WORKFLOWS } from './mv-graph.ts';

export type DoctorCheck = { id: string; ok: boolean; detail: string; fix?: string; skipped?: boolean; warn?: boolean };
/** Workflows the MV runs rely on (design section 2, doctor): the H3 MV app on both sites. Qwen text-to-image is retired (user 2026-11-07: Qwen Image 2.1 only edits). */
export const MV_REQUIRED_WORKFLOWS = [
  { region: 'international', workflow_id: MV_H3_CLOUD_WORKFLOWS.international, what: 'H3 MV 国际站' },
  { region: 'cn', workflow_id: MV_H3_CLOUD_WORKFLOWS.cn, what: 'H3 MV 国内站' },
] as const;
export const MIN_FREE_BYTES = 10 * 1024 ** 3;
export const SYNCNET_CONFIG = 'syncnet-tool.json';
export const MV_SUBTITLE_FONT_FILE = 'msyh.ttc';

export async function runMvDoctor(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const checks: DoctorCheck[] = [], add = (c: DoctorCheck) => { checks.push(c); };
  const read = async <T>(call: () => Promise<T>) => { try { return { ok: true as const, value: await call() }; } catch (error) { return { ok: false as const, status: (error as any)?.httpStatus ?? (error as any)?.status ?? null, error: errorText(error) }; } };
  let paidPolicy: Record<string, unknown> | null = null;

  const health = await read(() => deps.api.system.getHealthz());
  const runtimeOk = health.ok && health.value?.ok === true;
  add({
    id: 'runtime',
    ok: runtimeOk,
    detail: runtimeOk ? 'Runtime 在线' : `Runtime 不可用：${health.ok ? '/healthz 没有返回 ok' : health.error}`,
    fix: 'Runtime 没启动时用 acp service runtime-start 拉起（或检查 --base-url、ACP_URL 与计划任务 ACP_RUNTIME_TASK_NAME）；恢复后重跑 acp mv doctor',
  });
  if (runtimeOk) {
    const maintenance = await read(() => deps.api.system.getMaintenance());
    if (maintenance.ok) {
      const maintenanceState = typeof maintenance.value?.state === 'string' && maintenance.value.state ? maintenance.value.state : '未知';
      add({ id: 'maintenance', ok: maintenanceState === 'normal', detail: `Runtime 维护状态 ${maintenanceState}`, fix: 'Runtime 正在排空（维护窗口）：等重启完成后再开始；acp service maintenance-status 看细节' });
    }
    else add({ id: 'maintenance', ok: true, skipped: true, detail: maintenance.status === 404 ? 'Runtime 不支持维护状态查询（旧版），跳过' : `维护状态不可读：${maintenance.error}` });
    const policy = await read(() => deps.api.getPaidSubmissionPolicy());
    if (policy.ok) {
      const mv = policy.value?.domains?.mv_generation ?? null;
      paidPolicy = { source: policy.value?.source ?? null, mv_generation: mv, failure_safety_stop: policy.value?.failure_safety_stop ?? null, enforce_from: policy.value?.enforce_from ?? null };
      const cap = mv?.cap ?? null;
      add({ id: 'paid_policy', ok: true, warn: mv?.mode === 'off', detail: `服务端付费闸门：mv_generation 为 ${mv?.mode ?? '未知'}，每镜上限 ${cap ?? '不限'} 次成功版本（本地口径 ${MV_CAPS.shot_video_successful_versions}）；常设授权${mv?.standing ? '允许' : '不允许'}，token${mv?.token_allowed ? '允许' : '不允许'}`,
        ...(mv?.mode === 'off' ? { fix: 'mv_generation 为 off：服务端不计数，只有本地账本限制次数；用户确认前不要开跑' } : {}) });
    } else add({ id: 'paid_policy', ok: true, skipped: true, detail: policy.status === 404 ? 'Runtime 没有付费闸门路由（旧版），跳过' : `付费策略不可读：${policy.error}` });
  }

  // Own RunningHub workflows the MV relies on.
  const ownedPath = join(deps.paths.configDir, 'runninghub-owned-workflows.json');
  if (!existsSync(ownedPath)) add({ id: 'owned_workflows', ok: false, detail: `缺少 ${ownedPath}`, fix: '这是工程配置：请工程会话恢复 runtime-data/config/runninghub-owned-workflows.json' });
  else {
    let owned: any[] = [];
    try {
      const parsed = readJsonFile(ownedPath);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workflows)) {
        add({ id: 'owned_workflows', ok: false, detail: `无法解析 ${ownedPath}：缺少 workflows 数组`, fix: '这是工程配置：请工程会话检查并恢复 runtime-data/config/runninghub-owned-workflows.json' });
      } else {
        owned = parsed.workflows;
      }
    } catch (error) {
      add({ id: 'owned_workflows', ok: false, detail: `无法解析：${errorText(error)}`, fix: '这是工程配置：请工程会话检查并恢复 runtime-data/config/runninghub-owned-workflows.json' });
      owned = [];
    }
    if (!checks.some(c => c.id === 'owned_workflows')) {
      const missing = MV_REQUIRED_WORKFLOWS.filter(need => !owned.some(w => w && typeof w === 'object' && w.workflow_id === need.workflow_id && w.region === need.region));
      add({ id: 'owned_workflows', ok: !missing.length, detail: missing.length ? `自有工作流清单缺少：${missing.map(m => `${m.what}(${m.workflow_id})`).join('、')}` : 'MV 用到的自有 RunningHub 工作流都在清单里',
        fix: '这是工程配置：不要改成别人的工作流；请工程会话核对 runninghub-owned-workflows.json' });
    }
  }

  add({ id: 'native_av_route', ok: true, skipped: true, detail: '模型审核可选；默认MV流程不要求审核路由' });
  add({ id: 'omp_lock', ok: true, skipped: true, detail: '默认MV流程不调用模型审核，不占用或修改审核锁' });

  // SyncNet pinned hashes.
  const syncnetPath = join(deps.paths.configDir, SYNCNET_CONFIG);
  let syncnetWritten = false;
  if (!existsSync(syncnetPath) && flags['write-syncnet-config'] === true && runtimeOk) {
    try { const result=await deps.api.configureSyncNet({data_root:deps.paths.dataDir});
      if(result.path.replaceAll('\\','/').toLowerCase()!==syncnetPath.replaceAll('\\','/').toLowerCase())throw Error('Runtime配置目标与doctor数据目录不一致');
      syncnetWritten = result.status==='configured'; }
    catch (error) { add({ id: 'syncnet', ok: false, detail: `Runtime无法钉住 SyncNet 工具：${errorText(error)}`, fix: '先排空目标Runtime并确认宿主独占；核对固定SyncNet工具后重试，完成后恢复Runtime' }); }
  }
  if (!checks.some(c => c.id === 'syncnet')) {
    if (!existsSync(syncnetPath)) add({ id: 'syncnet', ok: false, detail: `缺少 ${syncnetPath}`, fix: '运行 acp mv doctor --write-syncnet-config 钉住工具哈希（只写这一份配置）' });
    else {
      try {
        const drift = deps.engine.verifySyncNetTool(deps.engine.readSyncNetToolConfig(syncnetPath));
        add({ id: 'syncnet', ok: drift.ok, detail: drift.ok ? `SyncNet 工具哈希与钉住的一致${syncnetWritten ? '（本次刚写入配置）' : ''}` : `SyncNet 工具已漂移：${drift.drift.map(d => `${d.what}`).join('、')}`,
          fix: '工具文件与钉住的 SHA-256 不一致：不要运行 SyncNet；核对工具目录，确认无误后由用户决定是否重新钉住' });
      } catch (error) { add({ id: 'syncnet', ok: false, detail: `SyncNet 配置无法读取：${errorText(error)}`, fix: '检查 syncnet-tool.json' }); }
    }
  }

  for (const tool of ['ffmpeg', 'ffprobe'] as const) {
    let ok = false;
    try { ok = (await deps.run(tool, ['-version'])).code === 0; } catch { ok = false; }
    add({ id: tool, ok, detail: ok ? `${tool} 可用` : `${tool} 不可用`, fix: `安装 ${tool} 并加入 PATH` });
  }
  const fontPath = join(deps.paths.fontsDir, MV_SUBTITLE_FONT_FILE);
  if (existsSync(fontPath)) { let sha = ''; try { sha = deps.engine.mediaFileSHA(fontPath); } catch { /* unreadable */ } add({ id: 'font', ok: sha !== '', detail: `默认字幕字体 Microsoft YaHei：${MV_SUBTITLE_FONT_FILE} sha256=${sha.slice(0, 16) || '读取失败'}…（方案的 subtitles.font.file_sha256 须与实际字体一致）`, fix: '字体文件不可读' }); }
  else add({ id: 'font', ok: false, detail: `缺少默认字幕字体 ${fontPath}`, fix: '安装 Microsoft YaHei，或在导演方案里改用已钉住 SHA 的字体' });
  let rawFree = 0;
  try { rawFree = deps.freeBytes(deps.paths.dataDir); } catch { rawFree = 0; }
  const free = Number.isFinite(rawFree) && rawFree >= 0 ? rawFree : 0;
  add({ id: 'disk', ok: free >= MIN_FREE_BYTES, detail: `数据盘可用 ${(free / 1024 ** 3).toFixed(1)} GB（MV 素材较大，至少 10 GB）`, fix: '清理磁盘到至少 10 GB' });

  // A passing check without a warning has nothing to fix: keep `fix` and `warn` only where they say something.
  for (const check of checks) { if (check.ok && !check.warn) delete check.fix; if (!check.warn) delete check.warn; }
  const ok = checks.filter(c => !c.skipped).every(c => c.ok);
  const failed = checks.filter(c => !c.ok && !c.skipped);
  return { schema: 'mv-doctor-v1', ok, state: ok ? 'ready' : 'not_ready', checks, paid_policy: paidPolicy, checked_at: deps.now(), exit_code: ok ? 0 : 2,
    next: ok ? done({ actor: 'agent', action: 'mv_source_lock', detail: '自检通过：问用户画幅（竖屏 9:16 还是横屏 16:9）后运行 acp mv source-lock' })
      : { actor: 'agent', action: 'fix_failed_checks', detail: failed.map(c => `${c.id}：${c.fix ?? c.detail}`).join('；') } };
}
