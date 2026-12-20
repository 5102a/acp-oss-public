import type { FastifyInstance } from "fastify";
import { AdmitNativeComfySource, NativeComfySourceAdmission, CreateNativeAudioReview, NativeAudioReview, NativeAudioReviews } from "@acp/contract";
import type { NativeAudioReviewService } from "../native-audio-review-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
export function registerNativeAudioReviewRoutes(app: FastifyInstance, service: NativeAudioReviewService): void {
  // Admission verifies an existing Job and registered post-hoc archive; it never creates an audio review or execution.
  app.post<{ Params: { song_id: string } }>("/songs/:song_id/native-comfy-source-proof", async req =>
    responseContract(NativeComfySourceAdmission, await service.admitNativeComfySource(req.params.song_id, coerce(AdmitNativeComfySource, parseBody(req.body)))));
  app.post<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/native-audio-reviews", async req =>
    responseContract(NativeAudioReview, await service.create(req.params.song_id, req.params.version_id, coerce(CreateNativeAudioReview, parseBody(req.body)))));
  app.get<{ Params: { song_id: string; version_id: string } }>("/songs/:song_id/versions/:version_id/native-audio-reviews", async req =>
    responseContract(NativeAudioReviews, { reviews: await service.listAsync(req.params.song_id, req.params.version_id) }));
  app.get<{ Params: { song_id: string; version_id: string; review_id: string } }>("/songs/:song_id/versions/:version_id/native-audio-reviews/:review_id", async req =>
    responseContract(NativeAudioReview, await service.getAsync(req.params.song_id, req.params.version_id, req.params.review_id)));
}
