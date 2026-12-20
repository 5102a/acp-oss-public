/** `acp music-create freeze` and `preflight`: the last two creative gates before `acp music-workspace auto`.
 * freeze freezes the dossier, runs the shared creative preflight (free, local) and registers the song and the creative freeze with the Runtime (create-register.ts):
 * from then on every render of the song carries exactly this brief and lyrics. `preflight` stays as the standalone check. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformError } from '@acp/contract';
import { creativeConsensusProblems } from './creative-consensus.ts';
import { currentEmbeds } from './create-dossier.ts';
import { assertNotRendered, resolveTarget } from './create-core.ts';
import { type LocalTool, freezeDimensions } from './dimensions-freeze.ts';
import { runMusicLocalTool } from './local-tool.ts';
import {
  type Flags, type MusicCreateDeps, deepEqual, localIsoSeconds, nowOf, readJson, refuse, rel, repoOf, sha256, sha256File, tryReadJson, writeJsonAtomic,
} from './create-util.ts';
import { creativeBriefSha256 } from './creative-consensus.ts';
import { type FreezeApi, autoCommand, registerFreeze } from './create-register.ts';
import { collectConsensusEvidence } from './create-evidence.ts';

export interface ToolDeps extends MusicCreateDeps { runTool?: LocalTool; api?: FreezeApi }

export async function runFreeze(flags: Flags, deps?: ToolDeps) {
  if (!deps?.api) throw new PlatformError('INTERNAL_ERROR', 'freeze 需要 Runtime 客户端（造歌并登记创作冻结）', '通过 acp 命令行运行，不要直接调用库函数', 500);
  const target = resolveTarget(flags, deps), repo = repoOf(deps), unfrozenPath = join(target.creative, 'creative-dossier.unfrozen.json');
  if (!existsSync(unfrozenPath)) return refuse(`${rel(unfrozenPath, repo)} 不存在`, '先运行 acp music-create dossier --label <定稿label>');
  const unfrozen = readJson(unfrozenPath), lyricsFile = join(target.creative, 'lyrics.txt'), styleFile = join(target.creative, 'style.txt');
  const review: any[] = Array.isArray(unfrozen.review) ? unfrozen.review : [];
  const problems = creativeConsensusProblems(unfrozen, String(unfrozen.title), unfrozenPath, 2, true);
  if (problems.length) return refuse(`共识回执没有通过闸门：${problems.slice(0, 4).join('；')}`, '重新运行 acp music-create consensus；评审回执不能代写');
  const scores = unfrozen.production_intent?.creative_consensus?.consensus_basis === 'best_of' ? [1, 2, 3] : [2, 3];
  if (review.length !== 8 || review.some(r => !scores.includes(r?.score))) return refuse('档案里的 8 维评分不完整，或尚未完成三轮最佳选择', '先完成 acp music-create consensus，保留原评审分数和异议');
  if (readFileSync(lyricsFile, 'utf8') !== unfrozen.generation_input?.lyrics || readFileSync(styleFile, 'utf8') !== unfrozen.generation_input?.style) {
    return refuse('lyrics.txt / style.txt 与未冻结档案的 generation_input 不一致', '重新运行 dossier');
  }
  const intent = unfrozen.production_intent?.platform_intent, embeds = currentEmbeds(target, creativeBriefSha256(String(unfrozen.title), intent), sha256File(lyricsFile));
  if (!embeds.consensus) return refuse(`共识回执不是针对当前 Brief 与歌词的：${embeds.skipped.join('、') || 'unknown'}`, '歌词或 Brief 改过后评审要重新认可：按 review-status 的 next 走');
  const frozen = join(target.creative, 'creative-dossier.json');
  assertNotRendered(target, [frozen], '重新冻结');
  const done = freezeDimensions({ dossier: unfrozenPath, runRoot: target.runRoot, runTool: deps?.runTool, repo, initOut: join(target.creative, 'dimensions.init.result.json') });
  // The preflight is the last creative gate: the Runtime never gets a freeze that fails it.
  const preflight = runPreflight(flags, deps);
  if (!preflight.passed) return refuse(`创作预检未通过（${preflight.errors.slice(0, 4).join('；') || '见 ' + preflight.result_path}）：本地冻结已完成，但没有向 Runtime 登记`, `按 errors 修改并重新走评审，再运行 freeze（预检结果 ${preflight.result_path}）`);
  // The frozen dossier is on disk now; registering it is idempotent, so a failure here (Runtime restarting or unreachable) is repaired by running freeze again.
  const registered = await registerFreeze(target, repo, deps.api, nowOf(deps));
  return { schema: 'music-create-freeze-result-v1' as const, ok: true as const, state: done.state, dossier: done.dossier, unfrozen: done.unfrozen, dimension_entries: done.dimension_entries,
    project_id: registered.project_id, song_id: registered.song_id, song_created: registered.song_created, freeze_id: registered.freeze_id, freeze_revision: registered.revision,
    freeze_sha256: registered.freeze_sha256, consensus_basis: registered.consensus_basis, unresolved_objections: registered.unresolved_objections, receipt: registered.receipt, receipt_sha256: registered.receipt_sha256,
    next: { command: autoCommand(registered), why: '创作冻结已登记：auto 按冻结的歌词和风格渲染、做本机发音检查和后期，然后交用户在歌曲页面试听' },
    ...(done.replaced ? { warnings: ['replaced_stale_frozen_dossier'] } : {}) };
}

export function runPreflight(flags: Flags, deps?: ToolDeps) {
  const target = resolveTarget(flags, deps), repo = repoOf(deps), runTool = deps?.runTool ?? runMusicLocalTool;
  const frozenPath = join(target.creative, 'creative-dossier.json'), unfrozenPath = join(target.creative, 'creative-dossier.unfrozen.json');
  if (!existsSync(frozenPath)) return refuse(`${rel(frozenPath, repo)} 不存在`, '先运行 acp music-create freeze');
  const frozen = readJson(frozenPath), { dimension_plan: _plan, ...rest } = frozen;
  if (!frozen.dimension_plan || (existsSync(unfrozenPath) && !deepEqual(rest, readJson(unfrozenPath)))) return refuse('冻结档案与未冻结档案不一致（歌词或共识改过）', '重新运行 acp music-create freeze');
  const style = readFileSync(join(target.creative, 'style.txt'), 'utf8'), lyrics = readFileSync(join(target.creative, 'lyrics.txt'), 'utf8');
  const run = runTool('creative-preflight', { dossier_path: frozenPath, style, lyrics, creative_consensus_evidence: collectConsensusEvidence(target, frozen) });
  const outPath = join(target.creative, 'preflight.result.json'), passed = run.result?.passed === true;
  writeJsonAtomic(outPath, { ...run.result, bound: { dossier_sha256: sha256File(frozenPath), style_sha256: sha256(style), lyrics_sha256: sha256(lyrics) }, checked_at: localIsoSeconds(nowOf(deps)) });
  const errors: string[] = Array.isArray(run.result?.errors) ? run.result.errors : [];
  return { schema: 'music-create-preflight-result-v1' as const, ok: passed, state: passed ? 'passed' as const : 'preflight_failed' as const, passed, errors, result_path: rel(outPath, repo) };
}
void tryReadJson;
