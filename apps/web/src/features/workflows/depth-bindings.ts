/** Account-owned remote identities. Readiness still requires actual provider preflight. */
export const DEPTH_CLOUD_BINDINGS: Record<string, Record<'cn' | 'international', string>> = {
  da3_image_depth: { cn: '2107801667625373698', international: '2107802147936354305' },
  vda_video_depth: { cn: '2107802793045221378', international: '2107802791364689921' },
};
export function depthBuiltinId(doc: Record<string, unknown> | undefined): string | undefined {
  const id = (doc?.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
  return id && DEPTH_CLOUD_BINDINGS[id] ? id : undefined;
}
