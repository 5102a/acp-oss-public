/** `@acp/runtime/cloud-tools`: the RunningHub client and credentials of the offline cloud commands (`acp music-eval` render/cloud pieces; see music-tools.ts for the rule). Not erasable-TS safe: never import it statically from a module `packages/cli/src/index.ts` loads at start-up. */
export { loadRunningHubCredentials } from '../bootstrap/runninghub-credentials.ts';
export { RunningHubClient } from '@acp/adapter-runninghub';
