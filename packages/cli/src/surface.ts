/**
 * Which surface a command line came in through. The MCP server (packages/mcp) adds ACP_SURFACE=mcp to the environment of both of its execution paths (the subprocess and the
 * in-process runCli); a command line typed in a shell has no marker. Every MCP-only rule (path confinement, the operator-command refusal) is enforced by the CLI when it sees the
 * marker, so the shell CLI behaves exactly as before. The marker is read from the `env` runCli was given (CliIo.env), never from process.env: an in-process MCP call has the marker
 * only in its own `io.env`.
 */
export type Surface = 'cli' | 'mcp';

/** The environment variables of the MCP surface. */
export const SURFACE_ENV = 'ACP_SURFACE';
/** One id per MCP server process (`<pid>-<hex>`): names its sandbox folder `<dataDir>/mcp-io/<instance>/`. */
export const MCP_INSTANCE_ENV = 'ACP_MCP_INSTANCE';
/** The pid of the MCP server process that owns the sandbox (written to owner.pid; a sandbox whose owner is gone may be swept). */
export const MCP_OWNER_PID_ENV = 'ACP_MCP_OWNER_PID';
/** audit (default): paths outside the allowed roots only produce `path_policy_warnings`; enforce: they are refused with PATH_NOT_ALLOWED. */
export const PATH_POLICY_ENV = 'ACP_MCP_PATH_POLICY';

type Env = Readonly<Record<string, string | undefined>>;

export function surfaceOf(env: Env): Surface {
  return env[SURFACE_ENV]?.trim().toLowerCase() === 'mcp' ? 'mcp' : 'cli';
}

export const isMcpSurface = (env: Env): boolean => surfaceOf(env) === 'mcp';

export type PathPolicyMode = 'audit' | 'enforce';

/** ACP_MCP_PATH_POLICY: audit when unset or empty; anything but audit / enforce is refused by the caller (a wrong setting must not silently weaken or harden the policy). */
export function pathPolicyModeOf(env: Env): PathPolicyMode | undefined {
  const raw = env[PATH_POLICY_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return 'audit';
  return raw === 'audit' || raw === 'enforce' ? raw : undefined;
}

/** The MCP instance id when it is a safe folder name (letters, digits, `-`, `_`, at most 64), else undefined. */
export function mcpInstanceOf(env: Env): string | undefined {
  const raw = env[MCP_INSTANCE_ENV]?.trim();
  return raw && /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : undefined;
}
