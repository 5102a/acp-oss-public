import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PlatformError, RegisterBinaryMaterialQuery, type MaterialDescriptor, type RegisterBinaryMaterialQuery as RegisterBinaryMaterialQueryType } from "@acp/contract";
import type { RuntimeService } from "../store.ts";

const MAX_CHUNK = 8 * 1024 * 1024;
type Manifest = { input: RegisterBinaryMaterialQueryType; offset: number; material_id: string | null; created_at: string; updated_at: string };
export type UploadStatus = { upload_id: string; offset: number; size_bytes: number; sha256: string; project_id: string | null;
  type_id: RegisterBinaryMaterialQueryType["type_id"]; mime_type: string; retention_class: RegisterBinaryMaterialQueryType["retention_class"];
  name: string | null; source: string | null; complete: boolean; material_id: string | null };

/** Restart-safe local transfer state. Only a verified complete file enters Material Registry. */
export class ResumableMaterialUploadService {
  private readonly dir: string;
  private readonly active = new Set<string>();

  constructor(private readonly runtime: RuntimeService, storageRoot: string) {
    this.dir = resolve(storageRoot, "uploads");
    mkdirSync(this.dir, { recursive: true });
  }

  private paths(id: string): { data: string; manifest: string } {
    if (!/^upload_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new PlatformError("VALIDATION_FAILED", "无效的续传 ID", "使用创建上传时返回的 upload_id。", 400);
    }
    return { data: join(this.dir, `${id}.part`), manifest: join(this.dir, `${id}.json`) };
  }

  private load(id: string): Manifest {
    const path = this.paths(id);
    if (!existsSync(path.manifest)) throw new PlatformError("TASK_NOT_FOUND", "续传任务不存在", "重新选择文件并创建上传。", 404);
    const saved = JSON.parse(readFileSync(path.manifest, "utf8")) as Manifest;
    const input = RegisterBinaryMaterialQuery.parse(saved.input);
    if (!Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset > input.size_bytes ||
        (saved.material_id !== null && typeof saved.material_id !== "string") || !existsSync(path.data)) {
      throw new PlatformError("INTERNAL_ERROR", "续传状态损坏", "检查上传会话文件后重新创建任务。", 500);
    }
    if (!this.active.has(id)) {
      const length = statSync(path.data).size;
      if (length < saved.offset) throw new PlatformError("INTERNAL_ERROR", "已确认的分片数据缺失", "重新上传完整文件。", 500);
      if (length > saved.offset) truncateSync(path.data, saved.offset);
    }
    return { ...saved, input };
  }

  private save(id: string, manifest: Manifest): void {
    const path = this.paths(id).manifest;
    const pending = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(pending, JSON.stringify(manifest), { flag: "wx" });
      const fd = openSync(pending, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(pending, path);
    } finally {
      if (existsSync(pending)) unlinkSync(pending);
    }
  }

  private status(id: string, manifest: Manifest): UploadStatus {
    return { upload_id: id, offset: manifest.offset, size_bytes: manifest.input.size_bytes,
      sha256: manifest.input.sha256, project_id: manifest.input.project_id,
      type_id: manifest.input.type_id, mime_type: manifest.input.mime_type,
      retention_class: manifest.input.retention_class, name: manifest.input.name ?? null, source: manifest.input.source ?? null,
      complete: manifest.material_id !== null, material_id: manifest.material_id };
  }

  create(input: RegisterBinaryMaterialQueryType): UploadStatus {
    const parsed = RegisterBinaryMaterialQuery.parse(input);
    if (parsed.project_id !== null) this.runtime.assertProjectWritable(parsed.project_id);
    const id = `upload_${randomUUID()}`;
    const path = this.paths(id);
    writeFileSync(path.data, Buffer.alloc(0), { flag: "wx" });
    const now = new Date().toISOString();
    const manifest: Manifest = { input: parsed, offset: 0, material_id: null, created_at: now, updated_at: now };
    try { this.save(id, manifest); }
    catch (error) { unlinkSync(path.data); throw error; }
    return this.status(id, manifest);
  }

  get(id: string): UploadStatus { return this.status(id, this.load(id)); }

  async append(id: string, offset: number, source: AsyncIterable<Uint8Array>): Promise<UploadStatus> {
    if (this.active.has(id)) throw new PlatformError("RUNTIME_BUSY", "此上传正在写入", "等待当前分片完成后查询进度。", 409);
    const manifest = this.load(id);
    if (manifest.material_id) throw new PlatformError("TASK_NOT_RUNNABLE", "素材已完成注册", "使用返回的 material_id。", 409);
    if (manifest.input.project_id !== null) this.runtime.assertProjectWritable(manifest.input.project_id);
    if (!Number.isSafeInteger(offset) || offset !== manifest.offset) {
      throw new PlatformError("GRAPH_CONFLICT", `分片偏移不匹配，服务端为 ${manifest.offset}`, "查询上传状态并从该偏移重试。", 409);
    }
    this.active.add(id);
    const data = this.paths(id).data;
    let length = 0;
    const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > MAX_CHUNK || offset + length > manifest.input.size_bytes) {
        done(new PlatformError("VALIDATION_FAILED", "分片超出 8 MiB 或声明的总长度", "缩小分片并从当前偏移重试。", 422));
      } else done(null, chunk);
    } });
    try {
      await pipeline(Readable.from(source), meter, createWriteStream(data, { flags: "r+", start: offset }));
      if (manifest.input.project_id !== null) this.runtime.assertProjectWritable(manifest.input.project_id);
      if (!length) throw new PlatformError("VALIDATION_FAILED", "分片不能为空", "发送非空文件字节。", 400);
      const fd = openSync(data, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      manifest.offset += length;
      manifest.updated_at = new Date().toISOString();
      this.save(id, manifest);
      return this.status(id, manifest);
    } catch (error) {
      truncateSync(data, offset);
      throw error;
    } finally {
      this.active.delete(id);
    }
  }

  async complete(id: string): Promise<MaterialDescriptor> {
    if (this.active.has(id)) throw new PlatformError("RUNTIME_BUSY", "此上传正在写入", "等待当前分片完成后再提交。", 409);
    const manifest = this.load(id);
    if (manifest.material_id) return this.runtime.getMaterialV2(manifest.material_id);
    if (manifest.input.project_id !== null) this.runtime.assertProjectWritable(manifest.input.project_id);
    if (manifest.offset !== manifest.input.size_bytes) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "文件尚未全部上传", "继续发送剩余分片。", 409);
    }
    this.active.add(id);
    try {
      const material = await this.runtime.registerBinaryMaterial(manifest.input, createReadStream(this.paths(id).data));
      manifest.material_id = material.material_id;
      manifest.updated_at = new Date().toISOString();
      this.save(id, manifest);
      return material;
    } finally { this.active.delete(id); }
  }

  remove(id: string): void {
    if (this.active.has(id)) throw new PlatformError("RUNTIME_BUSY", "此上传正在写入", "等待当前分片完成后再取消。", 409);
    this.load(id);
    const path = this.paths(id);
    unlinkSync(path.data);
    unlinkSync(path.manifest);
  }
}
