import type { DramaSopStageRecord } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';

/** Derived from actual sealed parent records by the producer/validator, never
 * from the delivery manifest's own claims. Findings retain their source proof. */
export function deliveryQualifiedLineage(stages: DramaSopStageRecord[]) {
  return stages.filter(s => s.selection || s.lineage_proof).map(s => {
    if (s.status !== 'accepted' || !s.seal_sha256) throw Error('SOP_DELIVERY_QUALIFIED_PARENT_UNSEALED');
    const proof = s.selection ?? s.lineage_proof!;
    return { stage: s.stage, seal_sha256: s.seal_sha256, acceptance_basis: s.acceptance_basis,
      proof_sha256: snapshotHash(proof), proof, review_receipts: s.review_receipts };
  });
}
