import { createVideoWorkspaceApi } from './workspace.ts';
import { createWorkbenchCapabilitiesApi } from './workbench-capabilities.ts';
import * as Video from '@acp/contract/video';
import { PlatformError } from '@acp/contract';
import type { z } from 'zod';

/** Video routes reuse the HTTP client's validation and transport. */
export function createVideoApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    ...createVideoWorkspaceApi(requestSchema, inputSchema),
    bindings(): Promise<Video.VideoBindingCatalog> {
      return requestSchema(Video.VideoBindingCatalog, 'GET', '/workbench/videos/bindings', undefined, { 'x-acp-video-modes': 'v1' });
    },

    attempts(projectId: string): Promise<Video.VideoWorkspaceAttempts> {
      return requestSchema(Video.VideoWorkspaceAttempts,'GET',`/workbench/videos/${encodeURIComponent(projectId)}/attempts`);
    },
    prepareRetry(projectId: string, input: Video.PrepareVideoRetryInput): Promise<Video.PreparedVideoCandidate> {
      return requestSchema(Video.PreparedVideoCandidate,'POST',`/workbench/videos/${encodeURIComponent(projectId)}/retry`,inputSchema(Video.PrepareVideoRetryInput,input));
    },
    getMotion(projectId: string): Promise<Video.VideoMotionWorkspace> {
      return requestSchema(Video.VideoMotionWorkspace,'GET',`/workbench/videos/${encodeURIComponent(projectId)}/motion`);
    },
    prepareMotion(projectId: string, input: Video.PrepareVideoMotionInput): Promise<Video.VideoMotionWorkspace> {
      return requestSchema(Video.VideoMotionWorkspace,'POST',`/workbench/videos/${encodeURIComponent(projectId)}/motion`,inputSchema(Video.PrepareVideoMotionInput,input));
    },
    depthBindings(): Promise<Video.DepthMotionBindings> {
      return requestSchema(Video.DepthMotionBindings,'GET','/workbench/videos/motion/cloud-bindings');
    },
    getDepthMotion(projectId: string): Promise<Video.DepthMotionWorkspace> {
      return requestSchema(Video.DepthMotionWorkspace,'GET',`/workbench/videos/${encodeURIComponent(projectId)}/motion/cloud`);
    },
    prepareDepthMotion(projectId: string, input: Video.PrepareDepthMotionInput): Promise<Video.PreparedDepthMotion> {
      return requestSchema(Video.PreparedDepthMotion,'POST',`/workbench/videos/${encodeURIComponent(projectId)}/motion/cloud`,inputSchema(Video.PrepareDepthMotionInput,input));
    },
    getAdvancedOverview(projectId: string): Promise<Video.AdvancedCreationOverview> {
      return requestSchema(Video.AdvancedCreationOverview,'GET',`/projects/${encodeURIComponent(projectId)}/advanced-creation`);
    },
    prepareAdvancedPlan(projectId: string, input: Video.PrepareAdvancedCreationInput): Promise<Video.AdvancedCreationPlan> {
      return requestSchema(Video.AdvancedCreationPlan,'POST',`/projects/${encodeURIComponent(projectId)}/advanced-creation/plans`,inputSchema(Video.PrepareAdvancedCreationInput,input));
    },
    getAdvancedPlan(projectId: string, materialId: string): Promise<Video.AdvancedCreationPlan> {
      return requestSchema(Video.AdvancedCreationPlan,'GET',`/projects/${encodeURIComponent(projectId)}/advanced-creation/plans/${encodeURIComponent(materialId)}`);
    },
    prepareSinging(projectId: string, input: Video.PrepareSingingExecutionInput): Promise<Video.PreparedSingingExecution> {
      return requestSchema(Video.PreparedSingingExecution,'POST',`/projects/${encodeURIComponent(projectId)}/advanced-creation/singing-executions`,inputSchema(Video.PrepareSingingExecutionInput,input));
    },
    prepareReference(projectId: string, input: Video.PrepareReferenceExecutionInput): Promise<Video.PreparedReferenceExecution> {
      return requestSchema(Video.PreparedReferenceExecution,'POST',`/projects/${encodeURIComponent(projectId)}/advanced-creation/reference-executions`,inputSchema(Video.PrepareReferenceExecutionInput,input));
    },
    prepare(projectId: string, input: Video.PrepareVideoCandidateInput): Promise<Video.PreparedVideoCandidate> {
      const { input_mode, ...firstFrame } = inputSchema(Video.PrepareVideoCandidateInput, input);
      return requestSchema(Video.PreparedVideoCandidate, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/candidates`,
        input_mode !== 'first_frame' ? { ...firstFrame, input_mode } : firstFrame, { 'x-acp-video-modes': 'v1' });
    },

    /**
     * Make the final of an approved sample: the sample is generated at ~1MP (768 px short side), so it IS the final. The Runtime re-verifies the stored human approval and adopts the
     * sample's video as the final (same material, `stage: final`, no node, no job, no extra coins). Idempotent per approval; the result is `AdoptedVideoFinal`.
     */
    prepareFinal(projectId: string, input: Video.PrepareVideoFinalInput): Promise<Video.AdoptedVideoFinal> {
      return requestSchema(Video.AdoptedVideoFinal, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/finals`, inputSchema(Video.PrepareVideoFinalInput, input));
    },
    /** Read-only: which creation entries have a ready route right now (the web hides the unavailable ones). */
    ...createWorkbenchCapabilitiesApi(requestSchema),

    timelines(projectId: string): Promise<Video.VideoTimelineList> {
      return requestSchema(Video.VideoTimelineList, 'GET', `/workbench/videos/${encodeURIComponent(projectId)}/timelines`);
    },
    prepareTimeline(projectId: string, input: z.input<typeof Video.PrepareVideoTimelineInput>): Promise<Video.VideoTimelineView> {
      return requestSchema(Video.VideoTimelineView, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/timelines`, inputSchema(Video.PrepareVideoTimelineInput, input));
    },
    getTimeline(projectId: string, timelineId: string): Promise<Video.VideoTimelineView> {
      return requestSchema(Video.VideoTimelineView, 'GET', `/workbench/videos/${encodeURIComponent(projectId)}/timelines/${encodeURIComponent(timelineId)}`);
    },
    exportTimeline(projectId: string, timelineId: string, input: Video.ExportVideoTimelineInput): Promise<Video.VideoTimelineView> {
      return requestSchema(Video.VideoTimelineView, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/timelines/${encodeURIComponent(timelineId)}/exports`, inputSchema(Video.ExportVideoTimelineInput, input));
    },
    /** Read-only: the user's 「确认 MV」 / 「不认可」 decisions on a song's MVs, oldest first. The POST is a Web page button and has no SDK method. */
    listMVConfirmations(songId: string): Promise<Video.SongMVConfirmation[]> {
      return requestSchema(Video.SongMVConfirmationListResponse, "GET", `/songs/${encodeURIComponent(songId)}/mv-confirmations`).then((result) => result.confirmations);
    },
    // ---- full MV pipeline (docs/product-spec.md section 3, 7.2). `aspect` is the path tag: 9x16 (Douyin) or 16x9 (Bilibili). ----
    /** Read-only: both aspects of the song with the seven stages (owner, progress, stall mark, resume command). */
    mvPipeline(songId: string): Promise<Video.MvPipelineView> {
      return requestSchema(Video.MvPipelineView, 'GET', `/songs/${encodeURIComponent(songId)}/mv`);
    },
    /** Ends the aspect's run on the user's instruction (superseded / abandoned, with the user's words; append-only, later work reopens it). An ended run returns the same record. */
    closeMvRun(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.CloseMvRunInput>): Promise<Video.MvAspectView> {
      return requestSchema(Video.MvAspectView, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/closures`, inputSchema(Video.CloseMvRunInput, input));
    },
    /** The agent's heartbeat and phase (best effort). */
    putMvProgress(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.PutMvProgressInput>): Promise<Video.MvAspectView> {
      return requestSchema(Video.MvAspectView, 'PUT', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/progress`, inputSchema(Video.PutMvProgressInput, input));
    },
    /** The newest storyboard of the aspect with the user's confirmation (404 when none). `mv confirm` refuses until this carries a confirmation for the frozen plan. */
    mvStoryboard(songId: string, aspect: Video.MvAspectTag): Promise<Video.MvStoryboardView> {
      return requestSchema(Video.MvStoryboardView, 'GET', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard`);
    },
    putMvStoryboard(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.PutMvStoryboardInput>): Promise<Video.MvStoryboardView> {
      return requestSchema(Video.MvStoryboardView, 'PUT', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard`, inputSchema(Video.PutMvStoryboardInput, input));
    },
    /** The user's 「确认分镜」 (the web page button): 403 HUMAN_ONLY unless the client carries the web credential. */
    confirmMvStoryboard(songId: string, aspect: Video.MvAspectTag, input: Video.CreateMvStoryboardConfirmationInput): Promise<Video.MvStoryboardConfirmation> {
      return requestSchema(Video.MvStoryboardConfirmation, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard-confirmations`, inputSchema(Video.CreateMvStoryboardConfirmationInput, input));
    },
    confirmMvCast(songId: string, aspect: Video.MvAspectTag, input: Video.CreateMvCastConfirmationInput): Promise<Video.MvCastConfirmation> {
      return requestSchema(Video.MvCastConfirmation, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/cast-confirmations`, inputSchema(Video.CreateMvCastConfirmationInput, input));
    },
    /** Read-only: the user's newest per-shot changes of the storyboard on the page (lip-sync toggle, notes; status pending | applied | stale). 404 when the user never edited. The agent replans from the pending ones. */
    getMvStoryboardEdits(songId: string, aspect: Video.MvAspectTag): Promise<Video.MvStoryboardEdits> {
      return requestSchema(Video.MvStoryboardEdits, 'GET', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard-edits`);
    },
    /** The user's per-shot changes of the pushed storyboard (the web page button): 403 HUMAN_ONLY unless the client carries the web credential. An empty list without a note clears them. */
    putMvStoryboardEdits(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.PutMvStoryboardEditsInput>): Promise<Video.MvStoryboardEdits> {
      return requestSchema(Video.MvStoryboardEdits, 'PUT', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/storyboard-edits`, inputSchema(Video.PutMvStoryboardEditsInput, input));
    },
    mvSample(songId: string, aspect: Video.MvAspectTag): Promise<Video.MvSampleView> {
      return requestSchema(Video.MvSampleView, 'GET', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/sample`);
    },
    registerMvSample(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.RegisterMvSampleInput>): Promise<Video.MvSampleView> {
      return requestSchema(Video.MvSampleView, 'PUT', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/sample`, inputSchema(Video.RegisterMvSampleInput, input));
    },
    /** The user's 「确认样片」 / 「不认可样片」 (the web page button; web credential required). */
    confirmMvSample(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.CreateMvSampleConfirmationInput>): Promise<Video.MvSampleConfirmation> {
      return requestSchema(Video.MvSampleConfirmation, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/sample-confirmations`, inputSchema(Video.CreateMvSampleConfirmationInput, input));
    },
    mvClips(songId: string, aspect: Video.MvAspectTag): Promise<Video.MvClipSetView> {
      return requestSchema(Video.MvClipSetView, 'GET', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/clips`);
    },
    registerMvClips(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.RegisterMvClipsInput>): Promise<Video.MvClipSetView> {
      return requestSchema(Video.MvClipSetView, 'PUT', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/clips`, inputSchema(Video.RegisterMvClipsInput, input));
    },
    /** The user's 「勾选短视频」 (the web page button; web credential required). */
    confirmMvClipSelection(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.CreateMvClipSelectionInput>): Promise<Video.MvClipSelection> {
      return requestSchema(Video.MvClipSelection, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/clip-selections`, inputSchema(Video.CreateMvClipSelectionInput, input));
    },
    /** Read-only: the subtitle fonts installed on the Runtime host (the choices for `font_id` of the appearance input). */
    subtitleFonts(): Promise<Video.SubtitleFontListResponse> {
      return requestSchema(Video.SubtitleFontListResponse, 'GET', '/subtitle-styles/fonts');
    },
    /** Re-render the subtitles of the CURRENT sample in a new style (local, no paid call). The Runtime queues it and answers with the pipeline view; refused once the final MV is approved or when `sample_digest` no longer matches. */
    applyMvSubtitleStyle(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.ApplySubtitleAppearanceInput>): Promise<Video.MvPipelineView> {
      return requestSchema(Video.MvPipelineView, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/subtitle-style`, inputSchema(Video.ApplySubtitleAppearanceInput, input));
    },
    mvDrafts(songId: string, aspect: Video.MvAspectTag): Promise<Video.MvDraftListResponse> {
      return requestSchema(Video.MvDraftListResponse, 'GET', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/drafts`);
    },
    recordMvDraft(songId: string, aspect: Video.MvAspectTag, input: z.input<typeof Video.RecordMvDraftInput>): Promise<Video.MvDraft> {
      return requestSchema(Video.MvDraft, 'POST', `/songs/${encodeURIComponent(songId)}/mv/${aspect}/drafts`, inputSchema(Video.RecordMvDraftInput, input));
    },
    attachMV(songId: string, input: z.input<typeof Video.SongMVAttachmentInput>): Promise<Video.SongMVAttachmentResponse> {
      return requestSchema(Video.SongMVAttachmentResponse, 'POST', `/songs/${encodeURIComponent(songId)}/mv-attachments`, inputSchema(Video.SongMVAttachmentInput, input));
    },
    async proposeMV(songId: string, input: z.input<typeof Video.SongMVProposalInput>): Promise<Video.SongMVProposalResponse> {
      const body = inputSchema(Video.SongMVProposalInput, input);
      try { return await requestSchema(Video.SongMVProposalResponse, 'POST', `/songs/${encodeURIComponent(songId)}/mv-proposals`, body); }
      catch (error) {
        if (error instanceof PlatformError && error.httpStatus >= 400 && error.httpStatus < 500) throw error;
        throw new PlatformError('INTERNAL_ERROR', 'MV 提议写入结果未知', '保留原请求与素材SHA，查询原候选；不要自动创建另一提议。', 500);
      }
    },
  };
}

export type VideoApi = ReturnType<typeof createVideoApi>;
