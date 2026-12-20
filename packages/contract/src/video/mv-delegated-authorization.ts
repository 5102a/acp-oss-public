import { z } from 'zod';

// Allowed delegated titles are supplied by local deployment configuration; public builds ship no pinned song list.
const id = z.string().min(1), hash = z.string().regex(/^[a-f0-9]{64}$/);
export const MVDelegatedSource = z.object({ thread_id: z.string().uuid(), delegation_message_id: id, scope_message_id: id }).strict();
export type MVDelegatedSource = z.infer<typeof MVDelegatedSource>;
export const MVDelegatedEntry = z.object({ project_id: id, node_id: id, node_sha256: hash, target_key: id, song_id: id, title: id, version_id: id,
  version_sha256: hash, master: z.object({ material_id: id, sha256: hash }).strict(), plan_path: id, plan_sha256: hash }).strict();
const line = z.object({ offset: z.number().int().nonnegative(), length: z.number().int().positive().max(1000000), sha256: hash }).strict();
export const MVDelegatedSourceLines = z.object({ session_meta: line, scope: line, delegation: line }).strict();
export type MVDelegatedSourceLines = z.infer<typeof MVDelegatedSourceLines>;
export const MVDelegatedManifest = z.object({ schema: z.literal('mv-delegated-authorizations-v1'), source: MVDelegatedSource, source_sha256: hash, source_lines: MVDelegatedSourceLines, targets: z.array(MVDelegatedEntry) }).strict();
