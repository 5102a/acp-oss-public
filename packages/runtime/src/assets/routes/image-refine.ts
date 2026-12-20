import type { FastifyInstance } from "fastify";
import { ImageRefineView, ImageRefinement, StartImageRefineInput } from "@acp/contract";
import { responseContract } from "../../api/response-validation.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import type { ImageRefineService } from "../image-refine-service.ts";

/**
 * 图片精修 (docs/product-spec.md 4.9). GET answers what can be done with an image (超分 / 生成 2K, each with the reason when it cannot) and what was already started;
 * POST starts one paid refinement through the graph job path, so the paid gate applies like for any image run (a PAID_* refusal comes back unchanged).
 * Neither is human_only: the user confirms on the preview, an agent may run it through the gate.
 */
export function registerImageRefineRoutes(app: FastifyInstance, service: () => ImageRefineService): void {
  app.get("/materials-v2/:id/refine", async (req) => responseContract(ImageRefineView, await service().view((req.params as { id: string }).id)));
  app.post("/materials-v2/:id/refine", async (req) => responseContract(ImageRefinement,
    await service().start((req.params as { id: string }).id, coerce(StartImageRefineInput, parseBody(req.body)))));
}
