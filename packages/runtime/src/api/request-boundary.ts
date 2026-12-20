import type { FastifyInstance } from "fastify";
import { ScreenwritingReadInput } from "@acp/contract/system";
import { ReleaseListQuery,AttentionListQuery, AssetCatalogQuery, CanonicalGraphPreviewQuery, DistributionHealthQuery, DistributionRunsQuery, EventSinceQuery, EventStreamQuery, HttpEmptyInput, HttpPathParams, ListMaterialsV2Query, MaterialLibraryQuery, ProjectFilterQuery,
  RegisterBinaryMaterialQuery, SubjectListQuery, WorkflowCatalogQuery, WorkflowLibraryRevisionQuery } from "@acp/contract";
import { SongHumanAcceptanceCheckQuery, SongVersionFreshObservationQuery } from "@acp/contract";
import { MusicCloudRenderHistoryQuery, MusicPaidConfirmationListQuery, MusicPipelineSongListQuery } from "@acp/contract";
import { PaidCapsQuery, PaidSubmissionListQuery, SongProductionListQuery } from "@acp/contract";
import { SopReworkStateQuery, SopCheckpointStateQuery, SopQualityReportQuery, SopAcceptanceStandardQuery } from "@acp/contract";
import { coerce, parseBody } from "./validation.ts";
import {MusicLibraryMediaQuery,MusicLibraryViewQuery} from '@acp/contract/music';
import { ExecutionProgressQuery, WorkbenchTaskListQuery, WorkbenchTaskDetailQuery, GraphJobListQuery } from '@acp/contract';
import { SubtitlePreviewQuery, SubtitlePositionPreviewQuery } from '@acp/contract/video';
import { DriveLeaseListQuery, OperationRunListQuery, RunningHubUsageQuery } from '@acp/contract';
import { StylePresetExampleQuery, StylePresetGetQuery, StylePresetListQuery, StyleStackListQuery } from '@acp/contract';
import { MediaInfoQuery, InlineCapabilityQuery } from '@acp/contract';
import { AutopilotEventsQuery, AutopilotListQuery } from '@acp/contract/autopilot';

// This is the explicit HTTP query manifest. Adding a query-capable route requires
// adding its public schema here; unmatched routes accept an empty query only.
type QueryContract = { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> } } };
export const HTTP_QUERY_CONTRACTS: Readonly<Record<string, QueryContract>> = {
  "GET /screenwriting/:id/document": ScreenwritingReadInput,
  "GET /subtitle-styles/preview": SubtitlePreviewQuery,
  "GET /subtitle-styles/position-preview": SubtitlePositionPreviewQuery,
  "GET /projects/:id/graph/jobs": GraphJobListQuery,
  "GET /workbench/execution-progress": ExecutionProgressQuery,
  "GET /workbench/tasks": WorkbenchTaskListQuery,
  "GET /workbench/tasks/:source_kind/:source_id": WorkbenchTaskDetailQuery,
  "GET /music-library/view":MusicLibraryViewQuery,
  "GET /music-library/songs/:song_id/media/:role":MusicLibraryMediaQuery,
  "GET /music/pipeline/songs": MusicPipelineSongListQuery,
  "GET /music/production": SongProductionListQuery,
  "GET /music/cloud/render-history": MusicCloudRenderHistoryQuery,
  "GET /music/paid-confirmations": MusicPaidConfirmationListQuery,
  "GET /paid-submissions": PaidSubmissionListQuery,
  "GET /paid-caps": PaidCapsQuery,
  "GET /leases": DriveLeaseListQuery,
  "GET /operation-runs": OperationRunListQuery,
  "GET /autopilot/productions": AutopilotListQuery,
  "GET /autopilot/productions/:id/events": AutopilotEventsQuery,
  "GET /runninghub/usage": RunningHubUsageQuery,
  "GET /distribution/channels/health": DistributionHealthQuery,
  "GET /distribution/runs": DistributionRunsQuery,
  "GET /release-evaluations":ReleaseListQuery,
  "GET /distribution/attention/evaluations": AttentionListQuery,
  "GET /workitems": ProjectFilterQuery,
  "GET /workitems/:id/events": EventSinceQuery,
  "GET /events/:handle": EventSinceQuery,
  "GET /events/stream": EventStreamQuery,
  "GET /graph/jobs/:jobId/events": EventSinceQuery,
  "GET /subjects": SubjectListQuery,
  "GET /api/subjects": SubjectListQuery,
  "GET /subjects/deleted": SubjectListQuery,
  "GET /api/subjects/deleted": SubjectListQuery,
  "GET /workflows": WorkflowCatalogQuery,
  "GET /workflows/inline-capabilities": InlineCapabilityQuery,
  "GET /api/workflows": WorkflowCatalogQuery,
  "GET /projects/:id/workflows/:wid": WorkflowLibraryRevisionQuery,
  "GET /projects/:id/canvas-workflow": WorkflowLibraryRevisionQuery,
  "GET /projects/:id/graph/canonical/preview": CanonicalGraphPreviewQuery,
  "POST /materials/register-binary": RegisterBinaryMaterialQuery,
  "GET /materials-v2": ListMaterialsV2Query,
  "GET /materials-v2/media-info": MediaInfoQuery,
  "GET /material-library": MaterialLibraryQuery,
  "GET /material-library/catalog": AssetCatalogQuery,
  "GET /material-library/packs": MaterialLibraryQuery,
  "GET /material-library/gallery": MaterialLibraryQuery,
  "GET /style-presets": StylePresetListQuery,
  "GET /style-presets/examples": StylePresetExampleQuery,
  "GET /style-presets/:id": StylePresetGetQuery,
  "GET /style-stacks": StyleStackListQuery,
  "GET /song-version-imports/:import_id/observations": SongVersionFreshObservationQuery,
  "GET /songs/:song_id/finalization/human-acceptance-check": SongHumanAcceptanceCheckQuery,
  "GET /projects/:projectId/sop-runs/:runId/rework-state": SopReworkStateQuery,
  "GET /projects/:projectId/sop-runs/:runId/acceptance-standard": SopAcceptanceStandardQuery,
  "GET /projects/:projectId/sop-runs/:runId/checkpoint-state": SopCheckpointStateQuery,
  "GET /projects/:projectId/sop-runs/:runId/quality-report": SopQualityReportQuery,
};

