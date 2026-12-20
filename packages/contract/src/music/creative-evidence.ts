import { z } from 'zod';
import { validateCreativeConsensus, creativeWriterResponseRef } from './creative-consensus.ts';
import { MusicCreateOmpModelProof, MusicCreateOmpRunRecord, MusicHostSongFinalResponse } from './music-create.ts';
import { validateOmpEvents } from './creative-omp-events.ts';
import { SongMaterialIdentity } from './song.ts';

const Ref = z.object({ path: z.string().min(1).max(2048), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const MusicHostAuthorDeclaration = z.object({
  schema: z.literal('music-host-author-declaration-v1'), executor: z.literal('host_agent'),
  agent_id: z.string().trim().min(1).max(160), provenance: z.literal('caller_declared'), provider_verified: z.literal(false),
  label: z.string().regex(/^(final|revise)(?:-r(?:[2-9]|[1-9]\d+))?$/), project_id: z.string().min(1),
  response_sha256: Ref.shape.sha256, generation_sha256: Ref.shape.sha256, created_at: z.string().datetime(),
}).strict();
export const MusicHostAuthorRecord = z.object({
  schema: z.literal('music-host-author-record-v1'), declaration: MusicHostAuthorDeclaration,
  response_material: SongMaterialIdentity, declaration_material: SongMaterialIdentity,
  prompt_enhancement: z.object({ enhancement_id: z.string().min(1), binding_id: z.string().min(1), original_response_material: SongMaterialIdentity }).strict().optional(),
}).strict();
const LegacyWriter = z.object({ response: Ref, run: Ref, proof: Ref, prompt: Ref, events: Ref }).strict();
const HostWriter = z.object({ kind: z.literal('host_agent'), response: Ref, record: Ref }).strict();
export const SongCreativeEvidence = z.object({
  schema: z.literal('acp-song-creative-evidence-v1'),
  dossier: z.string().min(1).max(2 * 1024 * 1024),
  freeze_receipt: z.string().min(1).max(2 * 1024 * 1024),
  writer: z.union([LegacyWriter, HostWriter]),
  files: z.array(z.object({ path: z.string().min(1).max(2048), content: z.string().max(4 * 1024 * 1024) }).strict()).min(1).max(128),
}).strict();
export type SongCreativeEvidence = z.infer<typeof SongCreativeEvidence>;

export function canonicalCreativeJson(value: any): string {
  const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, canonical(v[key])])) : v;
  return JSON.stringify(canonical(value));
}

