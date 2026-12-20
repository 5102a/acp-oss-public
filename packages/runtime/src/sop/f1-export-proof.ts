import { createHash } from 'node:crypto';
import { snapshotHash } from '../execution/json-snapshot.ts';
import type { LoadedArtifact } from './service.ts';

export type SopPanelRegion = { x: number; y: number; width: number; height: number };
/** Frozen S1 formats only. Conflicting declarations fail closed. */
export function normalizeSopPanelRegion(panel: Record<string, unknown>): SopPanelRegion | undefined {
 const valid = (v: unknown): v is SopPanelRegion => Boolean(v && typeof v === 'object' && !Array.isArray(v) && ['x','y','width','height'].every(k => Number.isSafeInteger((v as Record<string,unknown>)[k])) && Number((v as SopPanelRegion).x)>=0 && Number((v as SopPanelRegion).y)>=0 && Number((v as SopPanelRegion).width)>0 && Number((v as SopPanelRegion).height)>0);
 const legacy = panel.source_region;
 const tuple = panel.region;
 if (legacy !== undefined && !valid(legacy)) return undefined;
 if (tuple !== undefined && (!Array.isArray(tuple) || tuple.length!==4)) return undefined;
 const modern = Array.isArray(tuple) ? {x:tuple[0],y:tuple[1],width:tuple[2],height:tuple[3]} : undefined;
 if (modern !== undefined && !valid(modern)) return undefined;
 if (legacy !== undefined && modern !== undefined && snapshotHash(legacy)!==snapshotHash(modern)) return undefined;
 const result = modern ?? legacy;
 return valid(result) ? {x:result.x,y:result.y,width:result.width,height:result.height} : undefined;
}
export type TrustedF1ExportSource = {
 project_id: string; sop_run_id: string; segment_id: string;
 accepted_panel_ref: LoadedArtifact['ref']; storyboard_ref: LoadedArtifact['ref'];
 planning_ref: LoadedArtifact['ref']; region: SopPanelRegion;
};
const proofs = new WeakMap<object,{scope_sha256:string;artifact_sha256:string}>();
/** Runtime reader only: invoke after actual owned producer/export provenance and
 * accepted-parent bytes have been verified. No JSON metadata grants this brand. */
export function markTrustedF1Export(artifact: LoadedArtifact, source: TrustedF1ExportSource): void {
 if((artifact as LoadedArtifact & {author_verified?:boolean}).author_verified!==true || !artifact.source_verified || artifact.project_id!==source.project_id || createHash('sha256').update(artifact.bytes).digest('hex')!==artifact.ref.sha256) throw Error('SOP_F1_EXPORT_PROOF_CAS_MISMATCH');
 proofs.set(artifact,{scope_sha256:snapshotHash(source),artifact_sha256:snapshotHash({ref:artifact.ref,mime:artifact.mime_type,bytes_sha256:artifact.ref.sha256})});
}
export function isTrustedF1Export(artifact: LoadedArtifact, source: TrustedF1ExportSource): boolean {
 const proof=proofs.get(artifact);
 return Boolean(proof && (artifact as LoadedArtifact & {author_verified?:boolean}).author_verified===true && artifact.source_verified && artifact.project_id===source.project_id && proof.scope_sha256===snapshotHash(source) && proof.artifact_sha256===snapshotHash({ref:artifact.ref,mime:artifact.mime_type,bytes_sha256:createHash('sha256').update(artifact.bytes).digest('hex')}));
}