export const HTTP_EMPTY_COMMANDS = new Set([
  'POST /release-evaluations/:id/prepare',
  'POST /runtime/llm/test',
  "POST /asset-generations/:id/restore",
  "POST /style-presets/:id/disable", "POST /style-presets/:id/enable", "POST /style-presets/:id/archive", "POST /style-presets/:id/restore",
  "POST /projects/:id/archive", "POST /projects/:id/trash", "POST /projects/:id/restore", "POST /projects/:id/purge", "POST /skills/:id/restore-default",
  "POST /baseline-proposals/:id/accept", "POST /baseline-proposals/:id/reject",
  "POST /workitems/:id/cancel", "POST /workitems/:id/reconcile", "POST /graph/jobs/:jobId/cancel",
  "POST /cancel/:handle", "POST /reconcile", "POST /projects/:id/graph/validate",
  "POST /projects/:id/graph/nodes/:nodeId/delivery/preflight", "POST /projects/:id/graph/nodes/:nodeId/director-proposals/preview",
  "POST /materials/uploads/:id/complete",
  "POST /songs/:song_id/versions/:version_id/pronunciation-check",
  "POST /autopilot/productions/:id/drive",
]);

export function requestBoundaryPolicy(method: string, url: string): { query: QueryContract; empty_body: boolean } {
  const normalizedMethod = method === "HEAD" ? "GET" : method;
  const key = `${normalizedMethod} ${url}`;
  return { query: HTTP_QUERY_CONTRACTS[key] ?? HttpEmptyInput,
    empty_body: ["GET", "DELETE"].includes(normalizedMethod) || HTTP_EMPTY_COMMANDS.has(key) };
}

export function registerRequestBoundary(app: FastifyInstance): void {
  app.addHook("preValidation", async (req) => {
    coerce(HttpPathParams, (req.params ?? {}) as Record<string, unknown>);
    const policy = requestBoundaryPolicy(req.method, req.routeOptions.url ?? req.url.split("?")[0]!);
    coerce(policy.query, (req.query ?? {}) as Record<string, unknown>);
    if (policy.empty_body) coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body));
  });
}
