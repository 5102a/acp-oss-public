import type { FlagSpec } from './command-spec.ts';

/** The flags of a spec as help shows them: a flag with aliases names them in its description ("别名：--out-file，旧写法仍可用"); `aliases` stays the machine-readable list. */
export function describedFlags(flags: Record<string, FlagSpec>): Record<string, FlagSpec> {
  return Object.fromEntries(Object.entries(flags).map(([name, flag]) => [name, flag.aliases?.length
    ? { ...flag, description: `${flag.description}（别名：${flag.aliases.map(alias => `--${alias}`).join('、')}，旧写法仍可用）` } : flag]));
}
