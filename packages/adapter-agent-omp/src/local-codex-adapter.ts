import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { PlatformError, type AgentRole, type AgentSession, type AgentStepResponse } from "@acp/contract";
import type { AgentAdapter, AgentStepContext } from "@acp/sdk";

const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const DISABLED = ["shell_tool", "unified_exec", "code_mode", "code_mode_host", "apps", "plugins", "hooks", "browser_use", "browser_use_external", "computer_use", "multi_agent", "multi_agent_v2", "image_generation", "memories", "shell_snapshot", "workspace_dependencies", "skill_mcp_dependency_install", "remote_control", "remote_plugin", "enable_mcp_apps"];
export type LocalCodexOptions = {
  cliPath: string; codexHome: string; nodePath?: string; model: string; reasoningEffort?: "low" | "medium" | "high";
  timeoutMs?: number;
  receiptDir?: string;
  spawnImpl?: typeof spawn;
  cleanupImpl?: typeof rmSync;
};
const redact = (text: string) => text.split(/\r?\n/).map(line => /authorization|bearer|api.?key|access.?token|refresh.?token|id.?token|password/i.test(line) ? "[redacted credential-bearing diagnostic]" : line.replace(/eyJ[A-Za-z0-9_.-]{30,}/g, "[redacted JWT]").replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted key]")).join("\n");
const permittedStartupWarning = (event: Record<string, any>, model: string, turnStarted: boolean): boolean => {
  if (turnStarted || event.type !== "item.completed" || event.item?.type !== "error" || typeof event.item.message !== "string") return false;
  const message: string = event.item.message;
  return message === "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`." || message === `Model metadata for \`${model}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.` || /^Under-development features enabled: skip_host_skill_discovery\. Under-development features are incomplete and may behave unpredictably\. To suppress this warning, set `suppress_unstable_features_warning = true` in .+config\.toml\.$/.test(message);
};
export function assertChatgptOnlyAuth(codexHome: string): void {
  try {
    const auth = JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8"));
    if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || !auth.tokens?.access_token || !auth.tokens?.id_token) throw new Error("not subscription auth");
  } catch { throw new PlatformError("ADAPTER_UNAVAILABLE", "本机Codex缺少有效ChatGPT账号绑定或存在APIkey认证。", "使用现有ChatGPT账号登录；禁止APIkey或付费API替代。", 503); }
}
function safeEnvironment(codexHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]) if (process.env[name]) env[name] = process.env[name];
  env.PATH = process.env.SystemRoot ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin";
  env.CODEX_HOME = codexHome;
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    if (env[name.toUpperCase()]) continue;
    const value = process.env[name]; if (!value) continue;
    try {
      const u = new URL(value);
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const loopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host) && host.split(".").every(n => Number(n) <= 255);
      if (loopback && ["http:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash && /^\w+:\/\/(?:\[[^\]]+\]|[^\/?#@]+)$/.test(value)) env[name] = value;
    } catch { /* Remote, credential-bearing or malformed proxies are not inherited. */ }
  }
  return env;
}
/** Uses a real local Codex process and existing ChatGPT subscription auth.
 * It never resumes/retries unknown turns and never treats local IDs as cloud IDs.
 * Config and OS environment restrict external API paths; JSONL tool activities
 * are rejected. This is not an attestation that every CLI tool is absent. */
