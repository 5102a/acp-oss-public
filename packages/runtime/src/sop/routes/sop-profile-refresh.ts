import type { FastifyInstance } from "fastify";
import { SopProfileRefreshRequest, SopProfileRefreshResult, PlatformError } from "@acp/contract";
import type { DramaSopProfileRefreshService } from "../../sop/profile-refresh.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/** Refresh locates a profile in Runtime's fixed local file; no caller profile/path or human credential. */
export function registerSopProfileRefreshRoutes(app: FastifyInstance, service?: DramaSopProfileRefreshService): void {
  app.post("/production/sop-profile-refresh", async req => {
    const input = coerce(SopProfileRefreshRequest, parseBody(req.body));
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ") || !authorization.slice(7).trim()) throw new PlatformError("VALIDATION_FAILED", "缺少SOP operator授权凭据", "使用独立ACP_SOP_OPERATOR_TOKEN；人工决定凭据不能授权profile注册。", 403);
    if (!service) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP profile刷新服务未配置", "由operator配置固定本地profile文件和独立身份认证。", 503);
    return responseContract(SopProfileRefreshResult, await service.refresh(input, authorization.slice(7)));
  });
}
