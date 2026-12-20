import type { FastifyInstance } from "fastify";
import type { EventEmitter } from "node:events";
import { EventStreamQuery, PlatformStreamEvent } from "@acp/contract";
import { coerce } from "../validation.ts";

/** Project/task-scoped SSE. Polling task events remain available in runtime-ops. */
export function registerEventStreamRoutes(app: FastifyInstance, bus: EventEmitter): void {
  app.get("/events/stream", async (req, reply) => {
    const query = coerce(EventStreamQuery, req.query as Record<string, unknown>);
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write("retry: 3000\n: connected\n\n");
    const onEvent = (raw: unknown) => {
      const parsed = PlatformStreamEvent.safeParse(raw);
      if (!parsed.success) { console.error("[sse] event does not match routing contract"); return; }
      const event = parsed.data;
      if (query.project_id && event.project_id !== query.project_id) return;
      if (query.task_id && (!("task_id" in event) || event.task_id !== query.task_id)) return;
      try { reply.raw.write(`id: ${Date.now()}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); }
      catch { console.error("[sse] event could not be serialized"); }
    };
    bus.on("acp", onEvent);
    // HTTP/1 streams share six browser connection slots with page reads and images; release them before the page's 15s read deadline.
    const rotate = setTimeout(() => reply.raw.end(), 10000);
    reply.raw.on("close", () => {
      clearTimeout(rotate);
      bus.off("acp", onEvent);
    });
    return reply;
  });
}
