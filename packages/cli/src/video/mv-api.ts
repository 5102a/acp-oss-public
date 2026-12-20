/** The Runtime calls `acp mv` makes, as a typed subset of the SDK. Production hands the SDK client itself (`HttpCreativePlatformApi`: one transport, one error mapping, every response parsed with its contract);
 * tests hand a fake that implements just these methods. A call that is not on this list does not exist for the mv commands: add the SDK method first, then list it here.
 * Nothing in packages/cli/src/video opens a socket itself (scripts/check-video-raw-http.mjs fails on `fetch(` and on path-string `http.get('/…')` calls). */
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { createSongApi } from '@acp/sdk/music';

type Sdk = HttpCreativePlatformApi;

export interface MvApi extends Pick<Sdk,
  // project graph: node patches, offline gate rehearsal, jobs
  'getGraph' | 'applyGraphPatch' | 'validateGraph' | 'compileGraph' | 'getGraphJob' | 'getGraphJobProviderTasks' | 'listProjectGraphJobs' | 'getGraphCloudQueueLoad' | 'submitGraphJob'
  // server-side paid gate: quote, authorization, caps, submission records
  | 'paidQuote' | 'createPaidAuthorization' | 'listPaidSubmissions' | 'getPaidCaps' | 'getPaidSubmissionPolicy'
  // judge runs
  | 'listProjectNodeRuns' | 'getNodeRun' | 'runGraphNodeSync'
  // projects, workflow documents, materials (upload and download are the SDK's own binary transport)
  | 'getProject' | 'createProject' | 'listWorkflowDocuments' | 'getWorkflowDocument' | 'createWorkflowDocument' | 'getMaterialV2' | 'registerBinaryMaterial' | 'downloadMaterial'
  // native AV maintenance and SyncNet configuration
  | 'reconcileNativeAVLock' | 'reconcileNativeAVCompletedImage' | 'reconcileNativeAVGatewayLost' | 'configureSyncNet'> {
  video: Pick<Sdk['video'], 'mvPipeline' | 'putMvProgress' | 'mvStoryboard' | 'putMvStoryboard' | 'getMvStoryboardEdits' | 'mvSample' | 'registerMvSample' | 'mvClips' | 'registerMvClips' | 'mvDrafts' | 'recordMvDraft'
    | 'attachMV' | 'proposeMV' | 'listMVConfirmations' | 'subtitleFonts' | 'applyMvSubtitleStyle' | 'closeMvRun'>;
  /** The song pipeline page's own state of one song (including the proposed MV: `mv.mv_sha256`, `mv.proposal_digest`). */
  music: Pick<Sdk['music'], 'pipelineSong'>;
  assets: Pick<Sdk['assets'], 'listSingers' | 'listDeletedSingers' | 'getSinger' | 'createSinger' | 'guideSingerAppearance' | 'inferSingerPreferences' | 'generateSingerCandidates'
    | 'registerSingerCandidates' | 'putSingerCard' | 'deleteSinger' | 'restoreSinger'>;
  workflows: Pick<Sdk['workflows'], 'readCloudWorkflow' | 'inlineCapabilities'>;
  tasks: Pick<Sdk['tasks'], 'reconcileCloudGraphJob'>;
  checkReleaseEvaluation?: Sdk['checkReleaseEvaluation'];
  system: Pick<Sdk['system'], 'getHealthz' | 'getMaintenance' | 'enhancePrompt'>;
  autopilot?: Pick<Sdk['autopilot'], 'get'>;
}
/** The standalone song client (`createSongApi`): the song and its versions are read through it. */
export type MvSongs = Pick<ReturnType<typeof createSongApi>, 'get' | 'version'>;
