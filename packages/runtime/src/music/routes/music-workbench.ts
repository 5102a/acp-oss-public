import type { FastifyInstance } from 'fastify';
import { MusicWorkbenchBindings, MusicWorkbenchCandidates, PrepareMusicCandidateInput, PreparedMusicCandidate, SongVersionComparisonQuery, SongVersionComparisonResult,
  PrepareSimpleMusicCandidateInput, PreparedSimpleMusicCandidate, CompleteSimpleMusicCandidateInput, SongVersion } from '@acp/contract';
import type { MusicWorkspaceService } from '../../workbench/music-workspace-service.ts';
import type { SongVersionComparisonService } from '../song-version-comparison-service.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';

/** `onVersionRegistered` runs after a native candidate version is registered (best effort, never changes the answer): the Runtime starts the free local pronunciation check there. */
export function registerMusicWorkbenchRoutes(app: FastifyInstance, music: MusicWorkspaceService, onVersionRegistered?: (version: SongVersion) => void) {
  app.get('/workbench/music/bindings', async () => responseContract(MusicWorkbenchBindings, await music.catalog()));
  app.get<{ Params: { project_id: string } }>('/workbench/music/:project_id/candidates', async req => responseContract(MusicWorkbenchCandidates, music.list(req.params.project_id)));
  app.post<{ Params: { project_id: string } }>('/workbench/music/:project_id/candidates', async req => responseContract(PreparedMusicCandidate,
    await music.prepare(req.params.project_id, coerce(PrepareMusicCandidateInput, parseBody(req.body)))));
  app.post<{ Params: { project_id: string } }>('/workbench/music/:project_id/simple-candidates', async req => responseContract(PreparedSimpleMusicCandidate,
    await music.prepareSimple(req.params.project_id, coerce(PrepareSimpleMusicCandidateInput, parseBody(req.body)))));
  app.post<{ Params: { project_id: string } }>('/workbench/music/:project_id/qualification-candidates', async req => responseContract(PreparedSimpleMusicCandidate,
    await music.prepareQualification(req.params.project_id, coerce(PrepareSimpleMusicCandidateInput, parseBody(req.body)))));
  app.post<{ Params: { project_id: string; node_id: string } }>('/workbench/music/:project_id/simple-candidates/:node_id/version', async req => {
    const version = await music.completeSimple(req.params.project_id, req.params.node_id, coerce(CompleteSimpleMusicCandidateInput, parseBody(req.body)));
    try { onVersionRegistered?.(version); } catch (error) { console.error('[runtime] after-registration hook failed', error instanceof Error ? error.message : String(error)); }
    return responseContract(SongVersion, version);
  });
}

export function registerSongVersionComparisonRoutes(app: FastifyInstance, comparisons: SongVersionComparisonService) {
  app.post<{ Params: { song_id: string } }>('/songs/:song_id/versions/compare', async req => responseContract(SongVersionComparisonResult,
    comparisons.compare(req.params.song_id, coerce(SongVersionComparisonQuery, parseBody(req.body)))));
}
