import * as Workflows from '@acp/contract/workflows';
import * as Contract from '@acp/contract';
import type { z } from 'zod';

/** Workflow and canvas requests use the existing HTTP client's transport. */
export function createWorkflowsApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    registerPublicWorkflow(input: Workflows.RegisterPublicWorkflowInput): Promise<Workflows.RegisteredPublicWorkflow> {
      return requestSchema(Workflows.RegisteredPublicWorkflow, 'POST', '/workflows/register-public', inputSchema(Workflows.RegisterPublicWorkflowInput, input));
    },
    buildPublicWorkflowBinding(input: z.input<typeof Workflows.BuildPublicWorkflowBindingInput>): Promise<Workflows.PublicWorkflowBindingPreview> {
      return requestSchema(Workflows.PublicWorkflowBindingPreview, 'POST', '/workflows/build-binding', inputSchema(Workflows.BuildPublicWorkflowBindingInput, input));
    },
    cloneInlineBinding(input: z.input<typeof Workflows.InlineBindingInput>): Promise<Workflows.InlineBindingPreview> {
      return requestSchema(Workflows.InlineBindingPreview, 'POST', '/workflows/inline-bindings', inputSchema(Workflows.InlineBindingInput, input));
    },
    /** Where each platform capability that runs its canonical graph inline (region edit, MV shot, singing, SOP stage) stands on each site. Read-only. */
    inlineCapabilities(filters: z.input<typeof Workflows.InlineCapabilityQuery> = {}): Promise<Workflows.InlineCapabilityCatalog> {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(inputSchema(Workflows.InlineCapabilityQuery, filters))) if (value) query.set(key, String(value));
      return requestSchema(Workflows.InlineCapabilityCatalog, 'GET', `/workflows/inline-capabilities${query.size ? `?${query}` : ''}`);
    },
    readCloudWorkflow(input: Workflows.CloudWorkflowReadbackInput): Promise<Workflows.CloudWorkflowReadback> {
      return requestSchema(Workflows.CloudWorkflowReadback, 'POST', '/workflows/cloud-readback', inputSchema(Workflows.CloudWorkflowReadbackInput, input));
    },
    getWorkflows(filters: z.input<typeof Workflows.WorkflowCatalogQuery> = {}): Promise<Workflows.WorkflowsResponse> {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(inputSchema(Workflows.WorkflowCatalogQuery, filters))) if (value) query.set(key, value);
      return requestSchema(Workflows.WorkflowsResponse, "GET", `/workflows${query.size ? `?${query}` : ""}`);
    },
    previewWorkflowExecution(workflowId: string, context: z.input<typeof Workflows.WorkflowExecutionContext> = {}): Promise<Workflows.WorkflowExecutionResult> {
      return requestSchema(Workflows.WorkflowExecutionResult, "POST", `/capabilities/workflows/${encodeURIComponent(workflowId)}/execution-options`, inputSchema(Workflows.WorkflowExecutionContext, context));
    },
    findWorkflowLibrarySources(input: Workflows.WorkflowLibrarySourcesInput): Promise<Workflows.WorkflowLibrarySources> {
      return requestSchema(Workflows.WorkflowLibrarySources, "POST", "/workflows/library-sources", inputSchema(Workflows.WorkflowLibrarySourcesInput, input));
    },
    importLibraryWorkflow(projectId: string, input: Workflows.ImportLibraryWorkflowInput): Promise<Workflows.ImportLibraryWorkflowResult> {
      return requestSchema(Workflows.ImportLibraryWorkflowResult, "POST", `/projects/${encodeURIComponent(projectId)}/workflows/import-library`, inputSchema(Workflows.ImportLibraryWorkflowInput, input));
    },
    getCanvasDoc(projectId: string): Promise<Workflows.CanvasViewReadResult> {
      return requestSchema(Workflows.CanvasViewReadResult, "GET", `/projects/${encodeURIComponent(projectId)}/graph/canvas`);
    },
    saveCanvasDoc(projectId: string, input: Workflows.CanvasViewWriteInput): Promise<Workflows.CanvasViewSaveResult> {
      return requestSchema(Workflows.CanvasViewSaveResult, "PUT", `/projects/${encodeURIComponent(projectId)}/graph/canvas`, inputSchema(Workflows.CanvasViewWriteInput, input));
    },
    saveCanvasPositions(projectId: string, positions: NonNullable<Workflows.CanvasViewWriteInput["positions"]>, expectedViewRevision?: number): Promise<Workflows.CanvasViewPositionsSaveResult> {
      return requestSchema(Workflows.CanvasViewPositionsSaveResult, "POST", `/projects/${encodeURIComponent(projectId)}/graph/canvas`, {
        positions, expected_view_revision: expectedViewRevision,
      });
    },
    getCanvasWorkflow(projectId: string, revision?: number): Promise<Workflows.CanvasWorkflowReadResult> {
      const suffix = revision === undefined ? "" : `?revision=${encodeURIComponent(String(revision))}`;
      return requestSchema(Workflows.CanvasWorkflowReadResult, "GET", `/projects/${encodeURIComponent(projectId)}/canvas-workflow${suffix}`);
    },
    saveCanvasWorkflow(projectId: string, input: Workflows.CanvasWorkflowWriteInput): Promise<Workflows.CanvasWorkflowSaveResult> {
      return requestSchema(Workflows.CanvasWorkflowSaveResult, "PUT", `/projects/${encodeURIComponent(projectId)}/canvas-workflow`, inputSchema(Workflows.CanvasWorkflowWriteInput, input));
    },
    previewLegacyMigration(projectId: string) {
      return requestSchema(Contract.LegacyGraphMigrationPreviewResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/migration/preview`);
    },
    migrationCloneStatus(projectId: string) {
      return requestSchema(Contract.LegacyGraphMigrationStatusResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/migration/status`);
    },
    applyLegacyMigrationCopy(projectId: string, input: z.input<typeof Contract.LegacyGraphMigrationCopyInput>) {
      return requestSchema(Contract.LegacyGraphMigrationCopyResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/migration/copy`, inputSchema(Contract.LegacyGraphMigrationCopyInput, input));
    },
    rollbackLegacyMigrationCopy(projectId: string, input: z.input<typeof Contract.LegacyGraphMigrationRollbackInput>) {
      return requestSchema(Contract.LegacyGraphMigrationRollbackResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/migration/rollback`, inputSchema(Contract.LegacyGraphMigrationRollbackInput, input));
    },
    async previewCanonicalMigration(projectId: string, mapping: Contract.CanonicalBackendLocations = {}): Promise<Contract.CanonicalMigrationPreviewResponse> {
      const query = new URLSearchParams();
      if (mapping.local) query.set("local_backend", mapping.local);
      if (mapping.cloud) query.set("cloud_backend", mapping.cloud);
      const suffix = query.size ? `?${query}` : "";
      return requestSchema(Contract.CanonicalMigrationPreviewResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/canonical/preview${suffix}`);
    },
    async copyCanonicalMigration(projectId: string, input: Contract.CanonicalMigrationCopyInput): Promise<Contract.CanonicalMigrationCopyResult> {
      return requestSchema(Contract.CanonicalMigrationCopyResult, "POST", `/projects/${encodeURIComponent(projectId)}/graph/canonical/copy`, inputSchema(Contract.CanonicalMigrationCopyInput, input));
    },
  };
}

export type WorkflowsApi = ReturnType<typeof createWorkflowsApi>;
