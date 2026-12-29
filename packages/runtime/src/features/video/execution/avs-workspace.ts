import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, parse as parsePath, resolve, sep } from "node:path";
import { PlatformError, isSafeAvsRelPath } from "@acp/contract";

export class AvsOfflineError extends PlatformError {
  readonly exitCode?: number;
  constructor(code: "VALIDATION_FAILED" | "ADAPTER_UNAVAILABLE" | "GRAPH_CONFLICT", message: string, fix: string, status = 422, exitCode?: number) {
    super(code, message, fix, status);
    this.name = "AvsOfflineError";
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const MACOS_ROOT_SYSTEM_SYMLINKS = new Set(["tmp", "var", "etc"]);

function isAllowedSystemRootSymlink(absPrefix: string): boolean {
  if (process.platform !== "darwin") return false;
  const match = /^\/(tmp|var|etc)$/.exec(absPrefix);
  if (!match || !MACOS_ROOT_SYSTEM_SYMLINKS.has(match[1]!)) return false;
  try {
    const target = readlinkSync(absPrefix);
    return target === `private/${match[1]}` || target === `/private/${match[1]}`;
  } catch {
    return false;
  }
}

function checkNoSymlinkPrefix(absPath: string, label: string, requireExists: boolean): void {
  const parsed = parsePath(absPath);
  const parts = absPath.slice(parsed.root.length).split(sep).filter(Boolean);
  let current = parsed.root;
  for (const part of parts) {
    current = current === parsed.root ? `${parsed.root}${part}` : `${current}${sep}${part}`;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (requireExists) {
          throw new AvsOfflineError("VALIDATION_FAILED", `${label}不存在：${current}`, "先创建并准备 workspace 目录。", 422);
        }
        return;
      }
      throw new AvsOfflineError("VALIDATION_FAILED", `无法检查 ${label} 路径：${current}`, "检查目录权限与路径合法性。", 422);
    }
    if (stat.isSymbolicLink() && !isAllowedSystemRootSymlink(current)) {
      throw new AvsOfflineError(
        "VALIDATION_FAILED",
        `拒绝符号链接路径（${label}）：${current}`,
        "workspace 根目录及所有祖先目录禁止使用符号链接（仅豁免 macOS /tmp、/var、/etc 系统软链）。",
        422,
      );
    }
  }
}

/**
 * Lexically absolutizes `workspaceDir` WITHOUT following symlinks, checks every prefix
 * (both along the raw relative traversal and along the lexically resolved path) via `lstatSync`,
 * and only then returns `realpathSync(lexical)`.
 */
export function assertSafeAvsWorkspaceRoot(workspaceDir: string): string {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) {
    throw new AvsOfflineError("VALIDATION_FAILED", "workspace 目录为空", "提供有效的本地 workspace 目录。", 422);
  }
  if (/[\x00-\x1f\x7f]/.test(workspaceDir)) {
    throw new AvsOfflineError("VALIDATION_FAILED", "workspace 目录包含控制字符", "提供合法的本地目录路径。", 422);
  }

  // First check raw traversal prefixes so `symlink_dir/../real_dir` cannot slip through lexical collapse.
  const baseStart = isAbsolute(workspaceDir) ? parsePath(workspaceDir).root : process.cwd();
  if (!isAbsolute(workspaceDir)) {
    checkNoSymlinkPrefix(baseStart, "workspace cwd", true);
  }
  const rawSegments = (isAbsolute(workspaceDir) ? workspaceDir.slice(baseStart.length) : workspaceDir)
    .split(/[\\/]/)
    .filter(seg => seg.length > 0 && seg !== ".");
  let walk = baseStart;
  for (const seg of rawSegments) {
    if (seg === "..") {
      walk = resolve(walk, "..");
      checkNoSymlinkPrefix(walk, "workspace", true);
    } else {
      walk = resolve(walk, seg);
      checkNoSymlinkPrefix(walk, "workspace", true);
    }
  }

  // Also check the lexically absolutized path before any `realpathSync`.
  const lexical = resolve(workspaceDir);
  checkNoSymlinkPrefix(lexical, "workspace", true);

  const rootStat = lstatSync(lexical);
  if (!rootStat.isDirectory()) {
    throw new AvsOfflineError("VALIDATION_FAILED", `workspace 不是目录：${lexical}`, "提供有效的目录作为 workspace。", 422);
  }
  return realpathSync(lexical);
}

