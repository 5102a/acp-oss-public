/** `@acp/runtime/music-tools`: the Runtime music modules the CLI runs offline (creative OMP runs, lyrics checks, quality rubrics, native audio receipts).
 * The CLI is a Runtime-host tool: it may depend on the declared Runtime facades only (docs/architecture/test-gates.md, "CLI 与 Runtime 的分层"), never on deep paths into packages/runtime/src.
 * Add a name here only when the CLI needs it. Heavier groups live in music-score-tools and lyrics-tools so a command loads only what it uses. */
export { OMP_SYSTEM, ompOverlay, ompArgv, killTree, resolveOmpCli, creativeOmpLockAlive, creativeOmpTerminalEvidence, eventsClosed, closeOrphanedCreativeOmp, executeCreativeOmp, type OmpDeps } from '../music/creative-omp-runner.ts';
export { lintLyricsDiction } from '../music/lyrics-diction.ts';
export { inspectRevisionParentPlan } from '../music/revision-parent-plan.ts';
export { PROVIDER_BLOCK_LYRICS_REASON, providerBlockFromBytes } from '../music/native-audio-provider-block.ts';
export { readMusicReviewJSON } from '../music/music-review-json.ts';
export { validateCreationListeningChecks, creationListeningAudit } from '../music/music-dimensions.ts';
export { parseMusicReviewV2, readMusicRubric } from '../music/song-quality-rubric.ts';
export { musicHumanDataRoot } from '../music/music-human-review-events.ts';
export { verifyNativeAudioReceiptBundle, parseLocalOmpJsonl } from '@acp/adapter-agent-omp';
