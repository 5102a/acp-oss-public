import type { CommandSpec } from './command-spec.ts';

// A help example built from a command's own usage line. Pure and offline: nothing is executed. The usage is the contract text people maintain, so the example follows it:
// the first alternative of the required part (`(--a x|--b y)` takes --a), optional `[...]` parts left out, `<placeholder>` values replaced by something recognisable.

/** Text between the matching brackets starting at `open` (returns the index of the closing bracket), `<...>` counted as one unit. */
function closingIndex(text: string, open: number): number {
  const pairs: Record<string, string> = { '[': ']', '(': ')', '<': '>', '{': '}' };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    const top = stack[stack.length - 1];
    // inside <...> or {...} only the matching closer matters (a placeholder may hold | [ ( freely)
    if (top === '<' || top === '{') { if (ch === pairs[top]) stack.pop(); continue; }
    if (ch === '<' || ch === '{' || ch === '[' || ch === '(') stack.push(ch);
    else if (ch === ']' || ch === ')') { stack.pop(); if (!stack.length) return i; }
  }
  return text.length - 1;
}

/** The required part of a usage fragment: optional `[...]` removed, a `(a|b)` group reduced to its first alternative, top-level `|` alternatives cut to the first. */
function requiredPart(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '[') { i = closingIndex(text, i); continue; }
    if (ch === '(') { const end = closingIndex(text, i); out += requiredPart(firstAlternative(text.slice(i + 1, end))); i = end; continue; }
    if (ch === '<' || ch === '{') { const end = closingIndex(text, i); out += text.slice(i, end + 1); i = end; continue; }
    out += ch;
  }
  return out;
}
/** Cut at the first top-level `|` (one outside <>, {}, [] and ()). */
function firstAlternative(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '<' || ch === '{' || ch === '[' || ch === '(') { const end = closingIndex(text, i); i = end; continue; }
    if (ch === '|' && depth === 0) return text.slice(0, i);
  }
  return text;
}

const placeholderValue = (flag: string, raw: string | undefined, type: string | undefined): string => {
  if (type === 'int') return '1';
  if (raw) {
    const inner = raw.replace(/^<|>$/g, '');
    const first = inner.includes('|') ? inner.split('|')[0]!.trim() : inner;
    // an enumerated or ASCII-literal value is used as written; anything else becomes a recognisable placeholder
    if (/^[A-Za-z0-9_.:/-]+$/.test(first) && (inner.includes('|') || /^[a-z0-9][a-z0-9.:-]*$/.test(first))) return first;
  }
  return flag.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
};
const positionalValue = (name: string): string => {
  if (name === 'pipeline') return 'text-to-image';
  if (name === 'contract_name') return 'SubmitRequest';
  if (name === 'port') return '8188';
  if (name === 'version') return '1';
  if (name === 'pid') return '12345';
  if (name === 'receipt.json') return 'receipt.json';
  return name.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
};

/** The argv of one example for `key`: its positionals, the flags its usage requires (first alternative), every flag the spec marks required, and --input-file when the command reads a body. */
export function usageExampleArgs(key: string, spec: Pick<CommandSpec, 'usage' | 'positional' | 'flags' | 'dry_run'>, readsBody: boolean): string[] {
  const args = key.split(' ');
  for (const name of spec.positional.names.slice(0, spec.positional.min)) args.push(positionalValue(name));
  const rest = spec.usage.startsWith(key) ? spec.usage.slice(key.length) : spec.usage;
  const required = requiredPart(firstAlternative(rest));
  const used = new Set<string>();
  const tokens = required.match(/--[a-z][a-z0-9_-]*|<[^>]*>|[^\s<>]+/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const flagName = /^--([a-z][a-z0-9_-]*)$/.exec(tokens[i]!)?.[1];
    if (!flagName || flagName === 'input-file' || flagName === 'dry-run' || used.has(flagName)) continue;
    const declared = spec.flags[flagName];
    if (!declared) continue;
    used.add(flagName);
    args.push(`--${flagName}`);
    if (declared.type !== 'bool') {
      const next = tokens[i + 1];
      args.push(placeholderValue(flagName, next && !next.startsWith('--') ? next : undefined, declared.type));
    }
  }
  for (const [flagName, info] of Object.entries(spec.flags)) {
    if (!info.required || used.has(flagName)) continue;
    used.add(flagName);
    args.push(`--${flagName}`);
    if (info.type !== 'bool') args.push(placeholderValue(flagName, undefined, info.type));
  }
  if (readsBody) args.push('--input-file', 'request.json');
  if (spec.dry_run) args.push('--dry-run');
  return args;
}
