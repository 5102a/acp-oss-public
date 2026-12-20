import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PlatformError } from "@acp/contract";

const bootstrapScript = fileURLToPath(new URL("../../../scripts/comfyui-bootstrap.py", import.meta.url));

export interface LocalGpuLaunchConfig {
  baseUrl: string;
  python: string;
  comfyDir: string;
  pythonPath?: string;
  logFile: string;
  startupTimeoutMs?: number;
}

/** Starts a missing local ComfyUI instance only when a real GPU run needs it. */
export class LocalGpuSupervisor {
  private starting: Promise<void> | null = null;

  constructor(private readonly config: LocalGpuLaunchConfig) {}

  private async probe(): Promise<{ ok: boolean; responded: boolean; cpuOnly?:boolean }> {
    try {
      const response = await fetch(`${this.config.baseUrl}/system_stats`, { signal: AbortSignal.timeout(2_000) });
      if (!response.ok) return { ok: false, responded: true };
      const body = await response.json() as { devices?: Array<{type?:string}> };
      const valid=Array.isArray(body.devices),gpu=valid&&body.devices!.some(d=>d.type==='cuda');
      return { ok:gpu,responded:true,cpuOnly:valid&&!gpu };
    } catch {
      return { ok: false, responded: false };
    }
  }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "本地 GPU 任务已取消", "重新运行节点。", 409);
    const state = await this.probe();
    if (state.ok) return;
    if(state.cpuOnly)throw new PlatformError('COMFY_UNAVAILABLE','ComfyUI服务可用，但当前没有CUDA GPU','保留原任务；恢复显卡后再验证GPU渲染，不能以CPU服务冒充GPU就绪。',503);
    if (state.responded) throw new PlatformError("COMFY_UNAVAILABLE", "配置的端口已有服务响应，但不是健康的 ComfyUI", "检查 ACP_COMFYUI_URL 所指向的服务。", 503);
    if (!this.starting) {
      this.starting = this.startAndWait().finally(() => { this.starting = null; });
    }
    await this.starting;
    if (signal?.aborted) throw new PlatformError("TASK_NOT_RUNNABLE", "本地 GPU 任务已取消", "重新运行节点。", 409);
  }

  private async startAndWait(): Promise<void> {
    const url = new URL(this.config.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
      throw new PlatformError("COMFY_UNAVAILABLE", "本地 GPU 自动启动只支持 127.0.0.1 上的 HTTP 服务地址", "检查 ACP_COMFYUI_URL；远程服务必须由其所在机器启动。", 503);
    }
    const python = resolve(this.config.python);
    const comfyDir = resolve(this.config.comfyDir);
    if (!existsSync(python) || !existsSync(join(comfyDir, "main.py")) || !existsSync(bootstrapScript)) {
      throw new PlatformError("COMFY_UNAVAILABLE", "本地 GPU 启动程序或 ComfyUI 目录不存在", "检查 ACP_LOCAL_GPU_PYTHON 和 ACP_LOCAL_GPU_DIR。", 503);
    }
    const logFile = resolve(this.config.logFile);
    mkdirSync(dirname(logFile), { recursive: true });
    for (let attempt = 1; attempt <= 5; attempt++) {
      // A native extension can crash during import on this Windows host. Retry
      // only after the child really exited; never launch over a live process.
      const current = await this.probe();
      if (current.ok) return;
      if (current.responded) throw new PlatformError("COMFY_UNAVAILABLE", "配置的端口已有非健康服务响应", "检查 ACP_COMFYUI_URL 所指向的服务。", 503);
      appendFileSync(logFile, `\n[ACP] ComfyUI start attempt ${attempt} at ${new Date().toISOString()}\n`);
      const log = openSync(logFile, "a");
      let child;
      try {
        child = spawn(python, [bootstrapScript, comfyDir, "--listen", url.hostname, "--port", url.port || "80", "--disable-auto-launch", "--disable-api-nodes", "--disable-dynamic-vram"], {
          cwd: resolve(dirname(bootstrapScript), ".."),
          env: { ...process.env, ...(this.config.pythonPath ? { PYTHONPATH: this.config.pythonPath } : {}) },
          detached: true,
          windowsHide: true,
          stdio: ["ignore", log, log],
        });
      } catch (error) {
        throw new PlatformError("COMFY_UNAVAILABLE", `本地 GPU 后端启动失败：${String(error)}`, "检查本机 Python 与 ComfyUI 安装。", 503);
      } finally {
        closeSync(log);
      }
      const launchError = new Promise<never>((_, reject) => child.once("error", reject));
      child.unref();
      const deadline = Date.now() + (this.config.startupTimeoutMs ?? 120_000);
      while (Date.now() < deadline) {
        await Promise.race([new Promise((done) => setTimeout(done, 1_000)), launchError]);
        if ((await this.probe()).ok) return;
        if (child.exitCode !== null) break;
      }
      if (child.exitCode === null) {
        throw new PlatformError("COMFY_UNAVAILABLE", `本地 GPU 后端仍在启动但未就绪，查看 ${logFile}`, "检查 ComfyUI 启动日志，避免重复启动。", 503);
      }
      appendFileSync(logFile, `[ACP] ComfyUI exited with code ${child.exitCode}\n`);
      if (attempt < 5) await new Promise((done) => setTimeout(done, Math.min(attempt * 1_000, 3_000)));
    }
    throw new PlatformError("COMFY_UNAVAILABLE", `本地 GPU 后端连续五次启动失败，查看 ${logFile}`, "检查本机 ComfyUI 原生扩展与模型依赖。", 503);
  }
}
