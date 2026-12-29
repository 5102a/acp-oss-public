import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MvLedger, operations } from "./ledger.ts";
import { parseExchange } from "./validation.ts";
import type { OfflineMv } from "./offline.ts";

export function registerMvEvalRoutes(app: FastifyInstance, db: DatabaseSync, media?: OfflineMv) {
  const ledger = new MvLedger(db, media);
  app.register(async scope => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, text, done) => {
      try { done(null, parseExchange(String(text))); } catch (error) { done(error as Error); }
    });
    scope.addHook("onRequest", async (_req, reply) => {
      reply.header("Cache-Control", "private, no-store").header("Cross-Origin-Resource-Policy", "same-origin");
    });
    for (const op of operations) {
      scope.post("/mv-eval/" + op, async req => ledger.write(op, req.body));
    }
    scope.get("/mv-eval/get_blind_item", async () => ledger.getItem());
    scope.get<{ Params: { id: string } }>("/mv-eval/snapshot/:id", async req => ledger.dashboard(req.params.id));
    scope.get<{ Params: { handle: string } }>("/mv-eval/preview/:handle", async (req, reply) => {
      const data = await ledger.preview(req.params.handle);
      reply.type("video/mp4").header("Accept-Ranges", "bytes");
      if (!req.headers.range) return reply.send(data);
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      const from = Number(match?.[1]), to = Math.min(data.length - 1, Number(match?.[2] || data.length - 1));
      if (!match || from > to) return reply.code(416).header("Content-Range", "bytes */" + data.length).send();
      return reply.code(206).header("Content-Range", "bytes " + from + "-" + to + "/" + data.length)
        .send(data.subarray(from, to + 1));
    });
  });
}
