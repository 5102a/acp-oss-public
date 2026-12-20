import { readFileSync } from 'node:fs';
import { PlatformError } from '@acp/contract';
import type { CommandSpec } from './command-spec.ts';
import { MCP_REFUSAL_FIX, assertCredential, mcpAccessOf, mcpOperatorRefusalError } from './command-metadata.ts';
import { isMcpSurface } from './surface.ts';

export type FlagValue = string | boolean;
export interface ParsedArgs {
  command: string;
  sub: string | undefined;
  positional: string[];
  flags: Record<string, FlagValue>;
  /** Flag names given more than once (`--k a --k b`, `--k=a --k b`). Only strict commands reject them; legacy commands keep "last wins". */
  repeated: string[];
  /** The CommandSpec of `<command> <sub>`, when it has one. */
  spec: CommandSpec | undefined;
  /** Declared aliases the words used, already mapped to their canonical names in `flags` (one entry per alias, in the order first seen). */
  aliasesUsed: AliasUse[];
}
export interface AliasUse { alias: string; canonical: string }
export interface ParseContext {
  subs: Record<string, string[]>;
  specs: Record<string, CommandSpec>;
  /** Where the one-line note for a used alias goes; default is stderr. */
  warn?: (text: string) => void;
}

/** Never take the next word as their value, for every command. */
export const GLOBAL_BOOL_FLAGS: readonly string[] = ['dry-run', 'help', 'json'];
/** Accepted by every command with a spec without being listed in its `flags`. */
export const GLOBAL_FLAGS: Record<string, 'string' | 'bool'> = { 'base-url': 'string', 'input-file': 'string', help: 'bool', json: 'bool' };

interface Scan { positional: string[]; flags: Record<string, FlagValue>; repeated: string[]; aliasesUsed: AliasUse[] }

/**
 * One pass over the words after the command (and sub):
 *   --k v   --k=v   a bool flag never takes the next word   `--` ends flag parsing   -h is --help.
 * A word starting with `--` is never taken as a value (write `--k=--v` for such a value).
 */
function scan(tokens: string[], bools: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): Scan {
  const positional: string[] = [], flags: Record<string, FlagValue> = {}, repeated: string[] = [], aliasesUsed: AliasUse[] = [];
  // An alias is stored under its canonical name, so giving both spellings is "repeated" and implementations never see the alias.
  const set = (word: string, value: FlagValue) => {
    const key = aliases.get(word) ?? word;
    if (key !== word && !aliasesUsed.some(use => use.alias === word)) aliasesUsed.push({ alias: word, canonical: key });
    if (Object.hasOwn(flags, key) && !repeated.includes(key)) repeated.push(key);
    flags[key] = value;
  };
  let ended = false;
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]!;
    if (ended) { positional.push(word); continue; }
    if (word === '--') { ended = true; continue; }
    if (word === '-h') { set('help', true); continue; }
    if (!word.startsWith('--')) { positional.push(word); continue; }
    const eq = word.indexOf('=');
    if (eq >= 0) {
      const key = word.slice(2, eq), raw = word.slice(eq + 1);
      // `--dry-run=true` is the flag; any other text is kept so the command (or the strict check) can refuse it.
      set(key, bools.has(key) && raw === 'true' ? true : raw);
      continue;
    }
    const key = word.slice(2);
    if (bools.has(key)) { set(key, true); continue; }
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith('--')) { set(key, next); i++; } else set(key, true);
  }
  return { positional, flags, repeated, aliasesUsed };
}

function boolFlagsOf(spec: CommandSpec | undefined): Set<string> {
  const bools = new Set<string>(GLOBAL_BOOL_FLAGS);
  if (spec) for (const [name, flag] of Object.entries(spec.flags)) if (flag.type === 'bool') { bools.add(name); for (const alias of flag.aliases ?? []) bools.add(alias); }
  return bools;
}

/** alias -> canonical flag name, for the aliases a spec declares. */
export function aliasMapOf(spec: CommandSpec | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (spec) for (const [name, flag] of Object.entries(spec.flags)) for (const alias of flag.aliases ?? []) map.set(alias, name);
  return map;
}

const defaultWarn = (text: string): void => { process.stderr.write(text); };
/** The one stderr line for an alias that was used. */
export const aliasNote = (use: AliasUse): string => `注意：--${use.alias} 已改名为 --${use.canonical}，旧写法仍可用；请改用 --${use.canonical}。` + String.fromCharCode(10);

/** A table entry of the table itself: a command word like `constructor` or `toString` is not a command because every object inherits one. */
const own = <T>(table: Record<string, T>, key: string): T | undefined => Object.hasOwn(table, key) ? table[key] : undefined;

