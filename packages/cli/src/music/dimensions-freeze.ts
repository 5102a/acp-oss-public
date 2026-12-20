/** Freezing a creative dossier's 43-dimension plan: the SAME function behind `acp music-eval dimensions-freeze` and `acp music-create freeze`.
 * The plan itself and its validation stay in scripts/music_dimensions_contract.py (the shared validator); this only wires the two calls, keeps the key order of
 * the Python flow ({...unfrozen, dimension_plan}) and refuses to touch a dossier an auto run already uses. */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { autoReferencedPaths } from './create-core.ts';
import { runMusicLocalTool } from './local-tool.ts';
import { deepEqual, pathKey, readJson, refuse, rel, REPO_ROOT, writeJsonAtomic } from './create-util.ts';

export type LocalTool = (sub: string, input: unknown) => { refused: boolean; result: any };
export interface FreezeOptions { dossier: string; out?: string; initOut?: string; runRoot?: string; runTool?: LocalTool; repo?: string }
export interface FreezeResult { state: 'frozen' | 'already_frozen'; dossier: string; unfrozen: string; dimension_entries: number; init_result: string | null; replaced?: boolean }

/** `…/creative-dossier.unfrozen.json` -> `…/creative-dossier.json`. */
export function frozenNameOf(unfrozenPath: string): string {
  return unfrozenPath.endsWith('.unfrozen.json') ? unfrozenPath.slice(0, -'.unfrozen.json'.length) + '.json' : refuse(`${unfrozenPath} 不是 *.unfrozen.json`, '指定未冻结档案，或用 --out 给出冻结档案的路径');
}
/** The run_root an unfrozen dossier belongs to: the directory holding auto-state.json, searched upward from <run>/creative or <run>/revision-K/creative. */
function runRootOf(dossier: string): string | undefined {
  let dir = dirname(resolve(dossier));
  for (let i = 0; i < 3; i++, dir = dirname(dir)) if (existsSync(join(dir, 'auto-state.json'))) return dir;
  return undefined;
}

export function freezeDimensions(o: FreezeOptions): FreezeResult {
  const runTool = o.runTool ?? runMusicLocalTool, repo = o.repo ?? REPO_ROOT, source = resolve(o.dossier);
  if (!existsSync(source)) return refuse(`未冻结档案不存在：${o.dossier}`, '先运行 acp music-create dossier（并完成共识）');
  const unfrozen = readJson(source);
  if (unfrozen && typeof unfrozen === 'object' && 'dimension_plan' in unfrozen) return refuse(`${rel(source, repo)} 已经带 dimension_plan，不是未冻结档案`, '--dossier 须指向 *.unfrozen.json');
  const out = resolve(o.out ?? frozenNameOf(source)), runRoot = o.runRoot ? resolve(o.runRoot) : runRootOf(source);
  const initOut = o.initOut ? resolve(o.initOut) : undefined;
  if (runRoot && autoReferencedPaths(runRoot).has(pathKey(out))) return refuse(`${rel(out, repo)} 已被 auto-state 引用（该版本已进入渲染），不能重新冻结`, '已渲染的版本只能经 acp music-create revise-init 开新的返修版本');

  const init = runTool('dimensions', { action: 'init', dossier_path: source });
  if (init.refused || !init.result?.dimension_plan) return refuse(`维度计划生成失败：${JSON.stringify(init.result?.errors ?? init.result).slice(0, 400)}`, '核对未冻结档案的 design.extended 与 sections');
  const candidate = { ...unfrozen, dimension_plan: init.result.dimension_plan };
  const check = runTool('dimensions', { action: 'validate', dossier: candidate });
  if (check.refused || check.result?.passed !== true) {
    const errors: string[] = check.result?.errors ?? [];
    return refuse(`43 维计划未通过校验（${errors.length} 项）：${errors.slice(0, 5).join('；')}`, '把 pending 的维度在 design.extended.<id> 写进真实设计取舍后重新运行 dossier / 共识 / freeze');
  }
  const entries = (candidate.dimension_plan.entries ?? []).length;
  if (initOut) writeJsonAtomic(initOut, init.result);
  const common = { dossier: rel(out, repo), unfrozen: rel(source, repo), dimension_entries: entries, init_result: initOut ? rel(initOut, repo) : null };
  if (existsSync(out)) {
    if (deepEqual(readJson(out), candidate)) return { state: 'already_frozen', ...common };
    writeJsonAtomic(out, candidate);
    return { state: 'frozen', replaced: true, ...common };
  }
  writeJsonAtomic(out, candidate);
  return { state: 'frozen', ...common };
}
