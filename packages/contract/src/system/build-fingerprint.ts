import { z } from 'zod';
import { INSTANCE_ROLES } from './machine-defaults.ts';
export const BuildFingerprint = z.object({
  schema: z.literal('acp-build-fingerprint-v1'), component: z.enum(['runtime', 'web']),
  version: z.string(), git_revision: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  git_dirty: z.boolean().nullable(),
  source_sha256: z.string().regex(/^[a-f0-9]{64}$/), contract_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  captured_at: z.string().datetime(), capture: z.literal('source_snapshot_at_initialization'),
  /** Reported by a Runtime only (GET /runtime/build-info); the web build fingerprint has neither. */
  instance_role: z.enum(INSTANCE_ROLES).optional(), api_protocol: z.number().int().positive().optional(),
}).strict();
export type BuildFingerprint = z.infer<typeof BuildFingerprint>;
