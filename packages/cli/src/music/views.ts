/** Read-only views of the song pipeline page and the human records: `acp music-eval pipeline-status | paid-confirmations | acceptances | cover-choice |
 * release-authorizations | listening-report | lyrics-report`. Every view wraps existing read methods of the SDK and writes nothing: the decisions
 * themselves (acceptance, finalization, release authorization, release choice) stay page buttons. A route that does not exist is not invented:
 * the cover choice is read from the pipeline song detail (release_choice.cover and cover_candidates) or from the release choices of the version.
 * The `routes` of a view name the GET routes the SDK methods call (display only: the request itself is the SDK's). */
import { PlatformError } from '@acp/contract';
import type { MusicEvalView } from '@acp/contract/music';
import type { MusicApi, NativeAudioReviewApi, SongApi } from '@acp/sdk/music';

import { MusicEvalView as MusicEvalViewSchema } from '@acp/contract/music';


/** The read methods of the views: a typed subset of the SDK client (tests pass fakes of just these). */
export interface ViewApi {
  music: Pick<MusicApi, 'pipelineSongs' | 'pipelineSong' | 'paidConfirmations' | 'releaseAuthorizations' | 'releaseChoices'>;
  songs: Pick<SongApi, 'get' | 'listHumanAcceptances' | 'lyricsReports'>;
  nativeAudioReviews: Pick<NativeAudioReviewApi, 'list'>;
}
export type ViewFlags = Record<string, string | boolean>;
const enc = encodeURIComponent;

const text = (flags: ViewFlags, name: string): string | undefined => { const v = flags[name]; return typeof v === 'string' && v ? v : undefined; };
const need = (flags: ViewFlags, name: string, view: string): string => {
  const v = text(flags, name);
  if (v === undefined) throw new PlatformError('VALIDATION_FAILED', `${view} 需要 --${name}`, `acp help music-eval ${view}`, 422);
  return v;
};
const wrap = (view: MusicEvalView['view'], songId: string | null, versionId: string | null, routes: string[], data: unknown): MusicEvalView =>
  MusicEvalViewSchema.parse({ schema: 'music-eval-view-v1', view, song_id: songId, version_id: versionId, routes, data, read_only: true });

const CONNECTION_FAILURE = /ECONNREFUSED|fetch failed|UND_ERR_\w+|ETIMEDOUT|ECONNRESET|aborted due to timeout/;
/** A failed connection (the Runtime is down or too slow) is ADAPTER_UNAVAILABLE (exit 6); anything else stays what it was. */
export function connectionError(e: unknown, what: string): unknown {
  for (let cause: any = e, depth = 0; cause !== undefined && cause !== null && depth < 5; cause = cause.cause, depth++) {
    if ((typeof cause.code === 'string' && CONNECTION_FAILURE.test(cause.code)) || cause.name === 'TimeoutError' || (cause instanceof Error && CONNECTION_FAILURE.test(cause.message)))
      return new PlatformError('ADAPTER_UNAVAILABLE', `${what}：Runtime 不可达（${String((e as Error)?.message ?? e).slice(0, 120)}）`, '检查 Runtime 是否在运行、--base-url；Runtime 进程不在线时用 acp service runtime-start 拉起（已在线时它什么都不做），恢复后重跑。', 503);
  }
  return e;
}

/** pipeline-status [--song S [--project P]]: GET /music/pipeline/songs[/:song_id]. */
async function pipelineStatus(flags: ViewFlags, api: ViewApi) {
  const song = text(flags, 'song'), project = text(flags, 'project');
  if (song !== undefined && project !== undefined) throw new PlatformError('VALIDATION_FAILED', '--project 只用于列表（不给 --song 时）', '单首歌用 --song <song_id>。', 422);
  if (song !== undefined) { const route = `/music/pipeline/songs/${enc(song)}`; return wrap('pipeline-status', song, null, [`GET ${route}`], await api.music.pipelineSong(song)); }
  const route = `/music/pipeline/songs${project !== undefined ? `?project_id=${enc(project)}` : ''}`;
  return wrap('pipeline-status', null, null, [`GET ${route}`], await api.music.pipelineSongs(project));
}

