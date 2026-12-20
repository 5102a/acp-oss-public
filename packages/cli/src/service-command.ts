import { machineConfig } from './machine-config.ts';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Socket } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { PlatformError } from "@acp/contract";
import { isMcpSurface } from './surface.ts';
import { isInside, realResolve } from './path-policy.ts';

export const DEFAULT_COMFY_DIR = machineConfig().comfyDir;
export const DEFAULT_PYTHON = machineConfig().python;
export const DEFAULT_PORT = Number(new URL(machineConfig().comfyUrl).port || 80);
export const DEFAULT_HOST = new URL(machineConfig().comfyUrl).hostname;
export const DEFAULT_RECEIPT_ROOT = machineConfig().serviceReceiptDir;
export const DEFAULT_STAGING_ROOT = machineConfig().stagingDir;

export interface ServiceStatusOptions {
  port?: number;
  host?: string;
}

export interface ServiceStatusResult {
  status: "online" | "unresponsive" | "offline";
  host: string;
  port: number;
  tcp_connected: boolean;
  online: boolean;
  system_stats: Record<string, unknown> | null;
}

export interface ServiceInspectOptions {
  receipt?: string;
  port?: number;
  host?: string;
  dir?: string;
}

export interface ServiceInspectResult {
  status: "inspected";
  target: "receipt" | "port";
  host: string;
  port: number;
  tcp_connected: boolean;
  online: boolean;
  pid: number | null;
  process_alive: boolean | null;
  process_info?: {
    pid: number;
    name?: string;
    commandLine?: string;
    creationDate?: string;
  } | null;
  command: string[] | string | null;
  directory: string | null;
  log: string | null;
  receipt_path: string | null;
  receipt: Record<string, unknown> | null;
  system_stats: Record<string, unknown> | null;
}

export interface ServiceStartOptions {
  dir?: string;
  python?: string;
  port?: number;
  host?: string;
  vram_mode?: string;
  reserve_vram_gib?: number;
  attention_backend?: "sage" | "sdpa";
  disable_dynamic_vram?: boolean;
  wait_seconds?: number;
  receipt_dir?: string;
}

export interface ServiceStartResult {
  status: "started" | "already_online";
  pid?: number;
  host: string;
  port: number;
  receipt?: string;
  log?: string;
  command?: string[];
  system_stats?: Record<string, unknown> | null;
  message?: string;
}

export interface ServiceStopOptions {
  pid?: number;
  receipt?: string;
  port?: number;
  host?: string;
  force?: boolean;
}

export interface ServiceStopResult {
  status: "stopped" | "already_stopped";
  pid: number;
  stopped: boolean;
  message?: string;
  receipt?: string | null;
}

export async function checkTcp(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((res) => {
    const socket = new Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        res(ok);
      }
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}

export async function fetchSystemStats(host: string, port: number, timeoutMs = 2500): Promise<Record<string, unknown> | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const resp = await fetch(`http://${host}:${port}/system_stats`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    const err = e as { code?: string };
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    throw new PlatformError("INTERNAL_ERROR", `无法确认 PID ${pid} 的存活状态`, "保留原回执并核对进程；不能把读取失败当作进程退出。", 500);
  }
}

