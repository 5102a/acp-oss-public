/** `@acp/runtime/media-tools`: the Runtime media pieces the CLI runs offline (MV excerpt render, OMP omni transport; see music-tools.ts for the rule).
 * `acp production-media` loads this at start-up, so everything it reaches stays erasable TypeScript (no parameter properties, enums or namespaces) and light: the RunningHub client lives in cloud-tools. */
export { renderMVExcerpt } from '../features/video/media/mv-excerpt.ts';
export { defaultOmpOmniOptions, readOmpReviewProvider, readOmpVisionProvider } from '../media/omp-omni-transport.ts';
