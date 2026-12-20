import { CreateSongInput, CreateSongVersionInput, FinalizeSongVersionInput, SelectSongVersionInput,
  Song, SongEventsResponse, SongListResponse, SongVersion, SongVersionsResponse,
  type CreateSongRequest, type CreateSongVersionRequest,
  type FinalizeSongVersionInput as FinalizeInput, type SelectSongVersionInput as SelectInput } from "@acp/contract/music";
import { CreateLyricsFidelityReport, LyricsFidelityResult, LyricsFidelityReports } from "@acp/contract/music";
import type { z } from "zod";
import { CreateSongHumanAcceptanceInput, SongHumanAcceptance, SongHumanAcceptanceCheck, SongHumanAcceptanceCheckQuery, SongHumanAcceptanceListResponse, type CreateSongHumanAcceptanceRequest } from "@acp/contract/music";
import { ImportSelectSongVersionInput, SongProductionView } from "@acp/contract/music";
import { ConfirmYue2LicenseInput, CreateYue2LicenseInput, Yue2License, Yue2LicenseCurrent } from "@acp/contract/music";
import { RecordSongReleaseHistoryInput, SongReleaseHistoryRecord } from "@acp/contract/music";
import { createRuntimeFetch, readRuntimeResponse, type HttpRequestOptions } from '../http-transport.ts';

/** The header the user's decision routes check (the web page sends it; agents and the CLI never do). */
export const HUMAN_TOKEN_HEADER = "x-acp-human-token";

/** Standalone typed song client; composes with an existing Runtime URL and fetch. `options.humanToken` is for the web page and tests only: it makes every request carry the web credential. */
export function createSongApi(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis), options: HttpRequestOptions & { humanToken?: string } = {}) {
  const part = encodeURIComponent;
  const transport = createRuntimeFetch(fetchImpl, options);
  async function request<T>(path: string, schema: { parse(value: unknown): T }, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const all = options.humanToken ? { ...headers, [HUMAN_TOKEN_HEADER]: options.humanToken } : headers;
    const response = await transport(`${baseUrl.replace(/\/$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? (all ? { headers: all } : {}) : { headers: { "Content-Type": "application/json", ...all }, body: JSON.stringify(body) }),
    });
    const value = await readRuntimeResponse(body === undefined ? 'GET' : 'POST', path, response);
    return schema.parse(value);
  }
  return {
    create: (projectId: string, input: CreateSongRequest) => request(`/projects/${part(projectId)}/songs`, Song, CreateSongInput.parse(input)),
    list: (projectId: string) => request(`/projects/${part(projectId)}/songs`, SongListResponse),
    get: (songId: string) => request(`/songs/${part(songId)}`, Song),
    createVersion: (songId: string, input: CreateSongVersionRequest) => request(`/songs/${part(songId)}/versions`, SongVersion, CreateSongVersionInput.parse(input)),
    versions: (songId: string) => request(`/songs/${part(songId)}/versions`, SongVersionsResponse),
    version: (songId: string, versionId: string) => request(`/songs/${part(songId)}/versions/${part(versionId)}`, SongVersion),
    select: (songId: string, input: SelectInput) => request(`/songs/${part(songId)}/select`, Song, SelectSongVersionInput.parse(input)),
    finalize: (songId: string, input: FinalizeInput) => request(`/songs/${part(songId)}/finalize`, Song, FinalizeSongVersionInput.parse(input)),
    events: (songId: string, includeModelEvents = false) => request(`/songs/${part(songId)}/events`, SongEventsResponse, undefined, includeModelEvents ? { 'x-acp-music-model-events': 'v1' } : undefined),
    checkLyrics: (songId: string, versionId: string, input: z.input<typeof CreateLyricsFidelityReport>) => request(`/songs/${part(songId)}/versions/${part(versionId)}/lyrics-fidelity`, LyricsFidelityResult, CreateLyricsFidelityReport.parse(input)),
    lyricsReports: (songId: string, versionId: string) => request(`/songs/${part(songId)}/versions/${part(versionId)}/lyrics-fidelity`, LyricsFidelityReports),
    /** Song pipeline Web page button only; agents must not call this (procedural rule, no identity check). */
    createHumanAcceptance: (songId: string, versionId: string, input: CreateSongHumanAcceptanceRequest) => request(`/songs/${part(songId)}/versions/${part(versionId)}/human-acceptances`, SongHumanAcceptance, CreateSongHumanAcceptanceInput.parse(input)),
    /** The one selection that needs no user click: the automatic step of `acp music release-import` (the server checks the import's key namespace; any other select is the user's page button). */
    importSelect: (songId: string, versionId: string, input: ImportSelectSongVersionInput) => request(`/songs/${part(songId)}/versions/${part(versionId)}/import-select`, Song, ImportSelectSongVersionInput.parse(input)),
    production: (songId: string) => request(`/songs/${part(songId)}/production`, SongProductionView),
    /** The agent hands over the official YuE2 terms (text, url, version, sha256); nothing is allowed until the user confirms them once on the song page. */
    submitYue2License: (input: CreateYue2LicenseInput) => request(`/music/licenses/yue2`, Yue2License, CreateYue2LicenseInput.parse(input)),
    /** The newest submitted YuE2 license and whether the user has confirmed it. */
    yue2License: () => request(`/music/licenses/yue2`, Yue2LicenseCurrent),
    /** Song pipeline Web page button only (human-only route: needs the web credential); agents must not call this. */
    confirmYue2License: (licenseId: string, input: ConfirmYue2LicenseInput) => request(`/music/licenses/yue2/${part(licenseId)}/confirm`, Yue2License, ConfirmYue2LicenseInput.parse(input)),
    /** A release made outside ACP, recorded from the platform's readback files under the release folder; display only, never an authorization (product spec 2.5). */
    recordReleaseHistory: (songId: string, input: z.input<typeof RecordSongReleaseHistoryInput>) => request(`/songs/${part(songId)}/release-history`, SongReleaseHistoryRecord, RecordSongReleaseHistoryInput.parse(input)),
    listHumanAcceptances: (songId: string, versionId: string) => request(`/songs/${part(songId)}/versions/${part(versionId)}/human-acceptances`, SongHumanAcceptanceListResponse),
    /** Read-only: the Runtime's verdict on whether the song's current finalization is backed by a valid user acceptance (`problems` lists every reason, `ok` is true when it is empty). The query names what the asker believes the finalization is (version, candidate, role); a difference is a problem. The release gate reads this instead of re-implementing the rule. */
    humanAcceptanceCheck: (songId: string, input: z.input<typeof SongHumanAcceptanceCheckQuery> = {}) => {
      const query = SongHumanAcceptanceCheckQuery.parse(input);
      return request(`/songs/${part(songId)}/finalization/human-acceptance-check?${new URLSearchParams(query as Record<string, string>)}`, SongHumanAcceptanceCheck);
    },
  };
}
export type SongApi = ReturnType<typeof createSongApi>;
