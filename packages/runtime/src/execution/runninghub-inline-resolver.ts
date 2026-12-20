import type { RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import type { RuntimeService } from '../store.ts';
import { loadImageBindings } from '../features/image/workspace-service.ts';
import { loadVideoBindings } from '../features/video/workbench/video-binding.ts';
import { registeredInlineCarrier, runtimeRegistryFile } from '../workflows/inline-capability-service.ts';
import { findCapabilityBinding } from './capability-inline-graphs.ts';
import { isInlineCapabilityKind, type InlineGraphRef, type InlineGraphResolver } from './runninghub-inline.ts';

/**
 * The Runtime's resolver. A workspace binding's graph is its `saved_api_graph`, read from the same configuration files the workspaces read (kept apart from
 * runninghub-inline.ts so the runner does not import the workspaces). A capability's graph (region edit, MV shot, singing, SOP stage) is the repo's canonical
 * graph of that capability, and its site is the binding's site with the registry's inline carrier for it.
 */
export function runtimeInlineGraphResolver(runtime: RuntimeService): InlineGraphResolver {
  const find = (ref: InlineGraphRef) => (ref.kind === 'image' ? loadImageBindings(runtime) : loadVideoBindings(runtime)).find(entry => entry.binding_id === ref.binding_id);
  const resolver: InlineGraphResolver = ref => isInlineCapabilityKind(ref.kind) ? findCapabilityBinding(ref)?.graph() : find(ref)?.saved_api_graph as RunningHubWorkflowPrompt | undefined;
  resolver.bindingSite = ref => {
    if (isInlineCapabilityKind(ref.kind)) {
      // A site with no registered carrier still answers with its site and no carrier: both runners refuse a node that does not match (a cloud node needs the carrier, a local node
      // needs a local binding), instead of skipping the check as they do for a binding that is not known at all.
      const def = findCapabilityBinding(ref), carrier = def && def.site !== 'local' ? registeredInlineCarrier(runtimeRegistryFile(runtime), def.site) : undefined;
      return def ? { region: def.site, ...(carrier ? { carrier_workflow_id: carrier } : {}) } : undefined;
    }
    // A local binding runs on this machine and has no carrier workflow.
    const binding = find(ref); return binding ? { region: binding.region, ...(binding.cloud_workflow_id !== undefined ? { carrier_workflow_id: binding.cloud_workflow_id } : {}) } : undefined;
  };
  return resolver;
}
