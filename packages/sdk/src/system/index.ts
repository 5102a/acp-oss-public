import { createLlmSettingsApi } from './llm.ts';
import { createPromptsApi } from './prompts.ts';
import { createCapabilitiesReadApi } from './capabilities.ts';
import * as Contract from '@acp/contract';
import type { HttpRequestOptions } from '../http-transport.ts';
import { createRunningHubReadApi } from './runninghub-read.ts';

export function createSystemApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions) => Promise<T>,
) {
  return {
    ...createPromptsApi(requestSchema),

    enhancePrompt(projectId: string, input: Contract.EnhancePromptInput): Promise<Contract.PromptEnhancement> {
      return requestSchema(Contract.PromptEnhancement, 'POST', `/projects/${encodeURIComponent(projectId)}/prompt-enhancements`, Contract.EnhancePromptInput.parse(input));
    },
    savePromptAsset(projectId: string, enhancementId: string, input: Contract.SavePromptAssetInput): Promise<Contract.MaterialDescriptor> {
      return requestSchema(Contract.MaterialDescriptor, 'POST', `/projects/${encodeURIComponent(projectId)}/prompt-enhancements/${encodeURIComponent(enhancementId)}/asset`, Contract.SavePromptAssetInput.parse(input));
    },
    getPromptEnhancement(projectId: string, enhancementId: string): Promise<Contract.PromptEnhancementRecord> {
      return requestSchema(Contract.PromptEnhancementRecord, 'GET', `/projects/${encodeURIComponent(projectId)}/prompt-enhancements/${encodeURIComponent(enhancementId)}`);
    },
    /** GET /healthz: is an ACP Runtime answering (and with which instance role). Fields a newer Runtime adds are kept, not refused: a restart probe must still see the Runtime come back. */
    getHealthz(options?: HttpRequestOptions): Promise<Contract.HealthzResponse> {
      return requestSchema(Contract.HealthzResponse.passthrough(), 'GET', '/healthz', undefined, undefined, options);
    },
    /** GET /runtime/maintenance: drain state (and purpose) plus what is still in flight; `restart_safe` says whether a restart would lose nothing. */
    getMaintenance(options?: HttpRequestOptions): Promise<Contract.RuntimeMaintenanceStatus> {
      return requestSchema(Contract.RuntimeMaintenanceStatus, 'GET', '/runtime/maintenance', undefined, undefined, options);
    },
    /** POST /runtime/maintenance: drain (new work is refused) or resume. Loopback callers only; the Runtime answers the new status. */
    setMaintenance(input: Contract.RuntimeMaintenanceRequest, options?: HttpRequestOptions): Promise<Contract.RuntimeMaintenanceStatus> {
      return requestSchema(Contract.RuntimeMaintenanceStatus, 'POST', '/runtime/maintenance', input, undefined, options);
    },
    ...createLlmSettingsApi(requestSchema),
    async getBackendsHealth(): Promise<Contract.BackendsHealth> {
      return requestSchema(Contract.BackendsHealthResponse, "GET", "/health/backends");
    },
    ...createRunningHubReadApi(requestSchema),
    /** Drive leases (Contract.AcquireDriveLeaseResult): `acquired:false` is a normal answer naming the live holder, not an error. A Runtime without the route answers 404. */
    acquireLease(input: Contract.AcquireDriveLeaseInput): Promise<Contract.AcquireDriveLeaseResult> {
      return requestSchema(Contract.AcquireDriveLeaseResult, 'POST', '/leases', Contract.AcquireDriveLeaseInput.parse(input));
    },
    heartbeatLease(leaseId: string, input: Contract.HeartbeatDriveLeaseInput = {}): Promise<Contract.DriveLease> {
      return requestSchema(Contract.DriveLease, 'POST', `/leases/${encodeURIComponent(leaseId)}/heartbeat`, Contract.HeartbeatDriveLeaseInput.parse(input));
    },
    releaseLease(leaseId: string): Promise<Contract.ReleaseDriveLeaseResult> {
      return requestSchema(Contract.ReleaseDriveLeaseResult, 'DELETE', `/leases/${encodeURIComponent(leaseId)}`);
    },
    listLeases(query: Contract.DriveLeaseListQuery = {}): Promise<Contract.DriveLeaseListResponse> {
      const parsed = Contract.DriveLeaseListQuery.parse(query), params = new URLSearchParams();
      if (parsed.scope) params.set('scope', parsed.scope);
      if (parsed.state) params.set('state', parsed.state);
      return requestSchema(Contract.DriveLeaseListResponse, 'GET', `/leases${params.size ? `?${params}` : ''}`);
    },
    /**
     * Operation runs (Contract.OperationRun): which long `acp` operation is running, or how it ended. The CLI records every `mode: job` command with start / heartbeat / finish; any caller may read.
     * `run_id` chosen by the caller makes start idempotent. A Runtime without the routes answers 404 (no recording, nothing else is affected).
     */
    startOperationRun(input: Contract.StartOperationRunInput): Promise<Contract.OperationRun> {
      return requestSchema(Contract.OperationRun, 'POST', '/operation-runs', Contract.StartOperationRunInput.parse(input));
    },
    heartbeatOperationRun(runId: string, input: Contract.HeartbeatOperationRunInput = {}): Promise<Contract.OperationRun> {
      return requestSchema(Contract.OperationRun, 'POST', `/operation-runs/${encodeURIComponent(runId)}/heartbeat`, Contract.HeartbeatOperationRunInput.parse(input));
    },
    finishOperationRun(runId: string, input: Contract.FinishOperationRunInput): Promise<Contract.OperationRun> {
      return requestSchema(Contract.OperationRun, 'POST', `/operation-runs/${encodeURIComponent(runId)}/finish`, Contract.FinishOperationRunInput.parse(input));
    },
    getOperationRun(runId: string): Promise<Contract.OperationRun> {
      return requestSchema(Contract.OperationRun, 'GET', `/operation-runs/${encodeURIComponent(runId)}`);
    },
    listOperationRuns(query: Contract.OperationRunListQuery = {}): Promise<Contract.OperationRunListResponse> {
      const parsed = Contract.OperationRunListQuery.parse(query), params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed)) if (value !== undefined) params.set(key, String(value));
      return requestSchema(Contract.OperationRunListResponse, 'GET', `/operation-runs${params.size ? `?${params}` : ''}`);
    },
    getBuildInfo(): Promise<Contract.BuildFingerprint> {
      return requestSchema(Contract.BuildFingerprint, 'GET', '/runtime/build-info');
    },
    getOperationCatalog() {
      return requestSchema(Contract.RuntimeOperationCatalog, 'GET', '/runtime/operations');
    },
    ...createCapabilitiesReadApi(requestSchema),
  };
}

export type SystemApi = ReturnType<typeof createSystemApi>;
