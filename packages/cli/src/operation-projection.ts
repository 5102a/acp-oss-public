import { PLATFORM_OPERATIONS } from '@acp/contract';
export const COMMAND_OPERATION_IDS: Readonly<Record<string, string>> = Object.freeze({
  'agent-session step': 'agent.step', 'distribution start': 'distribution.start', 'distribution get': 'distribution.get',
  'materials-v2 register': 'materials.import', 'production-plan create': 'production-plan.create',
  'media-review configure': 'runtime.configure-native-review', 'service configure-syncnet': 'runtime.configure-syncnet', 'sop profile-register': 'sop.profile-register',
  'music-workspace mv-propose': 'music.mv-propose', 'music-workspace lyrics-resolve': 'music.lyrics-resolve',
  'music-workspace stems-prepare': 'music.stems-prepare',
  'sop prepare': 'sop.prepare', 'sop create': 'sop.create', 'sop get': 'sop.get', 'sop check-entry': 'sop.check-entry', 'sop events': 'sop.events',
  'sop start': 'sop.start', 'sop validate': 'sop.validate', 'sop review': 'sop.review', 'sop cross-review': 'sop.cross-review', 'sop advance': 'sop.advance',
  'sop execute': 'sop.execute', 'sop execution-get': 'sop.execution-get', 'sop execution-observe': 'sop.execution-observe', 'sop execution-reconcile': 'sop.execution-reconcile',
  'skills instructions': 'skills.instructions',
  'skills operations': 'skills.operations',
  'advanced-creation overview': 'advanced-creation.overview', 'advanced-creation prepare': 'advanced-creation.prepare', 'advanced-creation get': 'advanced-creation.get',
  'advanced-creation prepare-singing-execution': 'advanced-creation.prepare-singing-execution',
  'advanced-creation prepare-reference-execution': 'advanced-creation.prepare-reference-execution',
  'workflows cloud-readback': 'workflows.cloud-readback',
  'workflows register-public': 'workflows.register-public',
  'workflows build-binding': 'workflows.build-binding',
  'workflows inline-binding': 'workflows.inline-binding',
  'capabilities bindings': 'capabilities.bindings',
  'graph job-submit': 'graph.job-submit',
  'graph queue-load':'graph.queue-load',
  'production-plan get': 'production-plan.get', 'production-plan advance': 'production-plan.advance', 'production-plan review': 'production-plan.review', 'production-plan review-card': 'production-plan.review-card',
  'music-workspace bindings': 'music.bindings', 'music-workspace list': 'music.list', 'music-workspace prepare': 'music.prepare',
  'music-workspace qualify': 'music.qualify', 'music-workspace complete': 'music.simple-complete',
  'music-workspace source-proof': 'music.source-proof',
  'music-workspace working-get': 'music.working-get', 'music-workspace working-set': 'music.working-set',
  'music-workspace compare': 'music.compare',
  'music-workspace listen': 'music.evaluation-listen', 'music-workspace lyrics-align': 'music.lyrics-align', 'music-workspace creative-omp': 'music.creative-omp',
  'music-workspace human-record': 'music.evaluation-human-record', 'music-workspace mv-attach': 'music.mv-attach',
  'music-workspace cloud-history': 'music.cloud-history',
  'video-workspace bindings': 'video.bindings', 'video-workspace list': 'video.list', 'video-workspace get': 'video.get',
  'video-workspace create': 'video.create', 'video-workspace prepare': 'video.prepare', 'video-workspace select': 'video.select',
  'video-workspace attempts': 'video.attempts', 'video-workspace retry': 'video.retry-prepare',
  'video-workspace motion': 'video.motion', 'video-workspace motion-prepare': 'video.motion-prepare',
  'video-workspace depth-bindings': 'video.depth-bindings', 'video-workspace depth': 'video.depth', 'video-workspace depth-prepare': 'video.depth-prepare',
  'video-timeline list': 'video.timeline.list', 'video-timeline prepare': 'video.timeline.prepare',
  'video-timeline get': 'video.timeline.get', 'video-timeline export': 'video.timeline.export',
  'workbench progress': 'workbench.execution-progress',
  'workbench tasks': 'workbench.tasks.list', 'workbench task': 'workbench.tasks.get', 'workbench board': 'workbench.board.get',
  'image-workspace bindings': 'image.bindings', 'image-workspace list': 'image.list', 'image-workspace get': 'image.get',
  'image-workspace region-edit-bindings': 'image.region-edit-bindings', 'image-workspace region-edit-prepare': 'image.region-edit-prepare',
  'image-workspace create': 'image.create', 'image-workspace prepare': 'image.prepare', 'image-workspace select': 'image.select',
  'service build-info': 'runtime.build-info', 'service operations': 'runtime.operations',
  'media-review reconcile-lock': 'media-review.reconcile-lock',
  'media-review reconcile-completed-image': 'media-review.reconcile-completed-image',
  'media-review reconcile-gateway-lost': 'media-review.reconcile-gateway-lost',
});
export function operationProjectionErrors(specs: Record<string, { effect: string; input_schema?: string; output_schema?: string; operation_id?: string }>): string[] {
  const errors: string[] = [];
  for (const [command, id] of Object.entries(COMMAND_OPERATION_IDS)) {
    const operation = PLATFORM_OPERATIONS.find(o => o.operation_id === id), spec = specs[command];
    if (!operation || !spec || spec.operation_id !== id) { errors.push(command + ': missing operation projection'); continue; }
    for (const key of ['effect', 'input_schema', 'output_schema'] as const) if ((spec[key] ?? null) !== operation[key]) errors.push(command + ': operation ' + key + ' mismatch');
  }
  return errors;
}
