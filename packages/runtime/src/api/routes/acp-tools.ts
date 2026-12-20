import type { FastifyInstance } from "fastify";
import { PlatformError } from "@acp/contract";
import { runACPTool } from "../../media/acp-tools.ts";
/** Local managed diagnostics; never submits inference or manufactures evaluation receipts. */
export function registerACPToolRoutes(app: FastifyInstance): void {
  app.post("/production/tools/:tool", async req => {
    const body = req.body as { input?: unknown; job_root?: unknown } | null;
    if (!body || typeof body !== "object" || (body.job_root !== undefined && typeof body.job_root !== "string")) throw new PlatformError("VALIDATION_FAILED", "工具请求须提供input与可选job_root", "使用ACP SDK/CLI制作工具请求。", 422);
    return runACPTool((req.params as { tool: string }).tool, body.input, body.job_root as string | undefined);
  });
}
