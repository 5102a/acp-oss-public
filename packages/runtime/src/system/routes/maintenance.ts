import type { FastifyInstance, FastifyRequest } from "fastify";
import { PlatformError, RuntimeMaintenanceRequest, RuntimeMaintenanceStatus } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { responseContract } from "../../api/response-validation.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { setRuntimeMaintenance } from "../../runtime-maintenance.ts";
import { runtimeMaintenanceStatus } from "../runtime-maintenance-status.ts";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Drain and resume change what the whole platform accepts, so they take only a caller on this machine: the connection must come from a loopback
 * address, a forwarded-for chain (a reverse proxy on this host) may name only loopback addresses, and a browser page must itself be served from loopback. */
function assertLoopbackCaller(req: FastifyRequest): void {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map(part => part.trim()).filter(Boolean);
  let originHost = "";
  try { originHost = req.headers.origin ? new URL(req.headers.origin).hostname : ""; } catch { originHost = "?"; }
  if (LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? "") && forwarded.every(address => LOOPBACK_ADDRESSES.has(address)) && (!originHost || LOOPBACK_HOSTS.has(originHost))) return;
  throw new PlatformError("VALIDATION_FAILED", "排空与恢复只接受本机回环地址（127.0.0.1 或 ::1）的请求", "在运行 Runtime 的这台电脑上执行 acp service drain 或 acp service resume；不要从其它机器、代理转发或外部网页调用。", 403);
}

/** Drain mode for safe restarts (design 2026-10-18 §4), split from the former runtime-parallel routes. All state is in this process's memory. */
export function registerRuntimeMaintenanceRoutes(app: FastifyInstance, svc: RuntimeService): void {
  const store = svc.getStore();
  app.get("/runtime/maintenance", async (_req, reply) => { reply.header("cache-control", "no-store"); return responseContract(RuntimeMaintenanceStatus, runtimeMaintenanceStatus(store)); });
  app.post("/runtime/maintenance", async (req) => {
    assertLoopbackCaller(req);
    setRuntimeMaintenance(store, coerce(RuntimeMaintenanceRequest, parseBody(req.body)));
    return responseContract(RuntimeMaintenanceStatus, runtimeMaintenanceStatus(store));
  });
}
