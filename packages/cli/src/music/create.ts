/** `acp music-create <sub>`: the creative stage of one song (design -> OMP lead writer -> two reviewers -> consensus -> frozen dossier).
 * Replaces scripts/music_make_song.py. stdout is one JSON result; a refusal is a PlatformError (the CLI prints the {code,message,fix} envelope, exit 2). */
import { runInit, runBriefSha } from './create-init.ts';
import { runPrompt } from './create-prompt.ts';
import { type OmpCreateDeps, runOmp } from './create-omp.ts';
import { runDossier } from './create-dossier.ts';
import { runAuthor, type AuthorDeps } from './create-author.ts';
import { runReviewStatus } from './create-status.ts';
import { runConsensus } from './create-consensus.ts';
import { type ToolDeps, runFreeze, runPreflight } from './create-freeze.ts';
import { runReviewCheck } from './create-review-check.ts';
import { type ReviseDeps, runReviseInit } from './create-auto.ts';
import { MusicCreateBriefShaResult, MusicCreateConsensusResult, MusicCreateDossierResult, MusicCreateFreezeResult, MusicCreateInitResult, MusicCreateOmpResult, MusicCreatePreflightResult, MusicCreatePromptResult, MusicCreateReviewCheckResult, MusicCreateReviewStatus, MusicCreateReviseInitResult } from '@acp/contract/music';

import type { Flags } from './create-util.ts';

export const MUSIC_CREATE_SUBS = ['init', 'brief-sha', 'prompt', 'omp', 'author', 'dossier', 'review-status', 'consensus', 'freeze', 'preflight', 'revise-init', 'review-check'] as const;
export type MusicCreateSub = typeof MUSIC_CREATE_SUBS[number];
export type MusicCreateAllDeps = OmpCreateDeps & ToolDeps & ReviseDeps & AuthorDeps;

const RESULT_SCHEMAS = {
  init: MusicCreateInitResult, 'brief-sha': MusicCreateBriefShaResult, prompt: MusicCreatePromptResult, omp: MusicCreateOmpResult, author: MusicCreateDossierResult, dossier: MusicCreateDossierResult,
  'review-status': MusicCreateReviewStatus, consensus: MusicCreateConsensusResult, freeze: MusicCreateFreezeResult, preflight: MusicCreatePreflightResult,
  'revise-init': MusicCreateReviseInitResult, 'review-check': MusicCreateReviewCheckResult,
} as const;

/** Runs one subcommand and checks its result against the command's output contract (what `acp schema get` shows); extra fields are kept. */
export async function runMusicCreate(sub: string | undefined, flags: Flags, deps?: MusicCreateAllDeps): Promise<any> {
  const schema = RESULT_SCHEMAS[sub as MusicCreateSub];
  const result = await dispatch(sub, flags, deps);
  return schema ? schema.parse(result) : result;
}
async function dispatch(sub: string | undefined, flags: Flags, deps?: MusicCreateAllDeps): Promise<any> {
  switch (sub as MusicCreateSub) {
    case 'init': return runInit(flags, deps);
    case 'brief-sha': return runBriefSha(flags, deps);
    case 'prompt': return runPrompt(flags, deps);
    case 'omp': return await runOmp(flags, deps);
    case 'author': return await runAuthor(flags, deps);
    case 'dossier': return runDossier(flags, deps);
    case 'review-status': return runReviewStatus(flags, deps);
    case 'consensus': return runConsensus(flags, deps);
    case 'freeze': return await runFreeze(flags, deps);
    case 'preflight': return runPreflight(flags, deps);
    case 'revise-init': return await runReviseInit(flags, deps);
    case 'review-check': return runReviewCheck(flags, deps);
    default: throw new Error(`未知 music-create 子命令：${sub}`);
  }
}

/** 0 reached; 2 input or rule refused; 21 waiting for the reviewers or the user; 24 OMP running; 25 OMP result unknown. (6 and 10 come from thrown PlatformErrors.) */
export function musicCreateExitCode(result: any): number {
  const state: string | undefined = result?.state;
  if (state === 'omp_in_progress' || (result?.schema === 'music-create-omp-result-v1' && state === 'in_progress')) return 24;
  if (state === 'omp_unknown' || (result?.schema === 'music-create-omp-result-v1' && state === 'unknown')) return 25;
  if (state?.startsWith('awaiting_') || state === 'round_cap_reached') return 21;
  if (result?.schema === 'music-create-review-status-v1') {
    if (state === 'omp_failed') return result.next_labels?.retry === null ? 21 : 0;
    if (state === 'rework_required') return result.next_labels && result.next_labels.new_round === null ? 21 : 0;
    return 0;
  }
  return result?.ok === false ? 2 : 0;
}