export class LocalCodexAgentAdapter implements AgentAdapter {
  readonly id = "local-codex-chatgpt-subscription";
  readonly supportedRoles: readonly AgentRole[] = ["director", "storyboarder", "stylist", "dispatcher", "reviewer", "custom"];
  private readonly sessions = new Map<string, AgentSession>();
  private readonly attempted = new Set<string>();
  constructor(private readonly options: LocalCodexOptions) {}
  async createSession(projectId: string, title?: string): Promise<AgentSession> {
    const at = new Date().toISOString();
    const s: AgentSession = { session_id: `local_codex_sess_${randomUUID()}`, project_id: projectId, title: title ?? "本机Codex账号创作", execution_mode: "real_model", active_role: "reviewer", messages: [], current_graph_revision: 0, created_at: at, updated_at: at };
    this.sessions.set(s.session_id, s); return s;
  }
  getSession(id: string): AgentSession | undefined { return this.sessions.get(id); }
  restoreSession(s: AgentSession): void { this.sessions.set(s.session_id, s); if (s.messages.some(m => m.metadata.local_codex_submission_attempted)) this.attempted.add(s.session_id); }
  async step(ctx: AgentStepContext): Promise<AgentStepResponse> {
    const session = this.sessions.get(ctx.sessionId);
    if (!session || session.project_id !== ctx.projectId) throw new PlatformError("AGENT_NOT_FOUND", "本机Codex会话/项目不匹配", "使用本项目独立会话。", 404);
    const receiptRoot = this.options.receiptDir ?? join(tmpdir(), "acp-local-codex-receipts");
    const receiptFile = join(receiptRoot, `${sha(ctx.sessionId)}.json`);
    if (this.attempted.has(ctx.sessionId) || existsSync(receiptFile)) throw new PlatformError("TASK_NOT_RUNNABLE", "本机会话已有提交intent，不允许未知重提", "对账原turn或建立经批准的新闭包。", 409);
    assertChatgptOnlyAuth(this.options.codexHome);
    if (!existsSync(this.options.cliPath)) throw new PlatformError("ADAPTER_UNAVAILABLE", "本机Codex CLI不存在", "配置真实本机CLI路径。", 503);
    if (!/^gpt-[A-Za-z0-9.-]+$/.test(this.options.model)) throw new Error("Invalid managed Codex model");
    const dir = mkdtempSync(join(tmpdir(), "acp-local-codex-"));
    const native = /\.exe$/i.test(this.options.cliPath);
    const transportProxyNames = Object.keys(safeEnvironment(this.options.codexHome)).filter(n => /^(http|https|all)_proxy$/i.test(n));
    const at = new Date().toISOString(); const args = [...(native ? [] : [this.options.cliPath]), "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--strict-config", "--sandbox", "read-only", "--skip-git-repo-check", "--color", "never", "-C", dir, "-m", this.options.model];
    for (const key of DISABLED) args.push("--disable", key);
    for (const value of ['web_search="disabled"', 'mcp_servers={}', 'approval_policy="never"', 'forced_login_method="chatgpt"', 'model_provider="openai"', `model_reasoning_effort="${this.options.reasoningEffort ?? "medium"}"`, 'shell_environment_policy.inherit="none"', 'features.skip_host_skill_discovery=true', 'suppress_unstable_features_warning=true', 'history.persistence="none"']) args.push("-c", value);
    const observations: Record<string, unknown>[] = [];
    try {
      for (const [i, a] of (ctx.input.attachments ?? []).entries()) {
        if (!["image/png", "image/jpeg", "image/webp"].includes(a.mime) || a.representation && a.representation !== "source_image") throw new Error("Only complete real source images are supported");
        const bytes = Buffer.from(a.bytes_base64, "base64");
        if (sha(bytes) !== a.sha256 || a.source_sha256 && a.source_sha256 !== a.sha256 || bytes.length > 10 * 1024 * 1024) throw new Error("Actual image hash/observation envelope mismatch");
        const path = join(dir, `image-${i}.${a.mime === "image/png" ? "png" : a.mime === "image/jpeg" ? "jpg" : "webp"}`);
        writeFileSync(path, bytes); args.push("-i", path);
        observations.push({ material_id: a.material_id, mime: a.mime, source_sha256: a.sha256, representation: "source_image" });
      }
      args.push("-");
      const prompt = ["你是ACP本机Codex账号执行器。只读完整显式输入；禁止调用任何工具、命令、网页、MCP、插件或额外付费API。只输出用户要求的正文/JSON，不声称执行或修改项目。", `专业角色：${String(ctx.input.context?.professional_role ?? session.active_role)}`, `历史完整文本：${JSON.stringify(session.messages.map(m => ({ role: m.role, content: m.content })))}`, ctx.input.text].join("\n\n");
      mkdirSync(receiptRoot, { recursive: true });
      writeFileSync(receiptFile, JSON.stringify({ schema: "local-codex-process-attempt-v1", session_id: ctx.sessionId, project_id: ctx.projectId, status: "pending", started_at: at, temp_dir: dir, cli_entry_kind: native ? "native_executable" : "node_js_launcher", transport_proxy_adopted: transportProxyNames, argv_sha256: sha(JSON.stringify(args)), stdin_sha256: sha(prompt) }), { flag: "wx" });
      this.attempted.add(ctx.sessionId);
      const pending = { message_id: `msg_${randomUUID()}`, role: "user" as const, content: String(ctx.input.context?.original_user_text ?? ctx.input.text), refs: ctx.input.refs ?? [], metadata: { local_codex_submission_attempted: true, reference_preprocessing: observations, attached_materials: observations }, created_at: at };
      session.messages.push(pending);
      const result = await this.execute(args, dir, prompt);
      writeFileSync(receiptFile, JSON.stringify({ schema: "local-codex-process-attempt-v1", session_id: ctx.sessionId, project_id: ctx.projectId, status: "process_completed_unverified", started_at: at, temp_dir: dir, cli_entry_kind: native ? "native_executable" : "node_js_launcher", transport_proxy_adopted: transportProxyNames, stdout_jsonl: result.stdout, stdout_sha256: sha(result.stdout), stderr_redacted: redact(result.stderr), stderr_sha256: sha(result.stderr), exit_code: result.code, process_id: result.pid }));
      const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line) as Record<string, any>);
      const started = events.filter(e => e.type === "thread.started"); const completed = events.filter(e => e.type === "turn.completed");
      let turnStarted = false; const startupWarnings: string[] = [];
      for (const event of events) {
        if (permittedStartupWarning(event, this.options.model, turnStarted)) { startupWarnings.push(event.item.message); continue; }
        if (event.type === "turn.started") turnStarted = true;
        if (["turn.failed", "error"].includes(event.type) || event.item && !["agent_message", "reasoning"].includes(event.item.type)) throw new Error("Actual CLI error or forbidden tool event");
      }
      if (started.length !== 1 || typeof started[0]?.thread_id !== "string" || completed.length !== 1 || events.filter(e => e.type === "turn.started").length !== 1) throw new Error("Missing actual independent thread/turn receipt");
      const finals = events.filter(e => e.type === "item.completed" && e.item?.type === "agent_message");
      const reply = finals.map(e => e.item.text).filter(v => typeof v === "string").join("\n").trim();
      const usage = completed[0]!.usage;
      if (!reply || !usage || !["input_tokens", "output_tokens"].every(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0)) throw new Error("Actual turn lacks final reply or token usage");
      const receipt = { schema: "local-codex-process-receipt-v1", authentication_mode: "chatgpt", billing_scope: "existing_account_subscription", thread_id: started[0]!.thread_id, process_id: result.pid, exit_code: result.code, started_at: at, completed_at: new Date().toISOString(), stdout_jsonl: result.stdout, stdout_sha256: sha(result.stdout), stderr_sha256: sha(result.stderr), argv_sha256: sha(JSON.stringify(args)), stdin_sha256: sha(prompt), cli_sha256: sha(readFileSync(this.options.cliPath)), cli_entry_kind: native ? "native_executable" : "node_js_launcher", transport_proxy_adopted: transportProxyNames, startup_warnings: startupWarnings, tool_policy: "managed_disabled_features_readonly_reject_tool_events" };
      session.messages.push({ message_id: `msg_${randomUUID()}`, role: "assistant", content: reply, refs: [], metadata: { provider_request_id: `local-codex-turn:${receipt.thread_id}:${receipt.stdout_sha256}`, provider_identity_kind: "local_process_turn", model: this.options.model, output_token_limit_applied: false, provider_usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_input_tokens: Number.isSafeInteger(usage.cached_input_tokens) ? usage.cached_input_tokens : null }, local_process_receipt: receipt }, created_at: receipt.completed_at });
      session.updated_at = receipt.completed_at;
      try { writeFileSync(receiptFile, JSON.stringify({ schema: "local-codex-process-attempt-v1", session_id: ctx.sessionId, project_id: ctx.projectId, status: "succeeded", receipt, reply_text: reply })); }
      catch { session.messages.at(-1)!.metadata.local_receipt_persist_warning = true; }
      return { session_id: session.session_id, reply_text: reply, proposed_patches: [], dispatched_tasks: [], decisions: [], updated_graph_revision: ctx.currentGraphRevision ?? 0, status: "succeeded" };
    } catch (error) {
      const diagnostic = (error as { diagnostic?: Record<string, unknown> })?.diagnostic;
      if (diagnostic && existsSync(receiptFile)) {
        try { writeFileSync(receiptFile, JSON.stringify({ schema: "local-codex-process-attempt-v1", session_id: ctx.sessionId, project_id: ctx.projectId, status: "unknown", started_at: at, temp_dir: dir, cli_entry_kind: native ? "native_executable" : "node_js_launcher", transport_proxy_adopted: transportProxyNames, ...diagnostic, stderr_redacted: redact(String(diagnostic.stderr ?? "")), stderr: undefined })); } catch { /* Preserve original process failure even if diagnostics cannot be saved. */ }
      }
      const original = redact(String((error as Error)?.message ?? "unknown process failure")).slice(0, 500);
      throw new PlatformError("ADAPTER_UNAVAILABLE", `本机Codex执行未知/失败或缺少真实turn收据；禁止自动重提。原始原因：${original}`, `检查原持久SOP intent及本地进程收据 ${receiptFile}，不能切换付费API兜底。`, 503);
    }
    finally {
      const target = resolve(dir);
      if (target.startsWith(resolve(tmpdir()) + sep) && target.includes("acp-local-codex-")) {
        try { (this.options.cleanupImpl ?? rmSync)(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 }); }
        catch (error) { const last = session.messages.at(-1); if (last) last.metadata.local_cleanup_warning = { code: String((error as NodeJS.ErrnoException).code ?? "UNKNOWN"), temp_dir: target }; }
      }
    }
  }
  private execute(args: string[], cwd: string, prompt: string): Promise<{ stdout: string; stderr: string; pid: number; code: number }> {
    return new Promise((resolveResult, reject) => {
      const executable = /\.exe$/i.test(this.options.cliPath) ? this.options.cliPath : this.options.nodePath ?? process.execPath;
      const child = (this.options.spawnImpl ?? spawn)(executable, args, { cwd, env: safeEnvironment(this.options.codexHome), windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "", pending = "", failed = false, turnStarted = false;
      const decoder = new StringDecoder("utf8");
      const fail = (reason = "Local Codex turn unknown or forbidden tool", code: number | null = null) => {
        if (failed) return; failed = true; clearTimeout(timer);
        // The npm JS launcher owns a native Codex descendant on Windows.
        // Kill only this newly spawned process tree, never a name/global PID.
        if (process.platform === "win32" && !this.options.spawnImpl && child.pid && process.env.SystemRoot) {
          const killer = spawn(join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore", env: safeEnvironment(this.options.codexHome) });
          killer.on("error", () => child.kill());
        } else child.kill();
        reject(Object.assign(new Error(reason), { diagnostic: { stdout_jsonl: stdout, stdout_sha256: sha(stdout), stderr, stderr_sha256: sha(stderr), process_id: child.pid ?? null, exit_code: code } }));
      };
      const timer = setTimeout(() => fail("Local Codex timeout: submission unknown"), this.options.timeoutMs ?? 180000);
      child.on("error", error => fail(`Local process spawn error: ${(error as NodeJS.ErrnoException).code ?? "UNKNOWN"}`));
      child.stdin!.on("error", error => fail(`Local process stdin error: ${(error as NodeJS.ErrnoException).code ?? "UNKNOWN"}`));
      child.stdout!.on("data", (data: Buffer) => {
        const text = decoder.write(data); stdout += text; pending += text;
        if (Buffer.byteLength(stdout) > 4 * 1024 * 1024) return fail();
        let index: number;
        while ((index = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, index); pending = pending.slice(index + 1); if (!line.trim()) continue;
          try {
            const e = JSON.parse(line);
            if (permittedStartupWarning(e, this.options.model, turnStarted)) continue;
            if (e.type === "turn.started") turnStarted = true;
            if (["error", "turn.failed"].includes(e.type)) return fail("Actual CLI error/turn failed");
            if (e.item && !["agent_message", "reasoning"].includes(e.item.type)) return fail("Actual CLI item error or forbidden tool");
          } catch { return fail("Malformed CLI JSONL event"); }
        }
      });
      child.stderr!.on("data", (data: Buffer) => { stderr += data.toString("utf8"); if (Buffer.byteLength(stderr) > 1024 * 1024) fail(); });
      child.on("close", code => { clearTimeout(timer); if (failed) return; if (code !== 0 || !child.pid) { fail(`Local Codex process exit ${String(code)}: ${redact(stderr).slice(0, 400)}`, code); return; } resolveResult({ stdout, stderr, pid: child.pid, code }); });
      child.stdin!.end(prompt);
    });
  }
}