/** paid-confirmations [--song S] [--project P] [--batch B] [--state X]: GET /music/paid-confirmations. --song keeps the cards that name that song. */
async function paidConfirmations(flags: ViewFlags, api: ViewApi) {
  const query = new URLSearchParams(), filter: Record<string, string> = {};
  for (const [flag, field] of [['project', 'project_id'], ['batch', 'batch_id'], ['state', 'state']] as const) { const v = text(flags, flag); if (v !== undefined) { query.set(field, v); filter[field] = v; } }
  const route = `/music/paid-confirmations${query.size ? `?${query}` : ''}`, song = text(flags, 'song');
  const data: any = await api.music.paidConfirmations(filter);
  if (song === undefined) return wrap('paid-confirmations', null, null, [`GET ${route}`], data);
  const confirmations = (data?.confirmations ?? []).filter((c: any) => (c?.items ?? []).some((item: any) => item?.song_id === song));
  return wrap('paid-confirmations', song, null, [`GET ${route}`], { confirmations });
}

/** The candidate version of a song, read from its pipeline detail (the page's own idea of which version is being listened to). */
async function candidateVersion(song: string, api: ViewApi, routes: string[]): Promise<{ version: string | null; detail: any }> {
  const route = `/music/pipeline/songs/${enc(song)}`;
  const detail: any = await api.music.pipelineSong(song);
  routes.push(`GET ${route}`);
  return { version: typeof detail?.candidate?.version_id === 'string' ? detail.candidate.version_id : null, detail };
}

/** acceptances --song S [--version V]: the user's acceptances (GET .../human-acceptances) with the song's finalization (GET /songs/:id). */
async function acceptances(flags: ViewFlags, api: ViewApi) {
  const song = need(flags, 'song', 'acceptances'), routes: string[] = [];
  let version: string | null = text(flags, 'version') ?? null, detail: any = null;
  if (version === null) ({ version, detail } = await candidateVersion(song, api, routes));
  const songRoute = `/songs/${enc(song)}`, songRecord: any = await api.songs.get(song);
  routes.push(`GET ${songRoute}`);
  if (version === null) return wrap('acceptances', song, null, routes, { acceptances: [], finalization: songRecord?.finalization ?? null, finalized_version_id: songRecord?.finalized_version_id ?? null,
    selected_version_id: songRecord?.selected_version_id ?? null, note: '这首歌还没有候选版本，没有认可记录' });
  const route = `/songs/${enc(song)}/versions/${enc(version)}/human-acceptances`, list: any = await api.songs.listHumanAcceptances(song, version);
  routes.push(`GET ${route}`);
  return wrap('acceptances', song, version, routes, { acceptances: list?.acceptances ?? [], finalization: songRecord?.finalization ?? null,
    finalized_version_id: songRecord?.finalized_version_id ?? null, selected_version_id: songRecord?.selected_version_id ?? null, ...(detail ? { finalize_request: detail.finalize_request ?? null } : {}) });
}

/** cover-choice --song S [--version V]: the cover the user picked, from the release choices of the version (GET .../release-choices), with the candidates it
 * was picked from (the pipeline detail's cover_candidates). There is no dedicated cover route. */
async function coverChoice(flags: ViewFlags, api: ViewApi) {
  const song = need(flags, 'song', 'cover-choice'), routes: string[] = [];
  const { version: candidate, detail } = await candidateVersion(song, api, routes);
  const version = text(flags, 'version') ?? candidate;
  let choices: any[] = [];
  if (version !== null) {
    const route = `/songs/${enc(song)}/versions/${enc(version)}/release-choices`;
    choices = (await api.music.releaseChoices(song, version)).choices;
    routes.push(`GET ${route}`);
  }
  const latest = choices.filter(c => c?.cover).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).at(-1) ?? null;
  return wrap('cover-choice', song, version, routes, { cover: latest?.cover ?? null, choice_id: latest?.choice_id ?? null, chosen_at: latest?.created_at ?? null,
    candidate: latest?.candidate ?? detail?.candidate ?? null, cover_candidates: detail?.cover_candidates ?? null,
    note: latest ? null : '用户还没有在页面「保存发行选择」选定封面' });
}

