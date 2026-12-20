import { evaluationHash } from '../evaluation/gate.ts';
import { jsonSnapshot } from '../execution/json-snapshot.ts';

export const CHECKPOINT_PROCESS_HASH_PROTOCOL = 'json-snapshot-v2' as const;

/** Hash exactly the receipt representation which survives AgentSession JSON storage. */
export function checkpointProcessReceiptHash(receipt: unknown): string {
  return evaluationHash(jsonSnapshot(receipt));
}

/** Only the two optionals explicitly assigned by the historical mixed-media adapter
 * may be reconstructed. This does not verify native execution; the caller must
 * still perform every native author, source, backend and observation check. */
export function checkpointProcessReceiptHashMatches(receipt: unknown, report: {
  schema?: unknown; process_receipt_hash_protocol?: unknown; process_receipt_sha256?: unknown;
}): boolean {
  try {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
        typeof report.process_receipt_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(report.process_receipt_sha256)) return false;
    if (report.process_receipt_hash_protocol === CHECKPOINT_PROCESS_HASH_PROTOCOL)
      return checkpointProcessReceiptHash(receipt) === report.process_receipt_sha256;
    if (report.process_receipt_hash_protocol !== undefined || report.schema !== 'sop-checkpoint-demo-report-v1') return false;
    if (evaluationHash(receipt) === report.process_receipt_sha256) return true;
    const r = receipt as Record<string, unknown>;
    if (r.status !== 'verified' || r.native_av_protocol !== 'native-av-v3' ||
        !r.native_media_transport || typeof r.native_media_transport !== 'object' ||
        !r.native_media_wire_receipt || typeof r.native_media_wire_receipt !== 'object' ||
        Object.hasOwn(r, 'native_audio_transport') || Object.hasOwn(r, 'native_audio_wire_receipt')) return false;
    return evaluationHash({ ...r, native_audio_transport: undefined, native_audio_wire_receipt: undefined }) === report.process_receipt_sha256;
  } catch { return false; }
}
