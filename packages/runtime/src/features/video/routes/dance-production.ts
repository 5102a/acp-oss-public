import type { FastifyInstance } from "fastify";
import { DanceMotionRecipeInput, DanceMotionRecipeResult } from "@acp/contract";
import type { EventEmitter } from "node:events";
import type { RuntimeService } from "../../../store.ts";
import { DanceMotionRecipeService } from "../recipes/dance-motion-service.ts";
import { coerce, parseBody } from "../../../api/validation.ts";
import { responseContract } from "../../../api/response-validation.ts";

/** Dance-motion recipe start, split out of the former mixed production routes with the same service default. */
export function registerDanceProductionRoutes(app: FastifyInstance, svc: RuntimeService, bus: EventEmitter, danceService?: DanceMotionRecipeService): void {
  const dance = danceService ?? new DanceMotionRecipeService(process.env.ACP_DANCE_DIR ?? "./runtime-data/dance-motion", svc, undefined, bus);
  app.post("/production/dance-motion/start", async (req) => responseContract(DanceMotionRecipeResult, await dance.execute(coerce(DanceMotionRecipeInput, parseBody(req.body)))));
}