/** release-authorizations --song S [--version V]: GET /songs/:id/release-authorizations plus the release choices (GET .../release-choices). */
async function releaseAuthorizations(flags: ViewFlags, api: ViewApi) {
  const song = need(flags, 'song', 'release-authorizations'), routes: string[] = [];
  const authRoute = `/songs/${enc(song)}/release-authorizations`, auth = await api.music.releaseAuthorizations(song);
  routes.push(`GET ${authRoute}`);
  let version = text(flags, 'version');
  if (version === undefined) version = (await candidateVersion(song, api, routes)).version ?? undefined;
  let choices: unknown[] = [];
  if (version !== undefined) {
    const route = `/songs/${enc(song)}/versions/${enc(version)}/release-choices`;
    choices = (await api.music.releaseChoices(song, version)).choices;
    routes.push(`GET ${route}`);
  }
  return wrap('release-authorizations', song, version ?? null, routes, { authorizations: auth.authorizations, release_choices: choices });
}

/** The version a report view reads: --version, else the candidate version of the song's pipeline detail. */
async function reportVersion(flags: ViewFlags, api: ViewApi, view: string, routes: string[]): Promise<{ song: string; version: string }> {
  const song = need(flags, 'song', view), explicit = text(flags, 'version');
  if (explicit !== undefined) return { song, version: explicit };
  const version = (await candidateVersion(song, api, routes)).version;
  if (version === null) throw new PlatformError('VALIDATION_FAILED', `${view}：这首歌还没有候选版本`, `用 --version <version_id> 指定版本（acp songs versions ${song}）。`, 422);
  return { song, version };
}

/** listening-report --song S [--version V]: GET .../native-audio-reviews (the Runtime's own model listening reviews). */
async function listeningReport(flags: ViewFlags, api: ViewApi) {
  const routes: string[] = [], { song, version } = await reportVersion(flags, api, 'listening-report', routes);
  const route = `/songs/${enc(song)}/versions/${enc(version)}/native-audio-reviews`, data = await api.nativeAudioReviews.list(song, version);
  routes.push(`GET ${route}`);
  return wrap('listening-report', song, version, routes, data);
}

/** lyrics-report --song S [--version V]: GET .../lyrics-fidelity. */
async function lyricsReport(flags: ViewFlags, api: ViewApi) {
  const routes: string[] = [], { song, version } = await reportVersion(flags, api, 'lyrics-report', routes);
  const route = `/songs/${enc(song)}/versions/${enc(version)}/lyrics-fidelity`, data = await api.songs.lyricsReports(song, version);
  routes.push(`GET ${route}`);
  return wrap('lyrics-report', song, version, routes, data);
}

export const MUSIC_VIEW_SUBS = ['pipeline-status', 'paid-confirmations', 'acceptances', 'cover-choice', 'release-authorizations', 'listening-report', 'lyrics-report'] as const;
export async function runMusicView(sub: string, flags: ViewFlags, api: ViewApi): Promise<MusicEvalView> {
  try {
    switch (sub) {
      case 'pipeline-status': return await pipelineStatus(flags, api);
      case 'paid-confirmations': return await paidConfirmations(flags, api);
      case 'acceptances': return await acceptances(flags, api);
      case 'cover-choice': return await coverChoice(flags, api);
      case 'release-authorizations': return await releaseAuthorizations(flags, api);
      case 'listening-report': return await listeningReport(flags, api);
      case 'lyrics-report': return await lyricsReport(flags, api);
      default: throw new PlatformError('VALIDATION_FAILED', `未知视图 ${sub}`, `可用：${MUSIC_VIEW_SUBS.join(' | ')}`, 422);
    }
  } catch (e) { throw connectionError(e, `music-eval ${sub}`); }
}
