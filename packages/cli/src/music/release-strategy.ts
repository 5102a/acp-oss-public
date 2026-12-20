/** Project preferences for NEW songs only. No platform calls, signatures, or legacy-record rewrites. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const Policy = z.object({
  schema: z.literal('music-project-release-preferences-v1'),
  effective_from: z.string().datetime({ offset: true }),
  primary_release_portal: z.literal('qishui_music_cooperation'),
  target_products: z.tuple([z.literal('qishui'), z.literal('douyin')]),
  license_preference: z.enum(['exclusive_per_song', 'non_exclusive']),
  distribution_mode: z.enum(['exclusive_agent_global_distribution', 'non_exclusive_distribution']),
  // Boolean since the 2026-10-26 rules (v2): the Qishui all-network distribution stays off, so the stored default is false.
  global_third_party_distribution_default_enabled: z.boolean(),
  direct_submission_platforms: z.array(z.string().min(1)).min(1).optional(),
  nonexclusive_fallback_without_user_instruction: z.literal(false),
  artist_wide_contract_default_enabled: z.literal(false),
  creative_direction: z.object({
    version: z.literal('douyin-qishui-creative-v1'),
    effective_from: z.string().datetime({ offset: true }),
    reference: z.string().min(1),
    primary_lanes: z.array(z.string().min(1)).min(1),
    experimental_lanes: z.array(z.string().min(1)),
  }).passthrough().optional(),
  creative_consensus: z.object({
    version: z.literal('music-creative-consensus-v1'),
    effective_from: z.string().datetime({ offset: true }),
    minimum_agents: z.number().int().min(2),
    reference: z.string().min(1),
  }).passthrough().optional(),
  // Full-length MV matching the song; length and aspect are decided with the user for every MV (null in the policy).
  mv: z.object({ target_duration_seconds: z.number().positive().nullable(), preferred_aspect_ratio: z.string().min(1).nullable() }).passthrough(),
}).passthrough();
export type MusicReleasePolicy = z.infer<typeof Policy>;
export const defaultPolicyPath = fileURLToPath(new URL('../../../../docs/music-qishui-douyin-policy.json', import.meta.url));
export function readMusicReleasePolicy(path = defaultPolicyPath): MusicReleasePolicy {
  return Policy.parse(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
}
export function strategyApplies(policy: MusicReleasePolicy, createdAt: unknown, existingRelease = false): boolean {
  if (existingRelease || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return false;
  return Date.parse(createdAt) >= Date.parse(policy.effective_from);
}
export function strategySnapshot(policy: MusicReleasePolicy, createdAt?: string) {
  return { schema: 'music-song-release-strategy-v1', effective_from: policy.effective_from,
    primary_release_portal: policy.primary_release_portal, direct_submission_platforms: [...(policy.direct_submission_platforms ?? ['douyin'])],
    operational_target_products: policy.target_products, license_preference: policy.license_preference,
    distribution_mode: policy.distribution_mode,
    downstream_global_distribution: policy.global_third_party_distribution_default_enabled ? 'permitted_subject_to_actual_contract' : 'off',
    artist_wide_contract_accepted: false, contract_accepted: false,
    mv_target_seconds: policy.mv.target_duration_seconds, mv_aspect_ratio: policy.mv.preferred_aspect_ratio,
    ...(policy.creative_direction && createdAt && Date.parse(createdAt) >= Date.parse(policy.creative_direction.effective_from)
      ? { creative_direction: structuredClone(policy.creative_direction) } : {}),
    ...(policy.creative_consensus && createdAt && Date.parse(createdAt) >= Date.parse(policy.creative_consensus.effective_from)
      ? { creative_consensus: structuredClone(policy.creative_consensus) } : {}) };
}
/** The placeholder plan release-prepare writes first (not a fabricated agreement or release_ready certificate). `release-prepare` then runs
 * `publish_cli apply-profile --song <slug> --write`, which recognizes this placeholder and replaces it by the four-platform plan of the long-term release
 * profile (runtime-data/config/release-profile.json): one source of truth for the terms. */
export function newSongDistributionPlan(policy: MusicReleasePolicy) {
  const mode = policy.license_preference === 'non_exclusive' ? 'non_exclusive' : 'exclusive';
  return { douyin: { mode, delivery_platforms: ['douyin', 'qishui'],
    territories: [], rights: [], term_years: null, contract_confirmation: 'pending_actual_contract_review',
    distribution_mode: policy.distribution_mode, downstream_global_distribution: 'permitted_subject_to_actual_contract',
    execution_route: 'visible_ui', legacy_nonexclusive_runner_allowed: mode === 'non_exclusive', ai_disclosure_required: true } };
}
export function platformIntentProblems(value: unknown, creativeDirection?: MusicReleasePolicy['creative_direction']): string[] {
  const p = value as Record<string, unknown> | null;
  if (!p || typeof p !== 'object') return ['production_intent.platform_intent'];
  const missing = ['listening_or_usage_scene', 'listener_motivation', 'genre_and_voice_choice', 'lyrical_or_melodic_hook']
    .filter(k => typeof p[k] !== 'string' || !(p[k] as string).trim()).map(k => `platform_intent.${k}`);
  if (!['official_document', 'verified_ui', 'account_data', 'user_preference', 'hypothesis'].includes(String(p.audience_evidence_level))) missing.push('platform_intent.audience_evidence_level');
  if (!Array.isArray(p.audience_evidence) || !p.audience_evidence.some(x => typeof x === 'string' && x.trim())) missing.push('platform_intent.audience_evidence');
  if (creativeDirection) {
    for (const key of ['creative_lane', 'concrete_scene_detail', 'full_song_development', 'mv_concept']) {
      if (typeof p[key] !== 'string' || !(p[key] as string).trim()) missing.push(`platform_intent.${key}`);
    }
    const lanes = [...creativeDirection.primary_lanes, ...creativeDirection.experimental_lanes];
    if (typeof p.creative_lane === 'string' && p.creative_lane.trim() && !lanes.includes(p.creative_lane)
      && (typeof p.direction_rationale !== 'string' || !p.direction_rationale.trim())) missing.push('platform_intent.direction_rationale');
    if (!Array.isArray(p.reuse_scenarios) || new Set(p.reuse_scenarios.filter(x => typeof x === 'string' && x.trim()).map(x => (x as string).trim())).size < 2)
      missing.push('platform_intent.reuse_scenarios');
  }
  return missing;
}
export function inspectReleaseStrategy(input: { song_created_at?: string; existing_release?: boolean } = {}) {
  const policy = readMusicReleasePolicy();
  return { schema: 'music-release-strategy-check-v1', policy_path: defaultPolicyPath, policy,
    applied: strategyApplies(policy, input.song_created_at, input.existing_release === true),
    new_song_plan: newSongDistributionPlan(policy), contract_accepted: false, external_submission: false,
    existing_song_records_written: false, verification_only: true };
}
