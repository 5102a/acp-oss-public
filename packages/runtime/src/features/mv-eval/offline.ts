import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MvRegistration } from "@acp/contract";
import type { AvsCliExecutor } from "../video/execution/avs-offline-adapter.ts";
import { resolveInsideAvsWorkspace, sha256Hex } from "../video/execution/avs-workspace.ts";
import { buildOfflineSubprocessEnv } from "../../execution/zero-paid-guard.ts";
import { canonical, parseExchange, requireMv } from "./validation.ts";

/** Redacts credentials/secrets and truncates CLI diagnostics before persisting or surfacing errors. */
export function redactAndTruncateDiagnostic(raw: string, maxLen = 400): string {
  const cleaned = raw
    .replace(/(?:sk-[A-Za-z0-9_-]{8,})/g, "[REDACTED_KEY]")
    .replace(/(authorization\s*[:=]\s*["']?)(?:bearer|basic|digest|token)\s+\S+/gi, "$1[REDACTED]")
    .replace(/\b(bearer|basic|digest|token)\s+\S+/gi, "$1 [REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}

const execute: AvsCliExecutor = request => new Promise(resolve => {
  execFile(request.command, request.args, {
    cwd: request.cwd, env: request.env, timeout: request.timeoutMs, maxBuffer: 1024 * 1024,
    killSignal: "SIGKILL", windowsHide: true,
  }, (error, stdout, stderr) => resolve({
    exitCode: !error ? 0 : typeof error.code === "number" ? error.code : 1,
    stdout: String(stdout ?? "").slice(0, 8192),
    stderr: String(stderr ?? "").slice(0, 8192),
  }));
});

export class OfflineMv {
  constructor(private env = process.env, private executor: AvsCliExecutor = execute) {}

  private get workspace() {
    const root = this.env.ACP_MV_EVAL_WORKSPACE;
    requireMv(root, "ACP_MV_EVAL_WORKSPACE", 503);
    return root;
  }
  private file(path: string) {
    try { return resolveInsideAvsWorkspace(this.workspace, path); }
    catch { requireMv(false, "workspace path"); }
  }
  video(reg: MvRegistration) {
    try {
      const file = this.file(reg.video);
      const stat = statSync(file);
      requireMv(stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024 * 1024, "video");
      const bytes = readFileSync(file);
      requireMv(sha256Hex(bytes) === reg.artifact_sha256, "artifact_sha256");
      return bytes;
    } catch { requireMv(false, "video / artifact_sha256"); }
  }

  async run(reg: MvRegistration) {
    this.video(reg);
    // Check existing path components before AVS opens the two auxiliary inputs.
    // Missing files remain reportable by AVS as missing evidence.
    this.file(reg.bundle.reference_audio.relpath);
    this.file(reg.bundle.clean_video_relpath);
    const stem = "mv-" + randomUUID();
    const bundle = stem + ".bundle.json", out = stem + ".record.json";
    const moduleRoot = this.env.ACP_AVS_REPO_ROOT;
    requireMv(moduleRoot, "ACP_AVS_REPO_ROOT", 503);
    requireMv(!existsSync(this.file(out)), "out");
    writeFileSync(this.file(bundle), canonical(reg.bundle), { flag: "wx", mode: 0o600 });
    const result = await this.executor({
      command: this.env.ACP_AVS_PYTHON || "python",
      args: ["-B", "-m", "avs", "mv-eval", "--workspace", this.workspace, "--bundle", bundle, "--video", reg.video, "--out", out],
      cwd: moduleRoot, timeoutMs: 300000,
      env: buildOfflineSubprocessEnv(this.env, { avsRepoRoot: moduleRoot }),
    });
    if (![0, 2, 3].includes(result.exitCode)) {
      const rawDiag = [result.stderr, result.stdout].map(s => s.trim()).filter(Boolean).join(" | ");
      const diag = rawDiag ? redactAndTruncateDiagnostic(rawDiag, 400) : "no diagnostic output";
      requireMv(false, `AVS exit=${result.exitCode}: ${diag}`, 502);
    }
    const path = this.file(out);
    const stat = statSync(path, { throwIfNoEntry: false });
    requireMv(stat?.isFile() && stat.size <= 4 * 1024 * 1024, "AVS out");
    return { raw: parseExchange(readFileSync(path, "utf8")), exitCode: result.exitCode };
  }

  // Remux the exact verified bytes. Never send an original filename, tag,
  // chapter, attached cover or encoder's user-data SEI to the blind player.
  private cached?: { sha: string; data: Buffer };
  async preview(reg: MvRegistration) {
    const bytes = this.video(reg);
    if (this.cached?.sha === reg.artifact_sha256) return this.cached.data;
    const dir = mkdtempSync(join(tmpdir(), "mv-preview-"));
    try {
      const input = join(dir, "input.mp4"), output = join(dir, "anon.mp4");
      writeFileSync(input, bytes, { mode: 0o600 });
      await new Promise<void>((resolve, reject) => {
        execFile(this.env.ACP_MV_EVAL_FFMPEG || "ffmpeg", [
          "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-i", input,
          "-map", "0:V:0", "-map", "0:a:0", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1",
          "-c", "copy", "-bsf:v", "filter_units=remove_types=6", "-movflags", "+faststart", output,
        ], { timeout: 30000, env: buildOfflineSubprocessEnv(this.env) }, err => err ? reject(err) : resolve());
      });
      const data = readFileSync(output);
      this.cached = { sha: reg.artifact_sha256, data };
      return data;
    } catch { requireMv(false, "anonymous preview", 503); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