type ProcessInfo = { pid: number; name?: string; commandLine?: string; creationDate?: string; executablePath?: string };
export function getProcessInfo(pid: number): ProcessInfo | null {
  if (process.platform !== "win32") {
    return isPidAlive(pid) ? { pid } : null;
  }
  try {
    const raw = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object ProcessId,Name,CommandLine,ExecutablePath,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress`,
      ],
      { encoding: "utf8", timeout: 8000, windowsHide: true }
    ).trim();
    if (!raw) return null;
    const data = JSON.parse(raw);
    return {
      pid: data.ProcessId,
      name: data.Name,
      commandLine: data.CommandLine,
      creationDate: data.CreationDate,
      executablePath: data.ExecutablePath,
    };
  } catch {
    return isPidAlive(pid) ? { pid } : null;
  }
}

// shortcut: escaped/concatenated quotes and interpreter wrapper options are refused; use a native argv reader before supporting those launch forms.
function directCommandArguments(command: string): string[] | null {
  if (command.includes('\\"')) return null;
  const args: string[] = []; let rest = command.trim();
  while (rest) {
    const part = /^(?:"([^"]*)"|([^\s"]+))(?=\s|$)/.exec(rest);
    if (!part) return null;
    args.push(part[1] ?? part[2]!); rest = rest.slice(part[0].length).trimStart();
  }
  return args.length >= 2 ? args : null;
}

function sameAbsolutePath(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string' || !isAbsolute(left) || !isAbsolute(right)) return false;
  try {
    const a = realpathSync.native(left), b = realpathSync.native(right);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
}

function verifyStopIdentity(pid: number, receipt: Record<string, unknown> | null, info: ProcessInfo | null): ProcessInfo {
  const refuse = (reason: string): never => { throw new PlatformError('VALIDATION_FAILED', `拒绝停止 PID ${pid}：${reason}`, '用 service inspect 核对原进程及配置；--force 不绕过身份核验，不按端口或进程名杀进程。', 403); };
  if (!info || info.pid !== pid || typeof info.commandLine !== 'string' || !info.commandLine || typeof info.creationDate !== 'string' || !Number.isFinite(Date.parse(info.creationDate)) || typeof info.executablePath !== 'string' || !info.executablePath)
    return refuse('无法读取完整的进程命令、可执行文件和创建时间');
  const args = directCommandArguments(info.commandLine);
  const directory = receipt ? receipt.directory : DEFAULT_COMFY_DIR, command = receipt?.command;
  if (typeof directory !== 'string' || !isAbsolute(directory)) return refuse('回执缺少绝对 ComfyUI 目录');
  if (!args || !sameAbsolutePath(args[1], join(directory, 'main.py'))) return refuse('实际入口不是目标目录下的绝对 main.py 路径');
  const python = receipt ? Array.isArray(command) ? command[0] : null : DEFAULT_PYTHON;
  if (!sameAbsolutePath(info.executablePath, python) || !sameAbsolutePath(args[0], python)) return refuse('实际可执行文件与固定 Python 不一致');
  if (receipt) {
    if (!Array.isArray(command) || command.length !== args.length || !command.every(value => typeof value === 'string') ||
        !sameAbsolutePath(command[1], join(directory, 'main.py')) || command.slice(2).some((arg, index) => arg !== args[index + 2]))
      return refuse('实际启动参数与回执不一致');
    if (typeof receipt.process_creation_date !== 'string') return refuse('旧回执缺少精确进程创建时间，不能排除 PID 已复用；process_created_at 不是出生身份');
    if (receipt.process_creation_date !== info.creationDate) return refuse('进程创建时间与原回执不一致，PID 可能已复用');
  }
  return info;
}

function resolveReceiptRoot(custom?: string): string {
  const target = custom ?? DEFAULT_RECEIPT_ROOT;
  try {
    mkdirSync(target, { recursive: true });
    return target;
  } catch {
    const fallback = join(machineConfig().dataDir, "service_runs");
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

function resolveStagingDirs(customRoot?: string): { input: string; output: string; temp: string } {
  const root = customRoot ?? DEFAULT_STAGING_ROOT;
  const input = join(root, "input");
  const output = join(root, "output");
  const temp = join(root, "temp");
  try {
    mkdirSync(input, { recursive: true });
    mkdirSync(output, { recursive: true });
    mkdirSync(temp, { recursive: true });
  } catch {
    const fallback = join(machineConfig().dataDir, "service_staging");
    const fbIn = join(fallback, "input");
    const fbOut = join(fallback, "output");
    const fbTemp = join(fallback, "temp");
    mkdirSync(fbIn, { recursive: true });
    mkdirSync(fbOut, { recursive: true });
    mkdirSync(fbTemp, { recursive: true });
    return { input: fbIn, output: fbOut, temp: fbTemp };
  }
  return { input, output, temp };
}

export function findLatestReceipt(port: number, receiptRoot?: string): { path: string; data: Record<string, unknown> } | null {
  const root = receiptRoot ?? DEFAULT_RECEIPT_ROOT;
  const candidateDirs = [...new Set([root, join(machineConfig().dataDir, "service_runs")])].filter((d) => existsSync(d));
  for (const dir of candidateDirs) {
    try {
      const files = readdirSync(dir)
        .filter((f) => f.startsWith("comfyui-") && f.endsWith(".json"))
        .sort()
        .reverse();
      for (const f of files) {
        try {
          const full = join(dir, f);
          const data = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
          const hostMatch = typeof data.host === "string" && data.host.endsWith(`:${port}`);
          const portMatch = data.port === port;
          const cmdMatch = Array.isArray(data.command) && data.command.includes(String(port));
          if (hostMatch || portMatch || cmdMatch) {
            return { path: full, data };
          }
        } catch {
          // ignore corrupted single receipt
        }
      }
    } catch {
      // ignore dir access failure
    }
  }
  return null;
}

export async function serviceStatus(options: ServiceStatusOptions = {}): Promise<ServiceStatusResult> {
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  const tcpConnected = await checkTcp(host, port);
  if (!tcpConnected) {
    return {
      status: "offline",
      host: `${host}:${port}`,
      port,
      tcp_connected: false,
      online: false,
      system_stats: null,
    };
  }
  const stats = await fetchSystemStats(host, port);
  if (stats) {
    return {
      status: "online",
      host: `${host}:${port}`,
      port,
      tcp_connected: true,
      online: true,
      system_stats: stats,
    };
  }
  return {
    status: "unresponsive",
    host: `${host}:${port}`,
    port,
    tcp_connected: true,
    online: false,
    system_stats: null,
  };
}

export async function serviceInspect(options: ServiceInspectOptions = {}): Promise<ServiceInspectResult> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

  if (options.receipt) {
    const receiptPath = resolve(options.receipt);
    if (!existsSync(receiptPath)) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Receipt file not found: ${receiptPath}`,
        "提供有效的服务启动回执文件路径",
        404
      );
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    } catch {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Receipt is not valid JSON: ${receiptPath}`,
        "检查回执文件内容",
        422
      );
    }
    const pid = typeof data.pid === "number" ? data.pid : null;
    const rHost = typeof data.host === "string" ? data.host : `${host}:${port}`;
    const colonIdx = rHost.lastIndexOf(":");
    const targetHost = colonIdx !== -1 ? rHost.slice(0, colonIdx) : host;
    const targetPort = colonIdx !== -1 ? Number(rHost.slice(colonIdx + 1)) : port;

    const alive = pid !== null ? isPidAlive(pid) : null;
    const procInfo = pid !== null ? getProcessInfo(pid) : null;
    const tcpConnected = await checkTcp(targetHost, targetPort);
    const stats = tcpConnected ? await fetchSystemStats(targetHost, targetPort) : null;

    return {
      status: "inspected",
      target: "receipt",
      host: `${targetHost}:${targetPort}`,
      port: targetPort,
      tcp_connected: tcpConnected,
      online: stats !== null,
      pid,
      process_alive: alive,
      process_info: procInfo,
      command: Array.isArray(data.command) ? (data.command as string[]) : null,
      directory: typeof data.directory === "string" ? data.directory : null,
      log: typeof data.log === "string" ? data.log : null,
      receipt_path: receiptPath,
      receipt: data,
      system_stats: stats,
    };
  }

  // Inspect by port
  const matched = findLatestReceipt(port);
  const tcpConnected = await checkTcp(host, port);
  const stats = tcpConnected ? await fetchSystemStats(host, port) : null;
  const pid = matched?.data?.pid && typeof matched.data.pid === "number" ? matched.data.pid : null;
  const alive = pid !== null ? isPidAlive(pid) : null;
  const procInfo = pid !== null ? getProcessInfo(pid) : null;

  return {
    status: "inspected",
    target: "port",
    host: `${host}:${port}`,
    port,
    tcp_connected: tcpConnected,
    online: stats !== null,
    pid,
    process_alive: alive,
    process_info: procInfo,
    command: (matched?.data?.command as string[] | undefined) ?? (stats?.system as { argv?: string[] } | undefined)?.argv ?? null,
    directory: (matched?.data?.directory as string | undefined) ?? null,
    log: (matched?.data?.log as string | undefined) ?? null,
    receipt_path: matched?.path ?? null,
    receipt: matched?.data ?? null,
    system_stats: stats,
  };
}

export async function serviceStart(options: ServiceStartOptions = {}): Promise<ServiceStartResult> {
  const dir = resolve(options.dir ?? DEFAULT_COMFY_DIR);
  const python = resolve(options.python ?? DEFAULT_PYTHON);
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  const vramMode = options.vram_mode ?? "normalvram";
  const reserveVram = options.reserve_vram_gib ?? 1.0;
  const attentionBackend = options.attention_backend ?? "sage";
  const disableDynamicVram = options.disable_dynamic_vram ?? false;
  const waitSeconds = options.wait_seconds ?? 60;

  if (!["highvram", "normalvram", "lowvram", "novram", "cpu"].includes(vramMode)) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Invalid vram-mode: ${vramMode}`,
      "vram-mode 必须为 highvram, normalvram, lowvram, novram, cpu 之一；cpu只提供CPU服务，不代表GPU可渲染",
      422
    );
  }
  if (!Number.isFinite(reserveVram) || reserveVram < 0 || reserveVram > 16) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Invalid reserve-vram-gib: ${reserveVram}`,
      "reserve-vram-gib 必须为 0 到 16 之间的有效数值",
      422
    );
  }
  const mainPy = join(dir, "main.py");
  if (!existsSync(mainPy)) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `ComfyUI main.py not found at ${mainPy}`,
      "检查 --dir 或 COMFYUI_DIR 指向的 ComfyUI 根目录",
      422
    );
  }
  if (!existsSync(python)) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Pinned Python executable not found at ${python}`,
      "检查 --python 或 COMFYUI_PYTHON 路径配置",
      422
    );
  }

  // Pre-check if already online
  const stats = await fetchSystemStats(host, port);
  if (stats) {
    return {
      status: "already_online",
      host: `${host}:${port}`,
      port,
      system_stats: stats,
      message: `ComfyUI service is already online at ${host}:${port}`,
    };
  }

  const tcpConnected = await checkTcp(host, port);
  if (tcpConnected) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Port ${port} is occupied by an unrecognized or non-responding process`,
      "停止占用端口的进程或更换 --port",
      409
    );
  }

  const staging = resolveStagingDirs();
  const receiptRoot = resolveReceiptRoot(options.receipt_dir);
  const stamp = Date.now().toString() + "000000";
  const logPath = join(receiptRoot, `comfyui-${stamp}.log`);
  const receiptPath = join(receiptRoot, `comfyui-${stamp}.json`);

  const cmd: string[] = [
    python,
    mainPy,
    "--listen",
    host,
    "--port",
    String(port),
    "--disable-auto-launch",
    "--disable-api-nodes",
    "--preview-method",
    "none",
    "--cache-ram",
    "8",
    "40",
    "--input-directory",
    staging.input,
    "--output-directory",
    staging.output,
    "--temp-directory",
    staging.temp,
    ...(attentionBackend === "sage" ? ["--use-sage-attention"] : []),
    "--fast",
    "fp8_matrix_mult",
    "--reserve-vram",
    String(reserveVram),
    ...(vramMode === "normalvram" ? [] : [`--${vramMode}`]),
    ...(disableDynamicVram ? ["--disable-dynamic-vram"] : []),
  ];

  const logFd = openSync(logPath, "a");
  const child = spawn(cmd[0]!, cmd.slice(1), {
    cwd: dir,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True",
    },
  });
  closeSync(logFd);
  child.unref();

  const receipt: Record<string, unknown> = {
    status: "starting",
    pid: child.pid,
    host: `${host}:${port}`,
    port,
    directory: dir,
    command: cmd,
    log: logPath,
    vram_mode: vramMode,
    attention_backend: attentionBackend,
    reserve_vram_gib: reserveVram,
    process_created_at: Date.now() / 1000,
    process_creation_date: child.pid ? getProcessInfo(child.pid)?.creationDate ?? null : null,
  };
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), "utf8");

  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline) {
    if (child.pid && !isPidAlive(child.pid)) {
      receipt.status = "failed";
      writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
      throw new PlatformError(
        "INTERNAL_ERROR",
        `ComfyUI process exited prematurely`,
        `请核对日志: ${logPath}`,
        500
      );
    }
    const onlineStats = await fetchSystemStats(host, port);
    if (onlineStats) {
      receipt.status = "started";
      receipt.started_at = new Date().toISOString();
      writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
      return {
        status: "started",
        pid: child.pid,
        host: `${host}:${port}`,
        port,
        receipt: receiptPath,
        log: logPath,
        command: cmd,
        system_stats: onlineStats,
      };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  receipt.status = "starting_unverified";
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), "utf8");
  throw new PlatformError(
    "RUNTIME_BUSY",
    `ComfyUI 在 ${waitSeconds} 秒内未通过健康检查`,
    `保留进程与日志供核对: ${logPath}`,
    504
  );
}

export async function serviceStop(options: ServiceStopOptions = {}): Promise<ServiceStopResult> {
  let targetPid: number | null = options.pid ?? null;
  let receiptPath: string | null = options.receipt ? resolve(options.receipt) : null;
  const requestedPort = !receiptPath && targetPid === null ? options.port : undefined;
  let receipt: Record<string, unknown> | null = null, receiptText: string | null = null;
  if (!receiptPath && targetPid === null && options.port) receiptPath = findLatestReceipt(options.port)?.path ?? null;
  if (receiptPath) {
    if (!existsSync(receiptPath)) throw new PlatformError('VALIDATION_FAILED', `Receipt file not found: ${receiptPath}`, '提供原服务的有效启动回执；不会忽略坏回执改杀另一个 PID。', 404);
    try {
      receiptText = readFileSync(receiptPath, 'utf8');
      const parsed: unknown = JSON.parse(receiptText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).pid !== 'number') throw new Error('missing PID');
      receipt = parsed as Record<string, unknown>; targetPid = receipt.pid as number;
    } catch { throw new PlatformError('VALIDATION_FAILED', '服务回执不是有效的带 PID 的 JSON 对象', '核对原启动回执；不会忽略无法读取的身份。', 422); }
  }
  if (targetPid === null) throw new PlatformError('VALIDATION_FAILED', '停止服务须提供 --pid 或 --receipt', 'acp service stop --pid <PID> 或 acp service stop --receipt <回执路径>', 422);
  if (!Number.isSafeInteger(targetPid) || targetPid <= 4) throw new PlatformError('VALIDATION_FAILED', `Invalid PID: ${targetPid}`, 'PID 必须为大于 4 的有效正整数', 422);
  if (requestedPort !== undefined) {
    const command = receipt?.command, at = Array.isArray(command) ? command.indexOf('--port') : -1;
    if (!Array.isArray(command) || at < 0 || command[at + 1] !== String(requestedPort))
      throw new PlatformError('VALIDATION_FAILED', '历史回执的实际 --port 参数不匹配目标端口，拒绝停止', '提供匹配的原启动回执；不会按命令中的任意数字或扫描端口杀进程。', 403);
  }
  const markStopped = () => {
    if (!receiptPath || !receipt) return;
    if (readFileSync(receiptPath, 'utf8') !== receiptText) throw new PlatformError('RUNTIME_BUSY', '进程已退出，但服务回执已被其他操作修改；未覆盖回执', '重新 inspect 原回执与进程身份。', 409);
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, status: 'stopped', stopped_at: new Date().toISOString() }, null, 2), 'utf8');
  };
  if (!isPidAlive(targetPid)) {
    markStopped();
    return { status: 'already_stopped', pid: targetPid, stopped: false, message: `进程 ${targetPid} 当前未在运行`, receipt: receiptPath };
  }
  const original = verifyStopIdentity(targetPid, receipt, getProcessInfo(targetPid));
  const current = verifyStopIdentity(targetPid, receipt, getProcessInfo(targetPid));
  if (current.creationDate !== original.creationDate || current.commandLine !== original.commandLine || current.executablePath !== original.executablePath)
    throw new PlatformError('VALIDATION_FAILED', `拒绝停止 PID ${targetPid}：执行前进程身份已变化`, '重新 inspect 当前进程；不继续终止、不自动强杀。', 403);
  let killFailed = false;
  try {
    if (process.platform === 'win32') execFileSync('taskkill.exe', [...(options.force ? ['/F'] : []), '/PID', String(targetPid), '/T'], { stdio: 'ignore', timeout: 8000, windowsHide: true });
    else process.kill(targetPid, options.force ? 'SIGKILL' : 'SIGTERM');
  } catch { killFailed = true; }
  const deadline = Date.now() + 3000;
  while (isPidAlive(targetPid) && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
  if (isPidAlive(targetPid)) throw new PlatformError('RUNTIME_BUSY', `${killFailed ? '停止命令失败' : '停止后进程未退出'}：PID ${targetPid} 仍在运行，回执未标为 stopped`, '保留原回执并 inspect；不会自动追加强杀。', 409);
  markStopped();
  return { status: 'stopped', pid: targetPid, stopped: true, receipt: receiptPath };
}

/** The hosts `service start --host` accepts on the MCP surface (a bracketed ::1 is the same address). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

/** The ComfyUI start receipts the platform itself wrote: `comfyui-*.json` in the service receipt folder and in `<dataDir>/service_runs` (the fallback folder service start uses), newest first. */
function platformServiceReceipts(env: NodeJS.ProcessEnv): { path: string; data: Record<string, unknown> }[] {
  const machine = machineConfig(env), found: { path: string; data: Record<string, unknown> }[] = [];
  for (const dir of [...new Set([machine.serviceReceiptDir, join(machine.dataDir, 'service_runs')])]) {
    let names: string[];
    try { names = readdirSync(dir).filter(name => name.startsWith('comfyui-') && name.endsWith('.json')).sort().reverse().slice(0, 200); } catch { continue; }
    for (const name of names) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) found.push({ path: join(dir, name), data: parsed as Record<string, unknown> });
      } catch { /* a damaged receipt is not evidence of anything */ }
    }
  }
  return found;
}

/**
 * The MCP-surface rules of the service group. They hold in every ACP_MCP_PATH_POLICY mode (they are not part of the audit): what starts or stops a process on this machine is never
 * audit-only. `body` is the JSON request body of the call; `sub` is the effective subcommand.
 *   any service command   no JSON request body: the flags are the only way to pass a parameter, so a body cannot carry one around the checks below (status, inspect and the rest read body fields as a fallback)
 *   status, inspect       --host only a loopback address: their probes never reach another machine
 *   start                 --host only a loopback address (127.0.0.1, ::1, localhost); --port only the ComfyUI port of the machine configuration (ACP_COMFYUI_URL, default 8188).
 *                         --python, --dir and --receipt-dir are refused by path-policy.ts (kinds exe / forbidden), so the platform's own ComfyUI, Python and receipt folder are used
 *   stop                  only a process the platform itself started: --receipt inside the service receipt folder; --port with a platform receipt for that port; a --pid (or a bare pid) that a
 *                         platform receipt records (and, with --receipt too, the pid of that receipt). The identity checks of serviceStop still run on top.
 */
export function assertMcpServiceCall(sub: string | undefined, positional: readonly string[], flags: Record<string, string | boolean>, body: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  const refuse: (message: string, fix: string, code?: string) => never = (message, fix, code = 'VALIDATION_FAILED') => { throw new PlatformError(code, message, fix, 403); };
  if (Object.keys(body).length > 0)
    refuse(`acp service ${sub ?? ''} 在 MCP 面上不接受请求体（收到字段：${Object.keys(body).slice(0, 8).join('、')}）`, '本机服务命令的参数只能用命令行参数给出（--port、--host、--receipt、--pid 等）；不要传 input。');
  if ((sub === 'start' || sub === 'status' || sub === 'inspect') && flags.host !== undefined) {
    const host = String(flags.host).trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
    if (!LOOPBACK_HOSTS.has(host)) refuse(`service ${sub} --host 只允许回环地址，收到 ${String(flags.host)}`, '在 MCP 面上本机服务命令只连本机：--host 只能是 127.0.0.1、::1 或 localhost；不给 --host 就用平台配置的默认值。');
  }
  if (sub === 'start') {
    if (flags.port !== undefined) {
      const comfy = new URL(machineConfig(env).comfyUrl), own = Number(comfy.port || (comfy.protocol === 'https:' ? 443 : 80));
      if (Number(flags.port) !== own) refuse(`service start --port 只允许平台自己的 ComfyUI 端口 ${own}，收到 ${String(flags.port)}`, `端口由平台配置固定（ACP_COMFYUI_URL，默认 8188）；不给 --port 就用 ${own}。`);
    }
    return;
  }
  if (sub !== 'stop') return;
  const machine = machineConfig(env);
  const receiptDirs = [...new Set([machine.serviceReceiptDir, join(machine.dataDir, 'service_runs')])];
  const receipts = platformServiceReceipts(env);
  const pidOf = (data: Record<string, unknown>): number | undefined => (typeof data.pid === 'number' ? data.pid : undefined);
  const pidRaw = flags.pid ?? (positional[0] !== undefined && /^\d+$/.test(positional[0]) ? positional[0] : undefined);
  const pid = pidRaw !== undefined ? Number(pidRaw) : undefined;
  const where = `平台的服务回执目录（${receiptDirs.join('、')}）`;
  if (typeof flags.receipt === 'string') {
    const real = realResolve(resolve(flags.receipt));
    if (real === undefined || !receiptDirs.some(dir => { const root = realResolve(dir); return root !== undefined && isInside(root, real); }))
      refuse(`service stop --receipt 必须在${where}里，收到 ${flags.receipt}`, '在 MCP 面上只能停止平台自己启动的服务：回执只认平台自己写出的那份；先用 acp service inspect --port <端口> 看回执路径。', 'PATH_NOT_ALLOWED');
    if (pid !== undefined) {
      let recorded: number | undefined;
      try { recorded = pidOf(JSON.parse(readFileSync(real, 'utf8')) as Record<string, unknown>); } catch { recorded = undefined; }
      if (recorded !== pid) refuse(`--receipt 与 --pid 不一致：回执里记录的 PID 不是 ${pid}`, '只给 --receipt（它就是要停的服务），或者只给回执里记录的那个 PID。');
    }
    return;
  }
  if (pid !== undefined) {
    if (!receipts.some(receipt => pidOf(receipt.data) === pid))
      refuse(`PID ${pid} 不在${where}的任何回执里，不是平台自己启动的服务`, '在 MCP 面上只能停止平台启动并记了回执的 ComfyUI；用 --receipt <回执> 或 --port <端口>（需要有该端口的平台回执）。');
    return;
  }
  if (flags.port !== undefined) {
    const port = Number(flags.port);
    const matched = receipts.some(({ data }) => (typeof data.host === 'string' && data.host.endsWith(`:${port}`)) || data.port === port || (Array.isArray(data.command) && data.command.includes(String(port))));
    if (!matched) refuse(`${where}里没有端口 ${port} 的回执，不能按端口停止`, '在 MCP 面上 --port 只通过平台回执找到要停的服务；该端口上的进程不是平台启动的就不能经 MCP 停止。');
  }
}

export async function runServiceCLI(
  sub: string | undefined,
  positional: string[],
  flags: Record<string, string | boolean>,
  body: Record<string, unknown>,
  env?: NodeJS.ProcessEnv
): Promise<unknown> {
  const effectiveSub = sub ?? (positional.length > 0 && !positional[0]?.startsWith("--") ? positional.shift() : undefined);
  // The environment of this call, not process.env: an in-process MCP call carries the marker only in its own io.env.
  if (env !== undefined && isMcpSurface(env)) assertMcpServiceCall(effectiveSub, positional, flags, body, env);
  switch (effectiveSub) {
    case "status": {
      const portRaw = flags.port ?? body.port ?? positional[0] ?? DEFAULT_PORT;
      const port = Number(portRaw);
      const host = String(flags.host ?? body.host ?? DEFAULT_HOST);
      return await serviceStatus({ port, host });
    }
    case "inspect": {
      const receiptRaw = flags.receipt ?? body.receipt ?? (positional[0]?.endsWith(".json") ? positional[0] : undefined);
      const receipt = typeof receiptRaw === "string" ? receiptRaw : undefined;
      const portRaw = flags.port ?? body.port;
      const port = portRaw !== undefined ? Number(portRaw) : undefined;
      const host = String(flags.host ?? body.host ?? DEFAULT_HOST);
      const dir = typeof flags.dir === "string" ? flags.dir : typeof body.dir === "string" ? body.dir : undefined;
      return await serviceInspect({ receipt, port, host, dir });
    }
    case "start": {
      const dir = typeof flags.dir === "string" ? flags.dir : typeof body.dir === "string" ? body.dir : undefined;
      const python = typeof flags.python === "string" ? flags.python : typeof body.python === "string" ? body.python : undefined;
      const portRaw = flags.port ?? body.port ?? DEFAULT_PORT;
      const port = Number(portRaw);
      const host = String(flags.host ?? body.host ?? DEFAULT_HOST);
      const vramMode = String(flags["vram-mode"] ?? body["vram-mode"] ?? body.vram_mode ?? "normalvram");
      const reserveRaw = flags["reserve-vram-gib"] ?? body["reserve-vram-gib"] ?? body.reserve_vram_gib ?? 1.0;
      const reserveVram = Number(reserveRaw);
      const attentionBackend = (flags["attention-backend"] ?? body["attention-backend"] ?? body.attention_backend ?? "sage") as "sage" | "sdpa";
      const disableDynamicVram = Boolean(flags["disable-dynamic-vram"] ?? body["disable-dynamic-vram"] ?? body.disable_dynamic_vram ?? false);
      const waitSecondsRaw = flags["wait-seconds"] ?? body["wait-seconds"] ?? body.wait_seconds ?? 60;
      const waitSeconds = Number(waitSecondsRaw);
      const receiptDir = typeof flags["receipt-dir"] === "string" ? flags["receipt-dir"] : typeof body["receipt-dir"] === "string" ? (body["receipt-dir"] as string) : undefined;
      return await serviceStart({
        dir,
        python,
        port,
        host,
        vram_mode: vramMode,
        reserve_vram_gib: reserveVram,
        attention_backend: attentionBackend,
        disable_dynamic_vram: disableDynamicVram,
        wait_seconds: waitSeconds,
        receipt_dir: receiptDir,
      });
    }
    case "stop": {
      const receiptRaw = flags.receipt ?? body.receipt;
      const receipt = typeof receiptRaw === "string" ? receiptRaw : undefined;
      const pidRaw = flags.pid ?? body.pid ?? (positional[0] && /^\d+$/.test(positional[0]) ? positional[0] : undefined);
      const pid = pidRaw !== undefined ? Number(pidRaw) : undefined;
      const portRaw = flags.port ?? body.port;
      const port = portRaw !== undefined ? Number(portRaw) : undefined;
      const force = Boolean(flags.force ?? body.force ?? false);
      return await serviceStop({ receipt, pid, port, force });
    }
    // Runtime maintenance (replaces scripts/runtime-maintenance-restart.ps1): drain / resume / maintenance-status / restart, and runtime-start for a Runtime that is down.
    case "drain":
    case "resume":
    case "maintenance-status":
    case "restart":
    case "runtime-start": {
      const { runServiceMaintenanceCLI } = await import("./service-maintenance.ts");
      // The Runtime URL comes from this call's environment (an in-process call, MCP or a test, carries its own ACP_URL), never silently from process.env.
      return await runServiceMaintenanceCLI(effectiveSub, flags, env !== undefined ? { env } : {});
    }
    default:
      throw new PlatformError(
        "VALIDATION_FAILED",
        `未知 service 子命令: ${effectiveSub ?? "未提供"}`,
        "支持的子命令: service start | inspect | status | stop | drain | resume | maintenance-status | restart | runtime-start",
        422
      );
  }
}
