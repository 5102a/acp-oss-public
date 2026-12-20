import { machineConfig } from '../machine-config.ts';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MusicListeningReviewRequest, MusicCreativeOmpRequest } from '@acp/contract/music';

import { HttpCreativePlatformApi } from '@acp/sdk/client';

/** Freeze the existing evaluation files; only the selected Runtime may send the model request. */
export async function runRuntimeMusicListening(runDir: string, input: unknown, options: { baseUrl: string; dataRoot?: string }) {
  const run = realpathSync(runDir), digest = (name: string) => createHash('sha256').update(readFileSync(join(run, name))).digest('hex');
  const request = MusicListeningReviewRequest.parse({
    data_root: realpathSync(options.dataRoot ?? machineConfig().dataDir),
    run_dir: run, manifest_sha256: digest('manifest.json'), listening_map_sha256: digest('listening-map.private.json'), rubric_sha256: digest('quality-plan-v2.json'), input,
  });
  return (await new HttpCreativePlatformApi({ baseUrl: options.baseUrl }).music.listen(request)).result;
}

export async function runRuntimeCreativeOmp(target: { runRoot: string; rootCreative: string; revision: number | null }, label: string, promptSha: string, policyPath: string,
  flags: Record<string, string | boolean>, timeoutMs: number, stallMs: number) {
  const input = MusicCreativeOmpRequest.parse({ data_root: realpathSync(typeof flags['data-dir'] === 'string' ? flags['data-dir'] : machineConfig().dataDir),
    run_root: target.runRoot, revision: target.revision, label, prompt_sha256: promptSha,
    design_sha256: createHash('sha256').update(readFileSync(join(target.rootCreative, 'design.json'))).digest('hex'),
    policy_sha256: createHash('sha256').update(readFileSync(policyPath)).digest('hex'), timeout_ms: timeoutMs, stall_ms: stallMs,
    ...(typeof flags.project === 'string' ? { project_id: flags.project } : {}) });
  const result = await new HttpCreativePlatformApi({ baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : machineConfig().runtimeUrl }).music.creativeOmp(input);
  return result.state === 'unknown' ? 'unknown' as const : result.run;
}
