import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { BindMaterialInput, Lineage, ListMaterialsV2Query, MaterialBinding, MaterialDescriptor, TimelineMediaPreview, MaterialView, MediaInfoBatch, MediaInfoQuery, PlatformError, RegisterBinaryMaterialQuery, RegisterMaterialInput, ResumableUploadStatus } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { ResumableMaterialUploadService } from "../../storage/resumable-material-upload.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { TimelineMediaPreviewService } from '../timeline-media-preview.ts';
import { VideoPosterService } from "../video-poster.ts";
import { MediaInfoService, type MediaInfoServiceOptions } from "../media-info-service.ts";

/** `mediaInfo`: the options of the media-info service this module builds on first use, or the Runtime's shared instance (the image refinement reads the same cache). */
export function registerMaterialRoutes(app: FastifyInstance, svc: RuntimeService, mediaInfo: MediaInfoServiceOptions | (() => MediaInfoService) = {}): void {
  const uploads = new ResumableMaterialUploadService(svc, svc.getMaterialStorageRoot());
  const posters = new VideoPosterService(svc);
  const timelinePreviews = new TimelineMediaPreviewService(svc, posters);
  // Built on first use: it needs the store, which the route-only test harnesses do not provide.
  let built: MediaInfoService | undefined;
  const media = () => typeof mediaInfo === "function" ? mediaInfo() : built ??= new MediaInfoService(svc, mediaInfo);
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
  app.get("/materials", async () => responseContract(MaterialView.array(), svc.listMaterials()));
  app.get("/materials/:id", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(MaterialView, svc.getMaterial(id));
  });
  app.get("/materials/:id/download", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { mime, path } = svc.resolveMaterialFile(id);
    const file = await open(path, 'r');
    let streaming = false;
    try {
      const { size } = await file.stat();
      reply.header("content-type", mime);
      reply.header("accept-ranges", "bytes");
      // Unsupported multi-ranges and unverified If-Range validators get the complete representation.
      const range = req.method === "GET" && !req.headers["if-range"] ? /^bytes=(\d*)-(\d*)$/.exec((req.headers.range ?? "").trim()) : null;
      let start = 0, end = size - 1;
      if (range && (range[1] || range[2])) {
        start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
        if (start >= size || end < start) return reply.code(416).header("content-range", `bytes */${size}`).header("content-length", "0").send();
        reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`);
      }
      reply.header("content-length", String(end - start + 1));
      // Fastify's implicit HEAD hook resets an undefined payload's length to zero.
      if (req.method === 'HEAD') return reply.send(Readable.from([]));
      if (size === 0) return reply.send();
      const stream = file.createReadStream({ start, end });
      streaming = true; // Fastify destroys the stream (and closes its handle) if the client disconnects.
      try { return reply.send(stream); }
      catch (error) { stream.destroy(); throw error; }
    } finally { if (!streaming) await file.close(); }
  });
  app.get('/materials/:id/timeline-preview', async req => responseContract(TimelineMediaPreview, await timelinePreviews.get((req.params as { id: string }).id)));
  app.get("/materials/:id/poster", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { bytes, etag } = await posters.get(id);
    reply.header('etag', etag).header('cache-control', 'private, max-age=0, must-revalidate');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.header('content-type', 'image/jpeg').send(bytes);
  });
  app.post("/materials/register", async (req) => responseContract(MaterialDescriptor, svc.registerMaterial(coerce(RegisterMaterialInput, parseBody(req.body)))));
  app.post("/materials/register-binary", { bodyLimit: 2 * 1024 * 1024 * 1024 }, async (req) => {
    const query = coerce(RegisterBinaryMaterialQuery, req.query as Record<string, unknown>);
    const body = req.body;
    if (!body || typeof body !== "object" || !(Symbol.asyncIterator in body)) {
      throw new PlatformError("VALIDATION_FAILED", "Expected an application/octet-stream request body", "Send the file bytes as the request body.", 400);
    }
    return responseContract(MaterialDescriptor, await svc.registerBinaryMaterial(query, body as AsyncIterable<Uint8Array>));
  });
  app.post("/materials/uploads", async (req, reply) => {
    const input = coerce(RegisterBinaryMaterialQuery, parseBody(req.body));
    return reply.code(201).send(responseContract(ResumableUploadStatus, uploads.create(input)));
  });
  app.get("/materials/uploads/:id", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(ResumableUploadStatus, uploads.get(id));
  });
  app.patch("/materials/uploads/:id", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const { id } = req.params as { id: string };
    const offset = Number(req.headers["upload-offset"]);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new PlatformError("VALIDATION_FAILED", "缺少有效的 Upload-Offset", "按服务端返回的 offset 发送分片。", 400);
    const body = req.body;
    if (!body || typeof body !== "object" || !(Symbol.asyncIterator in body)) {
      throw new PlatformError("VALIDATION_FAILED", "分片须为 application/octet-stream", "以原始字节发送分片。", 400);
    }
    return responseContract(ResumableUploadStatus, await uploads.append(id, offset, body as AsyncIterable<Uint8Array>));
  });
  app.post("/materials/uploads/:id/complete", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(MaterialDescriptor, await uploads.complete(id));
  });
  app.delete("/materials/uploads/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    uploads.remove(id);
    return reply.code(204).send();
  });
  app.get("/materials-v2", async (req) => {
    const query = coerce(ListMaterialsV2Query, req.query as Record<string, unknown>);
    return responseContract(MaterialDescriptor.array(), svc.listMaterialsV2(query.project_id, query.type_id, query));
  });
  // Static path, registered before /materials-v2/:id. Up to 100 ids; an unfinished video probe answers probe "pending" and fills the cache for the next read.
  app.get("/materials-v2/media-info", async (req) => {
    const query = coerce(MediaInfoQuery, req.query as Record<string, unknown>);
    return responseContract(MediaInfoBatch, { items: await media().describe(query.ids as string[]) });
  });
  app.get("/materials-v2/:id", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(MaterialDescriptor, svc.getMaterialV2(id));
  });
  app.get("/materials-v2/:id/lineage", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(Lineage, svc.getLineage(id));
  });
  app.post("/projects/:id/materials/bind", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(BindMaterialInput, parseBody(req.body));
    return responseContract(MaterialBinding, svc.bindMaterial(id, body.material_id, body.role, body.label ?? body.role));
  });
  app.get("/projects/:id/materials/bindings", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(MaterialBinding.array(), svc.listBindings(id));
  });
}
