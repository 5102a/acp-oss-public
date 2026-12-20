import type { FastifyInstance } from "fastify";
import { WorkBoard } from "@acp/contract";
import { responseContract } from "../../api/response-validation.ts";
import { WorkBoardService } from "../work-board-service.ts";

/**
 * Read-only board of the home page (docs/product-spec.md 7.1, 7.2). Not a human-only route: the board only reads, and its cards only navigate (no decision is made from it).
 * `no-store` because the board changes with every decision; the server reuses one read for 5 s and drops it whenever a write was accepted.
 */
export function registerWorkBoardRoutes(app: FastifyInstance, service: WorkBoardService): WorkBoardService {
  // Each rebuild creates a new snapshot. Reuse only its validated response bytes.
  const bodies = new WeakMap<WorkBoard, string>();
  app.get("/workbench/board", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    const board = await service.get();
    let body = bodies.get(board);
    if (body === undefined) {
      body = JSON.stringify(responseContract(WorkBoard, board));
      bodies.set(board, body);
    }
    return reply.type("application/json; charset=utf-8").send(body);
  });
  return service;
}

/**
 * Registered before the routes (like the music invalidation): every write the Runtime accepts drops the board's 5 s read, so a page that re-reads right after the user's decision
 * never sees the old card. `onSend` runs before the response leaves, so the re-read cannot overtake it. The service is bound once it exists.
 */
export function registerWorkBoardInvalidation(app: FastifyInstance): { bind(service: WorkBoardService): void } {
  let bound: WorkBoardService | null = null;
  app.addHook("onSend", async (req, reply, payload) => {
    if (bound && req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && reply.statusCode < 400) bound.invalidate();
    return payload;
  });
  return { bind(service) { bound = service; } };
}
