import type { FastifyInstance } from "fastify";
import { SONG_VERSION_PACKAGE_MIME, SongVersionImportInput, SongVersionImportReceipt, SongVersionImportStatus, SongVersionRevalidateInput, SongVersionFreshObservationInput, SongVersionFreshObservation,SongVersionFreshObservationQuery,SongVersionRevalidation,SongVersionFreshObservations } from "@acp/contract";
import type { SongVersionPackageService } from "../song-version-package-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import type { SongImportObservationService } from "../song-import-observation-service.ts";
export function registerSongVersionPackageRoutes(app: FastifyInstance, service: SongVersionPackageService, observations:SongImportObservationService): void {
  app.get<{Params:{song_id:string;version_id:string}}>("/songs/:song_id/versions/:version_id/package", async (req,reply) => reply.type(SONG_VERSION_PACKAGE_MIME).send(await service.exportPackageAsync(req.params.song_id,req.params.version_id)));
  app.get<{Params:{song_id:string;version_id:string}}>("/songs/:song_id/versions/:version_id/import-status", async req => responseContract(SongVersionImportStatus,service.status(req.params.song_id,req.params.version_id)));
  app.post("/song-version-imports", async req => responseContract(SongVersionImportReceipt,await service.importPackageAsync(coerce(SongVersionImportInput,parseBody(req.body)))));
  app.get<{Params:{import_id:string}}>("/song-version-imports/:import_id", async req => responseContract(SongVersionImportReceipt,service.get(req.params.import_id)));
  app.post<{Params:{import_id:string}}>("/song-version-imports/:import_id/revalidate", async req => responseContract(SongVersionRevalidation,await service.revalidateAsync(req.params.import_id,coerce(SongVersionRevalidateInput,parseBody(req.body)))));
  app.get<{Params:{import_id:string;version_id:string}}>("/song-version-imports/:import_id/versions/:version_id/revalidation",async req=>responseContract(SongVersionRevalidation,service.validation(req.params.import_id,req.params.version_id)));
  app.get<{Params:{import_id:string;version_id:string}}>("/song-version-imports/:import_id/versions/:version_id/observations",async req=>responseContract(SongVersionFreshObservations,observations.list(req.params.import_id,req.params.version_id)));
  app.post<{Params:{import_id:string}}>("/song-version-imports/:import_id/observations",async req=>responseContract(SongVersionFreshObservation,await observations.create(req.params.import_id,coerce(SongVersionFreshObservationInput,parseBody(req.body)))));
  app.get<{Params:{import_id:string;observation_id:string}}>("/song-version-imports/:import_id/observations/:observation_id",async req=>responseContract(SongVersionFreshObservation,observations.get(req.params.import_id,req.params.observation_id)));
  app.get<{Params:{import_id:string};Querystring:Record<string,unknown>}>("/song-version-imports/:import_id/observations",async req=>responseContract(SongVersionFreshObservation,observations.find(req.params.import_id,coerce(SongVersionFreshObservationQuery,req.query).idempotency_key)));
}
