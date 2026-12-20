import { z } from 'zod';
import { MVAttachReceipt, MVProposal } from './mv-run.ts';
import { SongMaterialIdentity } from '../music/song.ts';
import { SongMVConfirmation } from './mv-confirmation.ts';
import { MvSidecarFile } from './mv-production.ts';

export const SongMVAttachmentInput = z.object({
  request_id: z.string().regex(/^[a-f0-9]{64}$/),
  slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  version_id: z.string().min(1).max(160), proposal: MVProposal,
  source_run: z.string().min(1).max(500), clean: SongMaterialIdentity.nullable(),
  expected_releases_dir: z.string().min(1).max(500).optional(), dry_run: z.boolean().default(false),
}).strict();
export type SongMVAttachmentInput = z.infer<typeof SongMVAttachmentInput>;
export const SongMVAttachmentView = z.object({
  slug: z.string(), release_dir: z.string(), video: z.array(z.object({ file: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
  /** One sidecar per aspect (`metadata/mv-attachment-9x16.json` / `-16x9.json`); the old single file is still read. */
  attachment: MvSidecarFile,
  confirmation: z.strictObject(SongMVConfirmation.shape).pick({ confirmation_id: true, decision: true, note: true, created_at: true, mv_sha256: true, proposal_digest: true, version_id: true }),
  release_manifest_modified: z.literal(false), douyin_handoff: z.enum(['draft_only', 'not_applicable']),
}).strict();
export const SongMVAttachmentResponse = z.object({
  request_id: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(['awaiting_human_confirmation', 'user_rejected', 'dry_run', 'done']),
  record: SongMVConfirmation.nullable(), view: SongMVAttachmentView.nullable(), receipt: MVAttachReceipt.nullable(), already_attached: z.boolean(),
}).strict();
export type SongMVAttachmentResponse = z.infer<typeof SongMVAttachmentResponse>;
