/** Request bodies of the `acp music-eval release-*` record commands (P6): registrations of facts that already happened, handed to scripts/music_publisher/publish_cli.py.
 * The shape is checked here (and by `--dry-run`); publish_cli still applies its ledger rules (no conflicting duplicate, no overlapping exclusive grant, open handoffs...) when it runs.
 * Extra fields are kept: publish_cli stores the record as given (delivery_platforms, source_url, auto_renewal, ...). */
import { z } from 'zod';

const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Instant = z.string().min(1).refine(v => !Number.isNaN(Date.parse(v)) && /(Z|[+-]\d{2}:?\d{2})$/.test(v), { message: '须为带时区的时间' });
/** A file inside the release folder and its SHA-256. */
export const MusicReleaseEvidenceFile = z.object({ path: z.string().min(1), sha256: Sha }).passthrough();
export type MusicReleaseEvidenceFile = z.infer<typeof MusicReleaseEvidenceFile>;

/** `release-receipt-record`: what was observed on one platform. prepared / handoff_open are written by the guarded handoff (`publish_cli run`), never registered by hand. */
export const MUSIC_RELEASE_RECEIPT_STATUSES = ['submission_unknown', 'submitted', 'rejected', 'published', 'handoff_closed'] as const;
export const MusicReleaseReceiptInput = z.object({
  status: z.enum(MUSIC_RELEASE_RECEIPT_STATUSES),
  evidence: z.record(z.string(), z.unknown()),
}).passthrough().superRefine((value, ctx) => {
  const evidence = value.evidence as Record<string, unknown>;
  if (['submitted', 'rejected', 'published'].includes(value.status)) {
    if (typeof evidence.work_id !== 'string' || !evidence.work_id.trim()) ctx.addIssue({ code: 'custom', path: ['evidence', 'work_id'], message: '受理/审核/上线须有平台作品 ID' });
    if (evidence.kind !== 'platform_response' && evidence.kind !== 'platform_readback') ctx.addIssue({ code: 'custom', path: ['evidence', 'kind'], message: '须有实际响应或读回证据（platform_response 或 platform_readback）' });
    if (!MusicReleaseEvidenceFile.safeParse(evidence.file).success) ctx.addIssue({ code: 'custom', path: ['evidence', 'file'], message: '须给证据文件 {path, sha256}' });
  }
  if (value.status === 'handoff_closed' && (typeof evidence.resolves_handoff_id !== 'string' || typeof evidence.reason !== 'string' || !evidence.reason.trim()))
    ctx.addIssue({ code: 'custom', path: ['evidence'], message: '关闭交接须写 resolves_handoff_id 与 reason（或改用 release-handoff-close）' });
});
export type MusicReleaseReceiptInput = z.infer<typeof MusicReleaseReceiptInput>;

/** `release-publication-record`: an observation of the work on a platform (distribution ledger). */
export const MUSIC_RELEASE_PUBLICATION_STATES = ['prepared', 'submission_unknown', 'submitted', 'under_review', 'approved', 'rejected', 'published', 'withdrawn', 'not_listed', 'readback_blocked'] as const;
export const MusicReleasePublicationInput = z.object({
  platform: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  status: z.enum(MUSIC_RELEASE_PUBLICATION_STATES),
  observed_at: Instant,
  evidence: MusicReleaseEvidenceFile,
  platform_work_id: z.string().optional(), source_url: z.string().optional(),
}).passthrough().superRefine((value, ctx) => {
  if (['submitted', 'under_review', 'approved', 'rejected', 'published', 'withdrawn'].includes(value.status) && !value.platform_work_id?.trim())
    ctx.addIssue({ code: 'custom', path: ['platform_work_id'], message: '平台状态须有真实平台作品 ID；仅有历史文字时记 submission_unknown' });
  if (value.status === 'published' && !value.source_url?.trim()) ctx.addIssue({ code: 'custom', path: ['source_url'], message: '已发布记录需要后台或公开作品链接' });
});
export type MusicReleasePublicationInput = z.infer<typeof MusicReleasePublicationInput>;

/** `release-agreement-record`: a distribution agreement as it really is (unknown stays unknown). */
export const MusicReleaseAgreementInput = z.object({
  agreement_id: z.string().min(1), counterparty: z.string().min(1),
  mode: z.enum(['exclusive', 'non_exclusive', 'unknown']), status: z.enum(['active', 'pending', 'unknown']),
  platforms: z.array(z.string()).optional(),
  territories: z.array(z.string()), rights: z.array(z.string()),
  observed_at: Instant,
  evidence: z.array(MusicReleaseEvidenceFile).min(1),
}).passthrough();
export type MusicReleaseAgreementInput = z.infer<typeof MusicReleaseAgreementInput>;

/** `release-agreement-end`: the confirmed end of an agreement recorded before. */
export const MusicReleaseAgreementEndInput = z.object({
  agreement_id: z.string().min(1),
  effective_at: Instant,
  status: z.literal('termination_confirmed'),
  evidence: MusicReleaseEvidenceFile,
}).passthrough();
export type MusicReleaseAgreementEndInput = z.infer<typeof MusicReleaseAgreementEndInput>;

/** `release-reconcile-evidence` and `release-qualification-report`: the historical evidence archive they read. */
export const MusicReleaseEvidenceInput = z.object({
  evidence_dir: z.string().min(1),
  songs: z.array(z.record(z.string(), z.unknown())).min(1),
}).passthrough();
export type MusicReleaseEvidenceInput = z.infer<typeof MusicReleaseEvidenceInput>;
