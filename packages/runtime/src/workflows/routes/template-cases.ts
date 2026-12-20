import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { PlatformError, TemplateCasesResponse, TemplateCasesSaveResponse, TemplateCasesInput } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { coerce, parseBody } from "../../api/validation.ts";

/** Template case images, split from the former runtime-ops routes. */
export function registerTemplateCaseRoutes(app: FastifyInstance, svc: RuntimeService): void {
  app.get("/templates/cases", async () => responseContract(TemplateCasesResponse, { cases: svc.listTemplateCases() }));
  app.put("/templates/:id/cases", async (req) => {
    const { id } = req.params as { id: string };
    const images = coerce(TemplateCasesInput, parseBody(req.body)).case_images;
    if (!id.trim() || !Array.isArray(images) || images.length > 20 || images.some((item) => typeof item !== "string" || !item.trim())) {
      throw new PlatformError("VALIDATION_FAILED", "template id and up to 20 non-empty case image references are required", "Send {case_images: string[]} for a valid template id.", 400);
    }
    return responseContract(TemplateCasesSaveResponse, svc.saveTemplateCases(id, images.map((item: string) => item.trim())));
  });
}