export const creativeWriterProofIdentity = (proof: any) => ({ provider: proof.provider, model: proof.observed_model, session: proof.session_id, stopReason: proof.stop_reason, usage: proof.usage });
export function creativeWriterGeneration(response: any): { style: string; lyrics: string } {
  if (typeof response.style !== 'string' || typeof response.lyrics_text !== 'string') throw Error('writer generation input missing');
  const strip = (value: string) => value.replace(/^[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
  return { style: strip(response.style), lyrics: strip(response.lyrics_text) + '\n' };
}

/** Hash checks bind original bytes and reviewed inputs; they do not authenticate the person behind an agent id. */
export function creativeEvidenceReader(files: SongCreativeEvidence['files'], hashText: (text: string) => string) {
  const byPath = new Map(files.map(file => [file.path, file.content])), seen = new Set<string>();
  if (byPath.size !== files.length) throw Error('duplicate evidence path');
  const text = (ref: { path: string; sha256: string }, distinct = false) => {
    const bytes = byPath.get(ref.path);
    if (bytes === undefined || hashText(bytes) !== ref.sha256) throw Error('missing or changed evidence');
    if (distinct) { if (seen.has(ref.sha256)) throw Error('reused evidence'); seen.add(ref.sha256); }
    return bytes;
  };
  return { text, load: (ref: { path: string; sha256: string }, distinct = true) => JSON.parse(text(ref, distinct).replace(/^\uFEFF/, '')) };
}

export function verifyCreativeEvidence(raw: unknown, hashText: (text: string) => string) {
  const evidence = SongCreativeEvidence.parse(raw), reader = creativeEvidenceReader(evidence.files, hashText);
  const dossier = JSON.parse(evidence.dossier.replace(/^\uFEFF/, ''));
  const receipt = JSON.parse(evidence.freeze_receipt.replace(/^\uFEFF/, ''));
  const title = dossier.title, input = dossier.generation_input;
  if (typeof title !== 'string' || typeof input?.style !== 'string' || typeof input?.lyrics !== 'string') throw Error('invalid dossier generation input');
  const briefSha = hashText(canonicalCreativeJson({ title, platform_intent: dossier.production_intent?.platform_intent }));
  const problems = validateCreativeConsensus(dossier, title, {
    brief_sha256: briefSha, lyrics_sha256: hashText(input.lyrics), load: reader.load, hashText, requireFinalReviews: true,
  });
  if (problems.length) throw Error(problems.join('; '));
  const consensus = dossier.production_intent.creative_consensus;
  const objections = (consensus.unresolved_objections ?? []).map((value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 2000));
  if (receipt.schema !== 'music-create-freeze-receipt-v1' || receipt.title !== title || receipt.dossier?.sha256 !== hashText(evidence.dossier)
    || receipt.lyrics_sha256 !== hashText(input.lyrics) || receipt.style_sha256 !== hashText(input.style) || receipt.brief_sha256 !== briefSha
    || receipt.consensus?.basis !== (consensus.consensus_basis ?? 'agreed') || canonicalCreativeJson(receipt.unresolved_objections) !== canonicalCreativeJson(objections)) throw Error('freeze receipt does not match reviewed dossier');
  if (!receipt.consensus?.sha256 || canonicalCreativeJson(reader.load(receipt.consensus, false)) !== canonicalCreativeJson(consensus)) throw Error('consensus original differs from dossier');
  const writers: Array<{ writer: SongCreativeEvidence['writer']; record?: z.infer<typeof MusicHostAuthorRecord> }> = [];
  const checkWriter = (original: any, writer: SongCreativeEvidence['writer']) => {
    if (original.source_records?.host_agent_response && original.source_records?.omp_response) throw Error('ambiguous writer source');
    if ('record' in writer) {
      const record = MusicHostAuthorRecord.parse(reader.load(writer.record, false)), response = MusicHostSongFinalResponse.parse(reader.load(writer.response, false)), declaration = record.declaration;
      const source = original.source_records;
      if (writer.response.path !== `host/${declaration.label}-response.json` || writer.record.path !== `host/${declaration.label}-author.json`
        || source?.host_agent_response?.sha256 !== writer.response.sha256 || source?.host_agent_author?.sha256 !== writer.record.sha256
        || String(creativeWriterResponseRef(original)?.path ?? '').split(/[\\/]/).pop() !== writer.response.path.split('/').pop()
        || declaration.response_sha256 !== writer.response.sha256 || record.response_material.sha256 !== writer.response.sha256
        || declaration.generation_sha256 !== hashText(canonicalCreativeJson(creativeWriterGeneration(response)))) throw Error('host author source differs from original response');
      if (response.title !== original.title || (response.kind ?? 'sung') !== (original.kind ?? 'sung') || canonicalCreativeJson(creativeWriterGeneration(response)) !== canonicalCreativeJson(original.generation_input)) throw Error('dossier was changed after the host author response');
      writers.push({ writer, record });
      return;
    }
    const response = reader.load(writer.response, false), run = MusicCreateOmpRunRecord.parse(reader.load(writer.run, false));
    const proof = MusicCreateOmpModelProof.parse(reader.load(writer.proof, false)), prompt = reader.text(writer.prompt), events = reader.text(writer.events);
    if (String(original.source_records?.omp_response?.path ?? '').split(/[\\/]/).pop() !== writer.response.path.split('/').pop()
      || original.source_records?.omp_response?.sha256 !== writer.response.sha256 || run.exit_code !== 0 || run.outcome && run.outcome !== 'ok'
      || run.prompt_sha256 !== writer.prompt.sha256 || proof.prompt_sha256 !== writer.prompt.sha256 || proof.response_sha256 !== writer.response.sha256
      || proof.source_events_sha256 !== writer.events.sha256) throw Error('writer receipts are missing, failed or changed');
    const observed = validateOmpEvents(events, { selector: run.model_selector, prompt });
    if (!observed.ok || observed.provider !== proof.provider || observed.model !== proof.observed_model || canonicalCreativeJson(observed.parsed) !== canonicalCreativeJson(response)) throw Error('writer closed-turn proof differs from response');
    if (response.title !== original.title || (response.kind ?? 'sung') !== (original.kind ?? 'sung') || canonicalCreativeJson(creativeWriterGeneration(response)) !== canonicalCreativeJson(original.generation_input)) throw Error('dossier was changed after the writer response');
    writers.push({ writer });
  };
  checkWriter(dossier, evidence.writer);
  if (consensus.consensus_basis === 'best_of') for (const round of reader.load(consensus.best_of, false).rounds) {
    const original = reader.load(round.dossier, false), host = !!original.source_records?.host_agent_response;
    const writer = Object.fromEntries(Object.entries(host ? { response: 'response.json', record: 'author.json' } : { response: 'response.json', run: 'run.json', proof: 'model-proof.json', prompt: 'prompt.txt', events: 'events.jsonl' }).map(([kind, suffix]) => {
      const path = `${host ? 'host' : 'omp'}/${round.label}-${suffix}`, file = evidence.files.find(item => item.path === path);
      if (!file) throw Error('review round writer evidence missing');
      return [kind, { path, sha256: hashText(file.content) }];
    })) as SongCreativeEvidence['writer'];
    checkWriter(original, host ? { ...writer, kind: 'host_agent' } as z.infer<typeof HostWriter> : writer);
  }
  return { evidence, dossier, receipt, consensus, objections, writers };
}
