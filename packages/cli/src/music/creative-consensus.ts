/** Offline integrity checks for real agent discussion records. No agent calls or media generation.
 * Hashes bind approvals to the reviewed brief and (when the approval names it) to the exact lyrics; they do not cryptographically authenticate an agent. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { MusicCreativeConsensusReceipt, validateCreativeConsensus } from '@acp/contract/music';
export { bestOfObjections } from '@acp/contract/music';


/** The receipt contract lives in @acp/contract (music-create.ts); re-exported here for the existing importers. */
export { MusicCreativeConsensusReceipt };
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
/** Title and the entire platform brief are frozen together. Renaming or changing the story invalidates approvals. */
export function creativeBriefSha256(title: string, platformIntent: unknown): string {
  return sha(JSON.stringify(canonical({ title, platform_intent: platformIntent })));
}
/** Read original reviewer files without changing them, then use the shared evidence validator. */
export function creativeConsensusProblems(dossier: any, title: string, dossierPath: string, minimumAgents = 2, strict = false): string[] {
  const files = new Set<string>(), base = dirname(dossierPath);
  const load = (ref: { path: string; sha256: string }, distinct = true): any => {
    const path = resolve(base, ref.path);
    if (statSync(path).size > 2 * 1024 * 1024) throw Error('oversized evidence');
    const bytes = readFileSync(path);
    if (sha(bytes) !== ref.sha256) throw Error('evidence changed');
    if (distinct) { if (files.has(ref.sha256)) throw Error('reused evidence'); files.add(ref.sha256); }
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  };
  return validateCreativeConsensus(dossier, title, {
    brief_sha256: creativeBriefSha256(title, dossier?.production_intent?.platform_intent),
    lyrics_sha256: typeof dossier?.generation_input?.lyrics === 'string' ? sha(dossier.generation_input.lyrics) : null,
    load, hashText: sha, requireFinalReviews: strict,
  }, minimumAgents);
}