export function parseArgv(argv: string[], ctx: ParseContext): ParsedArgs {
  let command = argv[0] ?? 'help';
  if (command === '-h') command = '--help';
  const rest = argv.slice(1), known = own(ctx.subs, command) ?? [];
  // A sub right after the command decides the spec first, so its bool flags are known before the rest is read.
  let sub: string | undefined, tokens = rest;
  if (known.length > 0 && rest.length > 0 && known.includes(rest[0]!)) { sub = rest[0]; tokens = rest.slice(1); }
  let spec = own(ctx.specs, sub ? `${command} ${sub}` : command);
  let parsed = scan(tokens, boolFlagsOf(spec), aliasMapOf(spec));
  if (sub === undefined && known.length > 0 && parsed.positional.length > 0 && known.includes(parsed.positional[0]!)) {
    // Legacy order (flags before the sub): the sub is the first positional word.
    sub = parsed.positional[0]; spec = own(ctx.specs, `${command} ${sub}`);
    if (spec) { parsed = scan(tokens, boolFlagsOf(spec), aliasMapOf(spec)); if (parsed.positional[0] === sub) parsed.positional.shift(); }
    else parsed.positional.shift();
  }
  for (const use of parsed.aliasesUsed) (ctx.warn ?? defaultWarn)(aliasNote(use));
  return { command, sub, positional: parsed.positional, flags: parsed.flags, repeated: parsed.repeated, spec, aliasesUsed: parsed.aliasesUsed };
}

const fail = (message: string, fix: string): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };
const flagLabel = (name: string) => `--${name}`;

/**
 * Why a command is refused before any argument is looked at: it is human_only; on the MCP surface (ACP_SURFACE=mcp in `env`) it is a production operation (AGENT_POLICY_VIOLATION,
 * exit 22, command-metadata.ts MCP_ACCESS_REVIEW); or it needs an out-of-band credential (ACP_SOP_HUMAN_TOKEN / ACP_SOP_OPERATOR_TOKEN) the environment does not have
 * (CREDENTIAL_REQUIRED, exit 2; on the MCP surface the fix says the MCP server never hands it over).
 */
export function assertRunnable(key: string, spec: CommandSpec, humanOnlyFix: Record<string, string> = {}, env: Record<string, string | undefined> = process.env): void {
  if (spec.effect === 'human_only')
    throw new PlatformError('AGENT_POLICY_VIOLATION', `acp ${key} 是 human_only 命令，CLI 一律拒绝执行`,
      humanOnlyFix[key] ?? '该操作只能由用户在对应页面完成；CLI 不提供代办入口。', 403);
  const mcp = isMcpSurface(env) ? mcpAccessOf(key, spec) : undefined;
  if (mcp?.refusal === 'operator_operation') throw mcpOperatorRefusalError(key);
  try { assertCredential(key, spec, env); }
  catch (error) {
    if (!mcp?.refusal || !(error instanceof PlatformError) || error.code !== 'CREDENTIAL_REQUIRED') throw error;
    throw new PlatformError(error.code, error.message, `${MCP_REFUSAL_FIX[mcp.refusal]}。${error.fix}`, error.httpStatus);
  }
}

/** Strict argument check of a command with a spec. Throws VALIDATION_FAILED; nothing has been called yet. */
export function validateSpecArgs(key: string, spec: CommandSpec, parsed: Pick<ParsedArgs, 'flags' | 'positional' | 'repeated'>): void {
  const { flags, positional, repeated } = parsed;
  const allowed = [...Object.keys(spec.flags), ...Object.keys(GLOBAL_FLAGS)];
  const help = `acp help ${key}`;
  for (const name of Object.keys(flags)) {
    if (name === 'dry-run' && !spec.flags['dry-run'])
      fail(`acp ${key} 不支持 --dry-run`, `此命令不支持 --dry-run，去掉后重试（${help}）；需要预检时改用该流程的只读或预检步骤。不会静默忽略它。`);
    if (!allowed.includes(name))
      fail(`未知参数 ${flagLabel(name)}`, `允许的参数：${allowed.map(flagLabel).join(' ')}；用法：${spec.usage}`);
  }
  for (const name of repeated) {
    const aliases = spec.flags[name]?.aliases ?? [];
    fail(`参数 ${flagLabel(name)} 重复`, aliases.length ? `每个参数只能给一次；${aliases.map(flagLabel).join('、')} 是 ${flagLabel(name)} 的别名，不要同时给；${help}` : `每个参数只能给一次；${help}`);
  }
  for (const [name, value] of Object.entries(flags)) {
    const type = spec.flags[name]?.type ?? GLOBAL_FLAGS[name] ?? 'string';
    if (type === 'bool') {
      if (value !== true) fail(`${flagLabel(name)} 是无值开关`, `写 ${flagLabel(name)}，不要给值（${flagLabel(name)}=true 等价）；${help}`);
      continue;
    }
    if (value === true || value === '') fail(`${flagLabel(name)} 需要一个值`, `写 ${flagLabel(name)} <值> 或 ${flagLabel(name)}=<值>；${help}`);
    if (type === 'int' && !(/^\d+$/.test(value as string) && Number.isSafeInteger(Number(value))))
      fail(`${flagLabel(name)} 须为非负十进制整数`, `传入如 ${flagLabel(name)} 2；${help}`);
  }
  for (const [name, flag] of Object.entries(spec.flags))
    if (flag.required && flags[name] === undefined) fail(`缺少必填参数 ${flagLabel(name)}`, `${flag.description}；用法：${spec.usage}`);
  const { min, max, names } = spec.positional;
  if (positional.length < min || positional.length > max)
    fail(`位置参数个数不符：需要 ${min === max ? min : `${min}..${max}`} 个，收到 ${positional.length} 个`,
      `${names.length ? `位置参数：${names.map(n => `<${n}>`).join(' ')}；` : '此命令不接受位置参数；'}用法：${spec.usage}。位置参数以 -- 开头时写在 -- 之后`);
}

