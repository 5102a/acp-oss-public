import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { machineConfig } from '../../config/machine.ts';
import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { RunningHubClient } from "@acp/adapter-runninghub";
import { HealthzResponse, MusicExecutionProfileHealthResponse, GpuHealthResponse, BackendsHealthResponse, ComfySystemStatsBoundary, PlatformError } from "@acp/contract";
import { probeMusicRuntime } from "../../media/music-runtime-health.ts";
import { BuildFingerprint, RUNTIME_API_PROTOCOL, runtimeInstanceRole } from '@acp/contract';
import { RUNTIME_BUILD_FINGERPRINT } from '../build-info.ts';
import { localGpuEnabled } from '../local-gpu.ts';

const REGISTRY_HOST = { resolve, readFile: (path: string) => readFileSync(path, 'utf8'), platform: process.platform };

/** Read-only local and provider health. No domain writes or credential values leave this module. */
export function registerHealthRoutes(app: FastifyInstance): void {
  // Which Runtime this is (instance_role: ACP_INSTANCE_ROLE, else production on the default port) and the HTTP surface version, so a client can refuse the wrong target before it writes.
  const identity = () => ({ instance_role: runtimeInstanceRole(process.env, { host: REGISTRY_HOST }), api_protocol: RUNTIME_API_PROTOCOL });
  app.get("/healthz", async () => responseContract(HealthzResponse, { ok: true, service: "acp-runtime", ...identity() }));
  app.get('/runtime/build-info', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return responseContract(BuildFingerprint, { ...RUNTIME_BUILD_FINGERPRINT, ...identity() });
  });

  app.get("/health/music-execution-profile", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    // The worker profile start-runtime.ps1 sets (ACP_YUE2_WORKER_EXECUTION_PROFILE); the SOP reload script carries it across a restart. The local
    // T8 worker that used it was deleted with the old music routes (2026-11-07); the value is only reported back.
    const raw = process.env.ACP_YUE2_WORKER_EXECUTION_PROFILE;
    if (raw !== undefined && raw !== "" && raw !== "e_only_worker_v1") throw new PlatformError("VALIDATION_FAILED", "音乐worker执行策略未识别", "清除未支持的执行策略或使用已验收的显式策略。", 422);
    const profile = raw === "e_only_worker_v1" ? raw : undefined;
    return responseContract(MusicExecutionProfileHealthResponse, { ok: true, worker_execution_profile: profile ?? null, default: null });
  });

  app.get("/health/gpu", async (_req, reply) => {
    // Local GPU off (ACP_LOCAL_GPU_ENABLED): nothing is probed and no device details are reported; the probe below is kept for when it is switched on.
    if (!localGpuEnabled()) return reply.code(503).send(responseContract(GpuHealthResponse, { ok: false, status: "degraded", reason: "本地 GPU 未启用（ACP_LOCAL_GPU_ENABLED），生成走 RunningHub 云端" }));
    const url = (machineConfig().comfyUrl).replace(/\/$/, "");
    try {
      const response = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return reply.code(503).send(responseContract(GpuHealthResponse, { ok: false, status: "degraded", reason: `http ${response.status}` }));
      const parsed = ComfySystemStatsBoundary.safeParse(await response.json());
      if (!parsed.success) throw new PlatformError("ADAPTER_UNAVAILABLE", "ComfyUI 健康响应字段无效", "检查后端system_stats。", 503);
      const stats = parsed.data;
      const device = (stats.devices ?? [])[0] ?? {};
      return responseContract(GpuHealthResponse, { ok: true, status: "ok", device: device.name, vram_total: device.vram_total, vram_free: device.vram_free, torch_vram_free: device.torch_vram_free, torch_version: stats.system?.comfyui_version });
    } catch (error) {
      if (error instanceof PlatformError && error.code === "INTERNAL_ERROR") throw error;
      return reply.code(503).send(responseContract(GpuHealthResponse, { ok: false, status: "degraded", reason: (error as Error).message }));
    }
  });

  app.get("/health/backends", async () => {
    const musicRead = probeMusicRuntime();
    const localGpuOn = localGpuEnabled();
    const comfyUrl = (machineConfig().comfyUrl).replace(/\/$/, "");
    const autoStartOnRun = Boolean(process.env.ACP_ENABLE_COMFY_GEN === "1" && process.env.ACP_LOCAL_GPU_PYTHON && process.env.ACP_LOCAL_GPU_DIR);
    const h3Enabled = process.env.ACP_ENABLE_LOCAL_H3 === "1";
    const gpuRead = (async () => {
      let localGpu: { ok: boolean; device?: string; vram_total?: number; vram_free?: number; used_percent?: number; h3_enabled: boolean; auto_start_on_run: boolean } = { ok: false, h3_enabled: h3Enabled, auto_start_on_run: autoStartOnRun };
      // Off: no probe, and only that it is off is reported (no device, VRAM or auto-start details).
      if (!localGpuOn) localGpu = { ok: false, h3_enabled: false, auto_start_on_run: false };
      else try {
        const response = await fetch(`${comfyUrl}/system_stats`, { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          const parsed = ComfySystemStatsBoundary.safeParse(await response.json());
          if (!parsed.success) throw new PlatformError("ADAPTER_UNAVAILABLE", "ComfyUI 健康响应字段无效", "检查后端system_stats。", 503);
          const stats = parsed.data;
          const device = (stats.devices ?? [])[0] ?? {};
          const vramTotal = device.vram_total;
          const vramFree = device.vram_free;
          const usedPercent = vramTotal && vramTotal > 0 ? Math.round(((vramTotal - (vramFree ?? 0)) / vramTotal) * 100) : undefined;
          localGpu = {
            ok: true,
            device: device.name,
            vram_total: vramTotal,
            vram_free: vramFree,
            used_percent: usedPercent,
            h3_enabled: h3Enabled,
            auto_start_on_run: autoStartOnRun,
          };
        }
      } catch {
        localGpu = { ok: false, h3_enabled: h3Enabled, auto_start_on_run: autoStartOnRun };
      }

      return localGpu;
    })();
    const cloudRead = (async () => {
      const rhKey = process.env.RUNNINGHUB_API_KEY;
      let runninghub: { ok: boolean; enabled: boolean; remain_coins?: number; remain_money?: string } = { ok: false, enabled: Boolean(rhKey) };
      if (rhKey) {
        try {
          const client = new RunningHubClient({ apiKey: rhKey });
          const status = await client.accountStatus();
          runninghub = { ok: true, enabled: true, remain_coins: status.remainCoins, remain_money: status.remainMoney };
        } catch {
          runninghub = { ok: false, enabled: true };
        }
      }
      return runninghub;
    })();
    const [music, localGpu, runninghub] = await Promise.all([musicRead, gpuRead, cloudRead]);
    return responseContract(BackendsHealthResponse, { ok: localGpu.ok || runninghub.ok, local_gpu_enabled: localGpuOn, localGpu, runninghub, music });
  });
}
