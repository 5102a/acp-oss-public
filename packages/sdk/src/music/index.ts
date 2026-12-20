import * as Music from '@acp/contract/music';
import { PlatformError } from '@acp/contract';
import type { z } from 'zod';
import type { HttpRequestOptions } from '../http-transport.ts';

export { createSongApi } from './songApi.ts';
export type { SongApi } from './songApi.ts';
export { createMusicLibraryApi } from './musicLibraryApi.ts';
export * from './songPackageApi.ts';
export { createNativeAudioReviewApi } from './nativeAudioReviewApi.ts';
export type { NativeAudioReviewApi } from './nativeAudioReviewApi.ts';

/** Music routes use the existing HTTP client's transport and validation. */
export function createMusicApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
  request: <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>,
  responseSchema: <T>(schema: { parse(data: unknown): T }, data: unknown, endpoint: string) => T,
) {
  return {
    bindings(): Promise<Music.MusicWorkbenchBindings> {
      return requestSchema(Music.MusicWorkbenchBindings, 'GET', '/workbench/music/bindings');
    },
    candidates(projectId: string): Promise<Music.MusicWorkbenchCandidates> {
      return requestSchema(Music.MusicWorkbenchCandidates, 'GET', `/workbench/music/${encodeURIComponent(projectId)}/candidates`);
    },
    prepare(projectId: string, input: Music.PrepareMusicCandidateInput): Promise<Music.PreparedMusicCandidate> {
      return requestSchema(Music.PreparedMusicCandidate, 'POST', `/workbench/music/${encodeURIComponent(projectId)}/candidates`, inputSchema(Music.PrepareMusicCandidateInput, input));
    },
    prepareSimple(projectId: string, input: Music.PrepareSimpleMusicCandidateInput): Promise<Music.PreparedSimpleMusicCandidate> {
      return requestSchema(Music.PreparedSimpleMusicCandidate, 'POST', `/workbench/music/${encodeURIComponent(projectId)}/simple-candidates`, inputSchema(Music.PrepareSimpleMusicCandidateInput, input));
    },
    prepareQualification(projectId: string, input: Music.PrepareSimpleMusicCandidateInput): Promise<Music.PreparedSimpleMusicCandidate> {
      return requestSchema(Music.PreparedSimpleMusicCandidate, 'POST', `/workbench/music/${encodeURIComponent(projectId)}/qualification-candidates`, inputSchema(Music.PrepareSimpleMusicCandidateInput, input));
    },
    completeSimple(projectId: string, nodeId: string, input: Music.CompleteSimpleMusicCandidateInput): Promise<Music.SongVersion> {
      return requestSchema(Music.SongVersion, 'POST', `/workbench/music/${encodeURIComponent(projectId)}/simple-candidates/${encodeURIComponent(nodeId)}/version`, inputSchema(Music.CompleteSimpleMusicCandidateInput, input));
    },
    admitNativeComfySource(songId: string, input: z.input<typeof Music.AdmitNativeComfySource>, options?: HttpRequestOptions) {
      return requestSchema(Music.NativeComfySourceAdmission, 'POST', `/songs/${encodeURIComponent(songId)}/native-comfy-source-proof`, inputSchema(Music.AdmitNativeComfySource, input), undefined, options);
    },
    getWorkingVersion(songId: string): Promise<Music.SongWorkingVersion> {
      return requestSchema(Music.SongWorkingVersion, 'GET', `/songs/${encodeURIComponent(songId)}/working-version`);
    },
    setWorkingVersion(songId: string, input: Music.SetSongWorkingVersionInput): Promise<Music.SongWorkingVersion> {
      return requestSchema(Music.SongWorkingVersion, 'POST', `/songs/${encodeURIComponent(songId)}/working-version`, inputSchema(Music.SetSongWorkingVersionInput, input));
    },
    compareVersions(songId: string, input: Music.SongVersionComparisonQuery): Promise<Music.SongVersionComparisonResult> {
      return requestSchema(Music.SongVersionComparisonResult,'POST',`/songs/${encodeURIComponent(songId)}/versions/compare`,inputSchema(Music.SongVersionComparisonQuery,input));
    },
    listen(input: Music.MusicListeningReviewRequest): Promise<Music.MusicListeningReviewResult> {
      return requestSchema(Music.MusicListeningReviewResult,'POST','/music/evaluation/listen',inputSchema(Music.MusicListeningReviewRequest,input));
    },
    alignLyrics(input: Music.MusicLyricsAlignmentRequest): Promise<Music.MusicLyricsAlignmentResponse> {
      return requestSchema(Music.MusicLyricsAlignmentResponse,'POST','/music/evaluation/lyrics-align',inputSchema(Music.MusicLyricsAlignmentRequest,input));
    },
    creativeOmp(input: Music.MusicCreativeOmpRequest): Promise<Music.MusicCreativeOmpResponse> {
      return requestSchema(Music.MusicCreativeOmpResponse,'POST','/music/creative/omp',inputSchema(Music.MusicCreativeOmpRequest,input));
    },
    recordHumanReview(input: Music.RecordMusicHumanReviewInput, credential: string): Promise<Music.MusicHumanReviewResult> {
      if (typeof credential !== 'string' || !credential.trim()) throw new PlatformError('VALIDATION_FAILED', '人工观察缺少运行时鉴权凭据', '使用真实人工身份凭据；请求体不能自报身份。', 403);
      return requestSchema(Music.MusicHumanReviewResult,'POST','/music/evaluation/human-record',inputSchema(Music.RecordMusicHumanReviewInput,input), { Authorization: `Bearer ${credential}` });
    },
    async resolveLyrics(input: Music.ResolveMusicLyricsRequest, credential: string): Promise<Music.ResolveMusicLyricsResponse> {
      if (!credential?.trim()) throw new PlatformError('VALIDATION_FAILED', '歌词裁决缺少运行时人工鉴权凭据', '使用真实人工身份凭据；请求体不能自报身份。', 403);
      const path = '/music/evaluation/lyrics-resolve', body = inputSchema(Music.ResolveMusicLyricsRequest, input);
      const response = await request('POST', path, body, { authorization: `Bearer ${credential}` });
      return responseSchema(Music.ResolveMusicLyricsResponse, response, path);
    },
    prepareStems(input: z.input<typeof Music.PrepareMusicStemsInput>): Promise<Music.PreparedMusicStems> {
      return requestSchema(Music.PreparedMusicStems, 'POST', '/audio/stems/prepare', inputSchema(Music.PrepareMusicStemsInput, input));
    },
    /** POST /music/songs: the Project and the Song with its brief in one call, without rendering (idempotent by key). */
    createSong(input: Music.CreateMusicSongInput): Promise<Music.MusicSongCreated> {
      return requestSchema(Music.MusicSongCreated, 'POST', '/music/songs', inputSchema(Music.CreateMusicSongInput, input));
    },
    /** POST /songs/:song_id/creative-freeze: freeze the reviewed brief + lyrics every render of the song must carry (idempotent by key; revision = previous + 1). */
    freezeCreative(songId: string, input: Music.CreateSongCreativeFreezeInput): Promise<Music.SongCreativeFreeze> {
      return requestSchema(Music.SongCreativeFreeze, 'POST', `/songs/${encodeURIComponent(songId)}/creative-freeze`, inputSchema(Music.CreateSongCreativeFreezeInput, input));
    },
    /** GET /songs/:song_id/creative-freeze: the latest freeze (404 while none). */
    creativeFreeze(songId: string): Promise<Music.SongCreativeFreeze> {
      return requestSchema(Music.SongCreativeFreeze, 'GET', `/songs/${encodeURIComponent(songId)}/creative-freeze`);
    },
    /** GET /songs/:song_id/production: rounds, render cap, handover, coins, local pronunciation checks and the next step. */
    songProduction(songId: string): Promise<Music.SongProductionView> {
      return requestSchema(Music.SongProductionView, 'GET', `/songs/${encodeURIComponent(songId)}/production`);
    },
    requestSongRegeneration(songId: string, input: Music.RequestSongRegenerationInput): Promise<Music.SongProductionView> {
      return requestSchema(Music.SongProductionView, 'POST', `/songs/${encodeURIComponent(songId)}/regenerate`, inputSchema(Music.RequestSongRegenerationInput, input));
    },
    /** GET /music/production[?project_id=]: the production views of one project's songs, or of every song of an active project. */
    production(projectId?: string): Promise<Music.SongProductionListResponse> {
      const query = inputSchema(Music.SongProductionListQuery, projectId === undefined ? {} : { project_id: projectId });
      return requestSchema(Music.SongProductionListResponse, 'GET', `/music/production${query.project_id ? `?project_id=${encodeURIComponent(query.project_id)}` : ''}`);
    },
    /** POST /songs/:song_id/versions/:version_id/pronunciation-check: start (or return) the free local pronunciation check; poll with pronunciationCheck. */
    startPronunciationCheck(songId: string, versionId: string): Promise<Music.SongPronunciationCheck> {
      return requestSchema(Music.SongPronunciationCheck, 'POST', `/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/pronunciation-check`);
    },
    pronunciationCheck(songId: string, versionId: string): Promise<Music.SongPronunciationCheck> {
      return requestSchema(Music.SongPronunciationCheck, 'GET', `/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/pronunciation-check`);
    },
    cloudRenderHistory(site: Music.MusicCloudRenderHistoryQuery['site']): Promise<Music.MusicCloudRenderHistory> {
      const query = inputSchema(Music.MusicCloudRenderHistoryQuery, { site });
      return requestSchema(Music.MusicCloudRenderHistory, 'GET', `/music/cloud/render-history?site=${encodeURIComponent(query.site)}`);
    },
    /** GET /music/pipeline/songs[?project_id=]: one summary per song of the song pipeline page, songs that wait for the user first. */
    pipelineSongs(projectId?: string, options?: HttpRequestOptions): Promise<Music.MusicPipelineSongListResponse> {
      const query = inputSchema(Music.MusicPipelineSongListQuery, projectId === undefined ? {} : { project_id: projectId });
      return requestSchema(Music.MusicPipelineSongListResponse, 'GET', `/music/pipeline/songs${query.project_id ? `?project_id=${encodeURIComponent(query.project_id)}` : ''}`, undefined, undefined, options);
    },
    /** GET /music/pipeline/songs/:song_id: the page's own view of one song (stages, candidate version, acceptances, cover candidates, release choice and authorization). */
    pipelineSong(songId: string, options?: HttpRequestOptions): Promise<Music.MusicPipelineSongDetail> {
      return requestSchema(Music.MusicPipelineSongDetail, 'GET', `/music/pipeline/songs/${encodeURIComponent(songId)}`, undefined, undefined, options);
    },
    /** PUT /music/pipeline/runs/:run_key: a display-only status snapshot for the pipeline page (overwritten in place; identical bodies change nothing). */
    pushPipelineRun(runKey: string, input: z.input<typeof Music.UpsertMusicPipelineRunInput>, options?: HttpRequestOptions): Promise<Music.MusicPipelineRun> {
      return requestSchema(Music.MusicPipelineRun, 'PUT', `/music/pipeline/runs/${encodeURIComponent(runKey)}`, inputSchema(Music.UpsertMusicPipelineRunInput, input), undefined, options);
    },
    /** GET /music/paid-confirmations[?project_id=&batch_id=&state=]: the per-batch paid confirmation cards (read only; the decision is a page button). */
    paidConfirmations(filter: z.input<typeof Music.MusicPaidConfirmationListQuery> = {}, options?: HttpRequestOptions): Promise<Music.MusicPaidConfirmationListResponse> {
      const query = inputSchema(Music.MusicPaidConfirmationListQuery, filter), params = new URLSearchParams();
      for (const field of ['project_id', 'batch_id', 'state'] as const) if (query[field] !== undefined) params.set(field, query[field]);
      return requestSchema(Music.MusicPaidConfirmationListResponse, 'GET', `/music/paid-confirmations${params.size ? `?${params}` : ''}`, undefined, undefined, options);
    },
    /** GET /songs/:song_id/release-authorizations: the user's 「授权发行」 records of the song (read only; the authorization itself is a page button). */
    releaseAuthorizations(songId: string, options?: HttpRequestOptions): Promise<Music.SongReleaseAuthorizationListResponse> {
      return requestSchema(Music.SongReleaseAuthorizationListResponse, 'GET', `/songs/${encodeURIComponent(songId)}/release-authorizations`, undefined, undefined, options);
    },
    /** GET /songs/:song_id/versions/:version_id/release-choices: what the user chose for the release (cover, lyrics alignment decisions); read only. */
    releaseChoices(songId: string, versionId: string, options?: HttpRequestOptions): Promise<Music.SongReleaseChoiceListResponse> {
      return requestSchema(Music.SongReleaseChoiceListResponse, 'GET', `/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/release-choices`, undefined, undefined, options);
    },
  };
}

export type MusicApi = ReturnType<typeof createMusicApi>;