/**
 * The JSON request body. `--input-file <path>` reads a file and `--input-file -` reads stdin.
 * Strict callers read stdin ONLY for `--input-file -`; callers explicitly retaining legacy stdin keep reading a pipe when no file is given.
 */
export function readRequestBody(flags: Record<string, FlagValue>, opts: { strict: boolean; stdinIsTTY?: boolean; readStdin?: () => string }): Record<string, unknown> {
  const file = typeof flags['input-file'] === 'string' && flags['input-file'] ? flags['input-file'] : undefined;
  const readStdin = opts.readStdin ?? (() => readFileSync(0, 'utf8'));
  let raw: string, source = '请求体';
  if (file === '-') { source = 'stdin'; raw = readInput(readStdin, 'stdin', '--input-file - 读取的 stdin'); }
  else if (file) { source = file; raw = readInput(() => readFileSync(file, 'utf8'), file, `--input-file 指向的文件 ${file}`); }
  else if (!opts.strict && !(opts.stdinIsTTY ?? process.stdin.isTTY)) raw = readInput(readStdin, 'stdin', '管道传入的 stdin');
  else raw = '';
  if (!raw.trim()) return {};
  const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    const index = jsonErrorIndex(text), before = text.slice(0, Math.max(index, 0)).split('\n');
    const where = index < 0 ? '' : index >= text.length ? `，输入在第 ${before.length} 行意外结束` : `，第 ${before.length} 行第 ${before.at(-1)!.length + 1} 列（字符位置 ${index}）`;
    throw new PlatformError('VALIDATION_FAILED', `请求体不是有效 JSON（来源：${source}${where}）：${error instanceof Error ? error.message : String(error)}`,
      '按错误里的位置修正 JSON；JSON 先写成文件再用 --input-file <路径>，或用 --input-file - 从 stdin 读。', 400);
  }
}

/** Index of the first character that makes `text` invalid JSON (text.length when it ends too early), or -1 when it is valid. V8's own message
 * sometimes carries only a snippet, so the position an agent needs to fix a request file is found here (strict RFC 8259 grammar). */
export function jsonErrorIndex(text: string): number {
  let i = 0;
  const fail = (at = i): never => { throw at; };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++; };
  const literal = (word: string) => { for (let k = 0; k < word.length; k++) if (text[i + k] !== word[k]) fail(i + k); i += word.length; };
  const string = () => {
    i++;
    for (;;) {
      const ch = text[i];
      if (ch === undefined) fail();
      if (ch === '"') { i++; return; }
      if (ch! < ' ') fail();
      if (ch !== '\\') { i++; continue; }
      const escape = text[i + 1];
      if (escape === 'u') { for (let k = 2; k < 6; k++) if (!/[0-9a-fA-F]/.test(text[i + k] ?? '')) fail(i + k); i += 6; }
      else if (escape !== undefined && '"\\/bfnrt'.includes(escape)) i += 2;
      else fail(i + 1);
    }
  };
  const value = (depth: number): void => {
    ws();
    const ch = text[i];
    if (depth > 400) fail();
    if (ch === '{') {
      i++; ws();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        ws(); if (text[i] !== '"') fail(); string();
        ws(); if (text[i] !== ':') fail(); i++;
        value(depth + 1); ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return; }
        fail();
      }
    } else if (ch === '[') {
      i++; ws();
      if (text[i] === ']') { i++; return; }
      for (;;) {
        value(depth + 1); ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return; }
        fail();
      }
    } else if (ch === '"') string();
    else if (ch === 't') literal('true');
    else if (ch === 'f') literal('false');
    else if (ch === 'n') literal('null');
    else {
      const number = /^-?(?:0|[1-9][0-9]*)(?:[.][0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 400));
      if (!number) fail();
      i += number![0].length;
    }
  };
  try { value(0); ws(); if (i < text.length) fail(); return -1; }
  catch (thrown) { if (typeof thrown === 'number') return thrown; return -1; }
}

/** A request body that cannot be read is a wrong argument (exit 2), not a CLI bug (exit 10). */
function readInput(read: () => string, label: string, what: string): string {
  try { return read(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = code === 'ENOENT' ? '文件不存在' : code === 'EISDIR' ? '这是一个目录，不是文件' : code === 'EACCES' || code === 'EPERM' ? '没有读取权限' : code === 'EAGAIN' ? 'stdin 暂时无数据可读' : (error instanceof Error ? error.message : String(error));
    throw new PlatformError('VALIDATION_FAILED', `无法读取${what}：${reason}`,
      `检查路径${label === 'stdin' ? '和管道输入' : `（${label}）`}；JSON 先写成文件，或用 --input-file - 从 stdin 读。`, 422);
  }
}
