import { useEffect, useState } from "react";
import { api, type BackendsHealth } from "../../api.ts";
import { StatusChip, type ChipTone } from "../../design-system/index.ts";

export function BackendsHealthBadge() {
  const [backends, setBackends] = useState<BackendsHealth | null>(null);
  const [healthError, setHealthError] = useState(false);
  useEffect(() => {
    let current = true, inFlight = false;
    const load = async () => {
      if (!current || document.hidden || inFlight) return;
      inFlight = true;
      try {
        const next = await api.system.getBackendsHealth();
        if (current) { setBackends(next); setHealthError(false); }
      } catch {
        if (current) { setBackends(null); setHealthError(true); }
      } finally { inFlight = false; }
    };
    void load();
    const timer = window.setInterval(load, 5000);
    document.addEventListener("visibilitychange", load);
    return () => {
      current = false;
      document.removeEventListener("visibilitychange", load);
      window.clearInterval(timer);
    };
  }, []);

  return <BackendsHealthReadout backends={backends} healthError={healthError} />;
}

export function BackendsHealthReadout({ backends, healthError = false }: { backends: BackendsHealth | null; healthError?: boolean }): JSX.Element {
  const gpu = backends?.localGpu;
  // The local GPU is an option only when the Runtime has it on; when it says off, its chip is not shown at all.
  const showGpu = backends?.local_gpu_enabled !== false;
  const rh = backends?.runninghub;

  const gpuTotal = gpu?.vram_total ?? 0;
  const gpuFree = gpu?.vram_free ?? 0;
  const usedPercent =
    gpu?.used_percent !== undefined
      ? gpu.used_percent
      : gpuTotal > 0
      ? Math.round(((gpuTotal - gpuFree) / gpuTotal) * 100)
      : null;

  const gpuTitle = gpu
    ? (gpu.ok
        ? `本地 GPU: ${gpu.device ?? "就绪"} (${usedPercent !== null ? `${usedPercent}% VRAM` : "OK"})`
        : gpu.auto_start_on_run ? "本地 GPU: 待启动，运行时自动拉起 ComfyUI" : "本地 GPU: 未连接或降级")
    : healthError ? "本地 GPU 状态不可用" : "本地 GPU 检测中";

  const rhTitle = rh
    ? (rh.enabled
        ? (rh.ok
            ? `RunningHub 云端: 已连通 | 积分: ${rh.remain_coins?.toLocaleString() ?? 0} coins | 余额: ¥${rh.remain_money ?? "0.00"}`
            : "RunningHub 云端: 已启用但连接失败")
        : "RunningHub 云端: 未配置 API Key")
    : healthError ? "RunningHub 状态不可用" : "RunningHub 检测中";

  const gpuTone: ChipTone = gpu?.ok ? "done" : gpu && !gpu.auto_start_on_run ? "stall" : "neutral";
  const cloudTone: ChipTone = rh?.enabled ? (rh.ok ? "done" : "fail") : "neutral";

  return (
    <div className="backends-status-bar">
      {showGpu && <StatusChip className="gpu-chip" tone={gpuTone} title={gpuTitle}>
        {gpu ? (gpu.ok ? "GPU 就绪" : gpu.auto_start_on_run ? "GPU 待启动" : "GPU 降级") : healthError ? "GPU 状态不可用" : "GPU 检测中"}
        {usedPercent !== null && <> <strong>{usedPercent}% VRAM</strong></>}
      </StatusChip>}

      <StatusChip className="cloud-chip" tone={cloudTone} title={rhTitle}>
        <span className="cloud-label">
          {rh?.enabled
            ? (rh.ok
                ? `RunningHub: ${(rh.remain_coins ?? 0).toLocaleString()} coins`
                : "RunningHub: 连接异常")
            : healthError ? "RunningHub: 状态不可用" : "RunningHub: 检测中"}
        </span>
        {rh?.ok && rh.remain_money !== undefined && (
          <> <strong className="cloud-money">¥{rh.remain_money}</strong></>
        )}
      </StatusChip>
    </div>
  );
}