/**
 * Resolves a relative POSIX path strictly within `workspaceDir`.
 * Rejects absolute paths, URLs, `..` traversal, backslashes, relative workspace-root symlinks,
 * and subpath symlink escapes.
 */
export function resolveInsideAvsWorkspace(workspaceDir: string, relpath: string, label = "路径"): string {
  if (!isSafeAvsRelPath(relpath)) {
    throw new AvsOfflineError("VALIDATION_FAILED", `非法的 AVS 相对路径（${label}）：${relpath}`, "仅允许相对 workspace 的安全 ASCII POSIX 路径（<=260），禁止绝对路径、.. 越界、冒号或 URL。", 422);
  }
  const baseReal = assertSafeAvsWorkspaceRoot(workspaceDir);
  const segments = relpath.split("/");
  const candidate = resolve(baseReal, ...segments);
  if (!candidate.startsWith(baseReal + sep)) {
    throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}越出 workspace：${relpath}`, "确保所有输入输出文件都在 workspace 目录内部。", 422);
  }

  // Check every existing subpath segment via lstatSync so no subpath symlink can escape.
  let probe = baseReal;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("\\") || segment.includes("/") || segment.includes("\0")) {
      throw new AvsOfflineError("VALIDATION_FAILED", `非法的 AVS 相对路径（${label}）：${relpath}`, "仅允许相对 workspace 的安全 ASCII POSIX 路径（<=260），禁止绝对路径、.. 越界、冒号或 URL。", 422);
    }
    const nextProbe = resolve(probe, segment);
    if (!nextProbe.startsWith(baseReal + sep)) {
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}越出 workspace：${relpath}`, "确保所有输入输出文件都在 workspace 目录内部。", 422);
    }
    let stat;
    try {
      stat = lstatSync(nextProbe);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw new AvsOfflineError("VALIDATION_FAILED", `无法检查 AVS ${label}路径：${relpath}`, "检查目录权限。", 422);
    }
    if (stat.isSymbolicLink()) {
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}包含符号链接：${relpath}`, "禁止在 workspace 内使用符号链接。", 422);
    }
    probe = nextProbe;
  }

  if (existsSync(candidate)) {
    const actual = realpathSync(candidate);
    if (!actual.startsWith(baseReal + sep)) {
      throw new AvsOfflineError("VALIDATION_FAILED", `AVS ${label}符号链接越出 workspace：${relpath}`, "禁止使用指向 workspace 外部的符号链接。", 422);
    }
    return actual;
  }
  return candidate;
}

// Structural ISO BMFF preflight without invoking a decoder. Walk bounded box lengths
// so a truncated file or text containing "moov", "mdat" and "vide" cannot pass.
export function hasLocalMp4Video(bytes: Buffer): boolean {
  function* boxes(data: Buffer, type: string): Generator<Buffer> {
    for (let offset = 0; offset + 8 <= data.length;) {
      const size = data.readUInt32BE(offset);
      const header = size === 1 ? 16 : 8;
      if (offset + header > data.length) return;
      const length = size === 1 ? Number(data.readBigUInt64BE(offset + 8)) : size || data.length - offset;
      if (length < header || length > data.length - offset) return;
      if (data.toString("latin1", offset + 4, offset + 8) === type) yield data.subarray(offset + header, offset + length);
      offset += length;
    }
  }
  if (bytes.toString("latin1", 4, 8) !== "ftyp" || !boxes(bytes, "mdat").next().value?.length) return false;
  for (const moov of boxes(bytes, "moov")) {
    for (const trak of boxes(moov, "trak")) {
      for (const mdia of boxes(trak, "mdia")) {
        for (const handler of boxes(mdia, "hdlr")) {
          if (handler.toString("latin1", 8, 12) === "vide" && !boxes(mdia, "minf").next().done) return true;
        }
      }
    }
  }
  return false;
}
