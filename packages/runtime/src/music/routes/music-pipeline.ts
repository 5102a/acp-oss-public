import type { FastifyInstance } from "fastify";
import {
  ConfirmMusicPlatformInput, MusicPaidConfirmation, MusicPaidConfirmationDecisionInput,
  MusicPaidConfirmationListQuery, MusicPaidConfirmationListResponse, MusicPipelineRun, MusicPipelineSongDetail, MusicPipelineSongListQuery,
  MusicPipelineSongListResponse, RecordSongReleaseHistoryInput, SongReleaseHistoryRecord, UpsertMusicPipelineRunInput,
} from "@acp/contract";
import type { MusicPipelineService } from "../music-pipeline-service.ts";
import type { MusicPaidConfirmationService } from "../music-paid-confirmation-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * Song pipeline page (docs/music-pipeline-page-spec-20261017.md §2).
 * CLI only: PUT runs; legacy paid-card writes are retired.
 * Page button only (user, no identity verification; agents must not call it by rule): POST decision.
 * Read: GET paid-confirmations, GET pipeline songs.
 */
export function registerMusicPipelineRoutes(app: FastifyInstance, pipeline: MusicPipelineService, confirmations: MusicPaidConfirmationService): void {
  app.put("/music/pipeline/runs/:run_key", async (req) => {
    const { run_key } = req.params as { run_key: string };
    return responseContract(MusicPipelineRun, pipeline.upsertRun(run_key, coerce(UpsertMusicPipelineRunInput, parseBody(req.body))));
  });
  app.get("/music/pipeline/songs", async (req) =>
    responseContract(MusicPipelineSongListResponse, { songs: pipeline.listSongs(coerce(MusicPipelineSongListQuery, (req.query ?? {}) as Record<string, unknown>)) }));
  app.get("/music/pipeline/songs/:song_id", async (req, reply) => {
    const { song_id } = req.params as { song_id: string };
    reply.header('vary', [reply.getHeader('vary'), 'x-acp-lyrics-timeline'].filter(Boolean).join(', '));
    return responseContract(MusicPipelineSongDetail, await pipeline.getSong(song_id, req.headers['x-acp-lyrics-timeline'] === 'v1'));
  });
  // CLI only (acp songs release-history): a release made outside ACP, recorded from the platform's readback; display only, never an authorization.
  app.post("/songs/:song_id/release-history", async (req) => {
    const { song_id } = req.params as { song_id: string };
    return responseContract(SongReleaseHistoryRecord, pipeline.recordReleaseHistory(song_id, coerce(RecordSongReleaseHistoryInput, parseBody(req.body))));
  });
  app.post("/songs/:song_id/platform-confirmations", async (req) => {
    const { song_id } = req.params as { song_id: string };
    return responseContract(MusicPipelineSongDetail, await pipeline.confirmPlatform(song_id, coerce(ConfirmMusicPlatformInput, parseBody(req.body))));
  });
  app.get("/music/paid-confirmations", async (req) =>
    responseContract(MusicPaidConfirmationListResponse, { confirmations: confirmations.list(coerce(MusicPaidConfirmationListQuery, (req.query ?? {}) as Record<string, unknown>)) }));
  app.get("/music/paid-confirmations/:confirmation_id", async (req) => {
    const { confirmation_id } = req.params as { confirmation_id: string };
    return responseContract(MusicPaidConfirmation, confirmations.get(confirmation_id));
  });
  app.post("/music/paid-confirmations/:confirmation_id/decision", async (req) => {
    const { confirmation_id } = req.params as { confirmation_id: string };
    return responseContract(MusicPaidConfirmation, confirmations.decide(confirmation_id, coerce(MusicPaidConfirmationDecisionInput, parseBody(req.body))));
  });


}
