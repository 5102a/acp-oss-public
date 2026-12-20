import { stat } from 'node:fs/promises';
import {
  aspectOfSize, mediaModelLabel, MEDIA_EDIT_FAMILY_LABELS, MEDIA_INFO_MAX_IDS, videoResolutionLabel, WORKFLOW_IMPLEMENTATIONS,
  type MediaInfo, type MediaInfoKind, type MediaInfoModelData, type MediaInfoProbe,
} from '@acp/contract';
import { PlatformError } from '@acp/contract';
import type { Store } from '../db.ts';
import type { RuntimeService } from '../store.ts';
import { readImageSize } from '../media/image-header.ts';
import { runTool } from '../features/video/media/mv-verify.ts';
import { generatedOutputExpired } from './generated-output-retention.ts';

/** Bumped when the label rules change: cached rows of an older version keep their measured size and get a fresh model label. */
export const MEDIA_INFO_SCHEMA_VERSION = 2;
/** What a workspace binding config says about a cloud workflow (the Runtime wires the image and video bindings in; the label never depends on it being there). */
export interface MediaBindingHint { logical_workflow_id?: string | undefined; mode?: string | undefined; title?: string | undefined }
/** `inline`: the receipt was a compiled inline submission of this binding; its cloud workflow id is only the carrier shared by other inline bindings. */
export type MediaBindingResolver = (cloudWorkflowId: string, region: 'cn' | 'international' | 'local', inline?: { kind: 'image' | 'video'; binding_id: string }) => MediaBindingHint | null | undefined;
export interface MediaFacts { width: number; height: number; duration_seconds: number | null; fps: number | null; codec: string | null }
export interface MediaInfoServiceOptions {
  bindingResolver?: MediaBindingResolver;
  /** Reads width, height, duration and frame rate of a video (or of an image the header reader cannot parse). Default: ffprobe below normal priority. */
  probe?: (path: string) => Promise<MediaFacts>;
  /** Cold ffprobe runs at once (default 2). */
  concurrency?: number;
  /** How long one request waits for unfinished probes before answering `pending` (default 1500 ms); the probes continue and fill the cache. */
  budgetMs?: number;
  probeTimeoutMs?: number;
  /** A failed read is tried again after this long (default 5 minutes). */
  retryFailedAfterMs?: number;
  now?: () => number;
}

type Base = {
  material_id: string; kind: MediaInfoKind; mime_type: string; size_bytes: number; sha256: string; legacy: boolean;
  path: string | null; unavailable: string | null;
};
type Direct = { sha256: string; model: MediaInfoModelData; derived_from: string[]; metadata: Record<string, unknown> };

/** The run's inputs with the picture being edited first: ports named like a reference, mask or style image go last (review 2026-11-08: a reference must not be read as the source). */
export function editSourcesFirst(inputBindings: unknown, derivedFrom: readonly string[]): string[] {
  const bindings = inputBindings && typeof inputBindings === 'object' && !Array.isArray(inputBindings) ? Object.entries(inputBindings as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];
  if (!bindings.length) return [...derivedFrom];
  const secondary = (port: string) => /ref|mask|style|guide|pose|depth|control/i.test(port);
  const ordered = [...bindings.filter(([port]) => !secondary(port)), ...bindings.filter(([port]) => secondary(port))].map(([, id]) => id);
  return [...new Set([...ordered, ...derivedFrom])];
}
type CacheRow = {
  material_id: string; sha256: string; kind: string; width: number | null; height: number | null; duration_ms: number | null; fps: number | null; codec: string | null;
  model_label: string | null; model_detail: string | null; model_id: string | null; model_site: string | null; model_mode: string | null; model_based_on: string | null;
  label_source: string; probe_error: string | null; probed_at: string; schema_version: number;
};
type Outcome = { facts: MediaFacts | null; error: string | null };

const MISSING_FILE = 'ENOENT';
const NO_MODEL: MediaInfoModelData = { label: null, detail: null, id: null, site: null, mode: null, based_on: null, source: 'none' };
/** The local ComfyUI pipelines (contract PipelineId) and the family each one runs. */
const LOCAL_PIPELINE_LABELS: Readonly<Record<string, string>> = { 'text-to-image': 'Krea 2', 'image-to-image': '千问编辑', 'image-edit': '千问编辑', 'reference-assets-to-video': 'H3' };
const TOOL_MODEL_LABELS: Readonly<Record<string, string>> = { UltraSharp: 'UltraSharp 超分', 'BRIA RMBG 1.4': 'BRIA RMBG 抠图' };
const LOCAL_TOOL_NAMES: ReadonlyMap<string, string> = new Map(WORKFLOW_IMPLEMENTATIONS.filter(item => item.workflow_id.startsWith('tool.') || item.workflow_id === 'creative.timeline').map(item => [item.workflow_id, item.name]));
const EDIT_MODES = new Set(['edit', 'local_edit', 'upscale']);
const SOURCE_FANOUT = 4;
const IMAGE_READERS = 8;

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(',');
const parseObject = (text: unknown): Record<string, unknown> => { try { const value = JSON.parse(String(text)); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; } catch { return {}; } };
const parseIds = (text: unknown): string[] => { try { const value = JSON.parse(String(text)); return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; } catch { return []; } };
const kindOf = (mime: string): MediaInfoKind => mime.startsWith('image/') || mime === 'image' ? 'image' : mime.startsWith('video/') || mime === 'video' ? 'video' : 'other';

/** A counting gate: at most `limit` tasks run at once, the rest wait in order. */
class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try { return await task(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
}

/**
 * ffprobe below normal priority (a preview list must never starve the Runtime). The size is the displayed size: a stream with a 90/270 degree rotation is
 * reported with width and height swapped, as a player shows it.
 */
export async function probeMediaFacts(path: string, timeoutMs = 15_000): Promise<MediaFacts> {
  const { stdout } = await runTool('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { timeoutMs, lowPriority: true });
  const data = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string; tags?: { rotate?: string }; side_data_list?: Array<{ rotation?: number }> }> };
  const video = data.streams?.find(stream => stream.codec_type === 'video' && Number(stream.width) > 0 && Number(stream.height) > 0);
  if (!video) throw new Error('没有可读取的画面');
  const rotation = Math.abs(Number(video.side_data_list?.find(item => typeof item.rotation === 'number')?.rotation ?? video.tags?.rotate ?? 0)) % 180;
  const rate = (text: string | undefined) => { const [n, d] = String(text ?? '').split('/').map(Number); return n && d ? n / d : null; };
  const duration = Number(data.format?.duration), fps = rate(video.avg_frame_rate) ?? rate(video.r_frame_rate);
  const [width, height] = rotation === 90 ? [video.height!, video.width!] : [video.width!, video.height!];
  return { width, height, duration_seconds: Number.isFinite(duration) && duration >= 0 ? duration : null, fps: fps !== null && fps > 0 ? Math.round(fps * 1000) / 1000 : null, codec: video.codec_name ?? null };
}

/**
 * Size, aspect and generating model of generated images and videos for the preview line. One read endpoint; nothing it returns changes an existing response.
 * The size is measured from the bytes (image header, or ffprobe for video) and cached per material in `material_media_info`: material bytes are content
 * addressed and never change. The model comes from the run lineage the output commit wrote (material -> run -> provider receipt -> the workflow-library name
 * frozen at creation); a material with no lineage (an import, an externally registered cover) has no model and says so, it is never guessed from a file name.
 */
export class MediaInfoService {
  private readonly store: Store;
  private readonly gate: Gate;
  private readonly imageGate = new Gate(IMAGE_READERS);
  private readonly inflight = new Map<string, Promise<Outcome>>();
  private readonly options: Required<Pick<MediaInfoServiceOptions, 'budgetMs' | 'probeTimeoutMs' | 'retryFailedAfterMs' | 'now'>>;
  private readonly probe: (path: string) => Promise<MediaFacts>;
  private readonly bindingResolver: MediaBindingResolver | undefined;

  constructor(private readonly runtime: Pick<RuntimeService, 'getStore' | 'resolveMaterialFile'>, options: MediaInfoServiceOptions = {}) {
    this.store = runtime.getStore();
    this.gate = new Gate(Math.max(1, options.concurrency ?? 2));
    this.options = { budgetMs: options.budgetMs ?? 1500, probeTimeoutMs: options.probeTimeoutMs ?? 15_000, retryFailedAfterMs: options.retryFailedAfterMs ?? 5 * 60_000, now: options.now ?? Date.now };
    this.probe = options.probe ?? (path => probeMediaFacts(path, this.options.probeTimeoutMs));
    this.bindingResolver = options.bindingResolver;
  }

  /** One entry per distinct id, in request order. An id the Runtime does not know comes back as `unavailable` with a note, never as a silent gap. */
  async describe(rawIds: readonly string[]): Promise<MediaInfo[]> {
    const ids = [...new Set(rawIds)];
    if (!ids.length || ids.length > MEDIA_INFO_MAX_IDS) throw new PlatformError('VALIDATION_FAILED', `一次读取 1 到 ${MEDIA_INFO_MAX_IDS} 个素材`, `把素材 ID 分批读取，每批不超过 ${MEDIA_INFO_MAX_IDS} 个。`, 400);
    const bases = this.loadBases(ids);
    const readable = [...bases.values()].filter(base => base.kind !== 'other' && !base.unavailable);
    const cached = this.loadCache(readable.map(base => base.material_id));
    const now = this.options.now();
    // A cached size stays; the model is recomputed when the rules changed. A failed read is retried after a while.
    const sizeFresh = (base: Base, row: CacheRow | undefined) => row !== undefined && row.sha256 === base.sha256
      && (row.probe_error === null ? row.width !== null : now - Date.parse(row.probed_at) < this.options.retryFailedAfterMs);
    const needModel = readable.filter(base => { const row = cached.get(base.material_id); return !row || row.schema_version !== MEDIA_INFO_SCHEMA_VERSION || row.sha256 !== base.sha256; });
    const models = this.resolveModels(needModel.map(base => base.material_id));
    const modelOf = (base: Base): MediaInfoModelData => {
      const fresh = models.get(base.material_id);
      if (fresh) return fresh;
      const row = cached.get(base.material_id);
      return row ? { label: row.model_label, detail: row.model_detail, id: row.model_id, site: row.model_site as MediaInfoModelData['site'], mode: row.model_mode, based_on: row.model_based_on, source: row.label_source as MediaInfoModelData['source'] } : NO_MODEL;
    };
    const outcomes = new Map<string, Promise<Outcome>>();
    for (const base of readable) {
      const row = cached.get(base.material_id);
      if (sizeFresh(base, row)) {
        // Rewrite the model columns when only the rules changed; the file is not read again.
        if (row!.schema_version !== MEDIA_INFO_SCHEMA_VERSION) this.saveCache(base, row!.probe_error === null ? { facts: { width: row!.width!, height: row!.height!, duration_seconds: row!.duration_ms === null ? null : row!.duration_ms / 1000, fps: row!.fps, codec: row!.codec }, error: null } : { facts: null, error: row!.probe_error }, modelOf(base));
        continue;
      }
      outcomes.set(base.material_id, this.startProbe(base, modelOf(base)));
    }
    const settled = new Map<string, Outcome>();
    if (outcomes.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.budgetMs); timer.unref?.(); });
      await Promise.race([Promise.all([...outcomes.entries()].map(async ([id, pending]) => { settled.set(id, await pending); })), expired]);
      clearTimeout(timer);
    }
    return ids.flatMap(id => {
      const base = bases.get(id);
      if (!base) return [this.build({ material_id: id, kind: 'other', mime_type: '', size_bytes: 0, sha256: '', legacy: false, path: null, unavailable: null }, null, NO_MODEL, 'unavailable', '没有这个素材')];
      if (base.kind === 'other') return [this.build(base, null, NO_MODEL, 'unavailable', '不是图片或视频')];
      if (base.unavailable) return [this.build(base, null, NO_MODEL, 'unavailable', base.unavailable)];
      const model = modelOf(base), row = cached.get(id);
      if (outcomes.has(id)) {
        const outcome = settled.get(id);
        if (!outcome) return [this.build(base, null, model, 'pending', null)];
        return [outcome.facts ? this.build(base, outcome.facts, model, 'ready', null) : this.build(base, null, model, outcome.error === MISSING_FILE ? 'unavailable' : 'failed', outcome.error === MISSING_FILE ? '素材文件缺失' : '读取失败，文件可能已损坏')];
      }
      return [row!.probe_error === null
        ? this.build(base, { width: row!.width!, height: row!.height!, duration_seconds: row!.duration_ms === null ? null : row!.duration_ms / 1000, fps: row!.fps, codec: row!.codec }, model, 'ready', null)
        : this.build(base, null, model, 'failed', '读取失败，文件可能已损坏')];
    });
  }

  // ---- materials ----
  private loadBases(ids: string[]): Map<string, Base> {
    const rows = this.store.db.prepare(`SELECT material_id, mime_type, size_bytes, sha256 FROM materials_v2 WHERE material_id IN (${placeholders(ids.length)})`).all(...ids) as
      Array<{ material_id: string; mime_type: string; size_bytes: number; sha256: string }>;
    const found = new Map(rows.map(row => [row.material_id, row]));
    const expired = this.store.hasTable('generated_output_retention') && rows.length
      ? new Set((this.store.db.prepare(`SELECT material_id FROM generated_output_retention WHERE expired_at IS NOT NULL AND material_id IN (${placeholders(rows.length)})`).all(...rows.map(row => row.material_id)) as Array<{ material_id: string }>).map(row => row.material_id)) : new Set<string>();
    const bases = new Map<string, Base>();
    for (const id of ids) {
      const row = found.get(id);
      let legacy = false, mime = row?.mime_type ?? '', size = row?.size_bytes ?? 0, sha = row?.sha256 ?? '';
      if (!row) {
        const old = this.store.getMaterial(id);
        if (!old) continue;
        legacy = true; mime = old.kind; size = Number(old.size_bytes); sha = old.sha256;
      }
      let path: string | null = null, unavailable: string | null = null;
      if (expired.has(id) || (!row && generatedOutputExpired(this.store, id))) unavailable = '生成产物已超过 7 天保存期并清理';
      else { try { path = this.runtime.resolveMaterialFile(id).path; } catch (error) { unavailable = error instanceof PlatformError && error.httpStatus === 410 ? '生成产物已超过 7 天保存期并清理' : '素材文件缺失'; } }
      bases.set(id, { material_id: id, kind: kindOf(mime), mime_type: mime, size_bytes: size, sha256: sha, legacy, path, unavailable });
    }
    return bases;
  }

  // ---- cache ----
  private loadCache(ids: string[]): Map<string, CacheRow> {
    if (!ids.length || !this.store.hasTable('material_media_info')) return new Map();
    const rows = this.store.db.prepare(`SELECT * FROM material_media_info WHERE material_id IN (${placeholders(ids.length)})`).all(...ids) as unknown as CacheRow[];
    return new Map(rows.map(row => [row.material_id, row]));
  }
  /** Best effort: a busy or read-only database never fails a read. */
  private saveCache(base: Base, outcome: Outcome, model: MediaInfoModelData): void {
    if (base.kind === 'other' || !this.store.hasTable('material_media_info')) return;
    try {
      this.store.db.prepare(`INSERT OR REPLACE INTO material_media_info(material_id,sha256,kind,width,height,duration_ms,fps,codec,model_label,model_detail,model_id,model_site,model_mode,model_based_on,label_source,probe_error,probed_at,schema_version)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(base.material_id, base.sha256, base.kind, outcome.facts?.width ?? null, outcome.facts?.height ?? null,
        outcome.facts?.duration_seconds == null ? null : Math.round(outcome.facts.duration_seconds * 1000), outcome.facts?.fps ?? null, outcome.facts?.codec ?? null,
        model.label, model.detail, model.id, model.site, model.mode, model.based_on, model.source, outcome.facts ? null : (outcome.error ?? 'unknown').slice(0, 300),
        new Date(this.options.now()).toISOString(), MEDIA_INFO_SCHEMA_VERSION);
    } catch { /* the answer does not depend on the cache */ }
  }

  // ---- probing ----
  private startProbe(base: Base, model: MediaInfoModelData): Promise<Outcome> {
    const running = this.inflight.get(base.material_id);
    if (running) return running;
    const task = this.measure(base).then(outcome => {
      // A missing file is not remembered: restoring it should make the next read work.
      if (outcome.error !== MISSING_FILE) this.saveCache(base, outcome, model);
      return outcome;
    }).finally(() => { this.inflight.delete(base.material_id); });
    this.inflight.set(base.material_id, task);
    return task;
  }
  private async measure(base: Base): Promise<Outcome> {
    const path = base.path!;
    try {
      await stat(path);
      if (base.kind === 'image') {
        const size = await this.imageGate.run(() => readImageSize(path));
        if (size) return { facts: { width: size.width, height: size.height, duration_seconds: null, fps: null, codec: size.format }, error: null };
      }
      // Videos, and images the header reader does not know (GIF, AVIF ...), go through ffprobe, two at a time.
      return { facts: await this.gate.run(() => this.probe(path)), error: null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { facts: null, error: MISSING_FILE };
      return { facts: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ---- model ----
  /** Model label of each material, with "based on" for edits and upscales whose source is a generated image. */
  private resolveModels(ids: string[]): Map<string, MediaInfoModelData> {
    const result = new Map<string, MediaInfoModelData>();
    if (!ids.length) return result;
    const direct = this.directModels(ids);
    // Sources of the edits include byte-identical candidate and style-example copies.
    const wanted = new Map<string, string[]>();
    for (const id of ids) {
      const item = direct.get(id);
      if (!item?.model.label || !(MEDIA_EDIT_FAMILY_LABELS.has(item.model.label) || (item.model.mode !== null && EDIT_MODES.has(item.model.mode)))) continue;
      wanted.set(id, item.derived_from.slice(0, SOURCE_FANOUT));
    }
    const sourceIds = [...new Set([...wanted.values()].flat())];
    const sources = sourceIds.length ? this.directModels(sourceIds) : new Map<string, Direct>();
    for (const id of ids) {
      const item = direct.get(id);
      if (!item) { result.set(id, NO_MODEL); continue; }
      let basedOn: string | null = null;
      for (const sourceId of wanted.get(id) ?? []) {
        const label = sources.get(sourceId)?.model.label ?? null;
        if (label && label !== item.model.label) { basedOn = label; break; }
      }
      result.set(id, { ...item.model, based_on: basedOn });
    }
    return result;
  }

  private directModels(ids: string[]): Map<string, Direct> {
    const all = this.loadModels(ids);
    const origin = (item: Direct): string | null => {
      const id = item.metadata.migrated_from_material_id ?? (item.metadata.style_preset_example ? item.metadata.source_material_id : null);
      return typeof id === 'string' && id ? id : null;
    };
    let frontier = [...all.values()];
    // shortcut: follow at most eight copy generations, raise this only if real provenance chains need more.
    for (let depth = 0; depth < 8; depth++) {
      const nextIds = [...new Set(frontier.filter(item => !item.model.label).map(origin).filter((id): id is string => id !== null && !all.has(id)))];
      if (!nextIds.length) break;
      const next = this.loadModels(nextIds);
      for (const [id, item] of next) all.set(id, item);
      frontier = [...next.values()];
    }
    const out = new Map<string, Direct>();
    for (const id of ids) {
      const item = all.get(id);
      if (!item) continue;
      let source = item;
      const visited = new Set([id]);
      while (!source.model.label) {
        const sourceId = origin(source), next = sourceId ? all.get(sourceId) : undefined;
        if (!sourceId || visited.has(sourceId) || !next || next.sha256 !== item.sha256) break;
        visited.add(sourceId); source = next;
      }
      out.set(id, { ...item, model: source.model, derived_from: source.derived_from });
    }
    return out;
  }

  private loadModels(ids: string[]): Map<string, Direct> {
    const db = this.store.db, out = new Map<string, Direct>();
    const complete = ['material_lineages', 'graph_node_runs', 'graph_provider_tasks', 'workflow_document_revisions'].every(table => this.store.hasTable(table));
    const metaRun = "CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json,'$.node_run_id') END";
    const metaWorkflow = "CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json,'$.workflow_id') END";
    const metaRevision = "CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json,'$.workflow_revision') END";
    const sql = complete ? `SELECT m.material_id, m.sha256, m.metadata_json, l.derived_from, l.input_bindings, p.provider,
        CASE WHEN json_valid(p.receipt_json) THEN json_extract(p.receipt_json,'$.runninghub_workflow_id') END AS cloud_id,
        CASE WHEN json_valid(p.receipt_json) THEN COALESCE(json_extract(p.receipt_json,'$.runninghub_site.region'), CASE WHEN json_extract(p.receipt_json,'$.context.inline.target') = 'local' THEN 'local' END) END AS region,
        CASE WHEN json_valid(p.receipt_json) THEN CASE WHEN json_extract(p.receipt_json,'$.submit_mode') = 'inline' THEN json_extract(p.receipt_json,'$.inline_graph_ref.kind')
          WHEN json_extract(p.receipt_json,'$.context.inline.submit_mode') = 'inline' THEN json_extract(p.receipt_json,'$.context.inline.inline_graph_ref.kind') END END AS inline_kind,
        CASE WHEN json_valid(p.receipt_json) THEN CASE WHEN json_extract(p.receipt_json,'$.submit_mode') = 'inline' THEN json_extract(p.receipt_json,'$.inline_graph_ref.binding_id')
          WHEN json_extract(p.receipt_json,'$.context.inline.submit_mode') = 'inline' THEN json_extract(p.receipt_json,'$.context.inline.inline_graph_ref.binding_id') END END AS inline_binding,
        w.name AS workflow_name
      FROM materials_v2 m
      LEFT JOIN material_lineages l ON l.material_id = m.material_id
      LEFT JOIN graph_node_runs r ON r.node_run_id = COALESCE(${metaRun}, l.produced_by)
      LEFT JOIN graph_provider_tasks p ON p.node_run_id = r.node_run_id
      LEFT JOIN workflow_document_revisions w ON w.project_id = COALESCE(r.project_id, m.project_id) AND w.workflow_id = COALESCE(p.workflow_id, ${metaWorkflow}) AND w.revision = COALESCE(p.workflow_revision, ${metaRevision})
      WHERE m.material_id IN (${placeholders(ids.length)}) ORDER BY m.material_id, l.lineage_id`
      : `SELECT m.material_id, m.sha256, m.metadata_json, NULL AS derived_from, NULL AS input_bindings, NULL AS provider, NULL AS cloud_id, NULL AS region, NULL AS inline_kind, NULL AS inline_binding, NULL AS workflow_name FROM materials_v2 m WHERE m.material_id IN (${placeholders(ids.length)})`;
    const rows = db.prepare(sql).all(...ids) as Array<{ material_id: string; sha256: string; metadata_json: string; derived_from: string | null; input_bindings: string | null; provider: string | null; cloud_id: unknown; region: unknown; inline_kind?: unknown; inline_binding?: unknown; workflow_name: string | null }>;
    for (const row of rows) {
      if (out.has(row.material_id)) continue;
      out.set(row.material_id, { sha256: row.sha256, model: this.modelOf(row, parseObject(row.metadata_json)), derived_from: editSourcesFirst(row.input_bindings ? parseObject(row.input_bindings) : null, parseIds(row.derived_from)), metadata: parseObject(row.metadata_json) });
    }
    return out;
  }

  private modelOf(row: { provider: string | null; cloud_id: unknown; region: unknown; inline_kind?: unknown; inline_binding?: unknown; workflow_name: string | null }, metadata: Record<string, unknown>): MediaInfoModelData {
    const region = row.region === 'cn' || row.region === 'international' || row.region === 'local' ? row.region : null;
    const cloud = row.cloud_id === null || row.cloud_id === undefined ? null : String(row.cloud_id);
    let hint: MediaBindingHint | null | undefined = null;
    const inline = (row.inline_kind === 'image' || row.inline_kind === 'video') && typeof row.inline_binding === 'string' && row.inline_binding ? { kind: row.inline_kind as 'image' | 'video', binding_id: row.inline_binding } : undefined;
    // A local inline binding has no cloud workflow id; its receipt names the binding itself.
    if ((cloud || (region === 'local' && inline)) && region && this.bindingResolver) { try { hint = this.bindingResolver(cloud ?? '', region, inline); } catch { hint = null; } }
    const named = row.workflow_name ?? hint?.title ?? null;
    const label = mediaModelLabel({ logical_workflow_id: hint?.logical_workflow_id ?? null, workflow_name: named });
    if (label) return { label, detail: named, id: cloud, site: region, mode: hint?.mode ?? null, based_on: null, source: row.workflow_name ? 'workflow_name' : 'frozen_node' };
    const pipeline = metadata.adapter === 'comfyui' && typeof metadata.pipeline === 'string' ? metadata.pipeline : null;
    if (pipeline && LOCAL_PIPELINE_LABELS[pipeline]) return { label: LOCAL_PIPELINE_LABELS[pipeline]!, detail: `本机 ComfyUI · ${pipeline}`, id: pipeline, site: 'local', mode: null, based_on: null, source: 'adapter_metadata' };
    if (typeof metadata.model === 'string' && metadata.model.trim()) {
      const model = metadata.model.trim();
      return { label: TOOL_MODEL_LABELS[model] ?? model, detail: `本机工具 · ${model}${typeof metadata.operation === 'string' ? ` · ${metadata.operation}` : ''}`, id: typeof metadata.operation === 'string' ? metadata.operation : null, site: 'local', mode: null, based_on: null, source: 'tool' };
    }
    const tool = typeof metadata.type_id === 'string' ? LOCAL_TOOL_NAMES.get(metadata.type_id) : undefined;
    if (tool) return { label: tool, detail: `本机处理 · ${String(metadata.type_id)}`, id: String(metadata.type_id), site: 'local', mode: null, based_on: null, source: 'tool' };
    return NO_MODEL;
  }

  // ---- output ----
  private build(base: Base, facts: MediaFacts | null, model: MediaInfoModelData, probe: MediaInfoProbe, note: string | null): MediaInfo {
    const geometry = facts ? aspectOfSize(facts.width, facts.height) : null, video = base.kind === 'video';
    return {
      material_id: base.material_id, kind: base.kind, mime_type: base.mime_type, size_bytes: base.size_bytes,
      width: facts?.width ?? null, height: facts?.height ?? null,
      aspect: geometry?.aspect ?? null, aspect_exact: geometry?.aspect_exact ?? null, aspect_reduced: geometry?.aspect_reduced ?? null, megapixels: geometry?.megapixels ?? null,
      resolution_label: video && facts ? videoResolutionLabel(facts.width, facts.height) : null,
      duration_seconds: video && facts?.duration_seconds != null ? Math.round(facts.duration_seconds * 1000) / 1000 : null, fps: video ? facts?.fps ?? null : null,
      codec: video ? facts?.codec ?? null : null, model, probe, probe_note: note,
    };
  }
}

/**
 * The binding hint resolver the Runtime wires in: matches a receipt's cloud workflow id and site to the configured image and video bindings (their
 * explicit `logical_workflow_id`, mode and title). The configuration is read again at most every 30 seconds; a broken configuration gives no hint, the
 * frozen workflow-library name still labels the material.
 */
export function workspaceBindingHints(images: { configuredBindings(): ReadonlyArray<{ binding_id: string; cloud_workflow_id?: string | undefined; region: 'cn' | 'international' | 'local'; logical_workflow_id?: string | undefined; mode: string; title: string; submit_mode?: string | undefined }> },
  videos: { configuredBindings(): ReadonlyArray<{ binding_id: string; cloud_workflow_id?: string | undefined; region: 'cn' | 'international' | 'local'; logical_workflow_id?: string | undefined; input_mode?: string | undefined; title: string; submit_mode?: string | undefined }> },
  now: () => number = Date.now): MediaBindingResolver {
  let loadedAt = Number.NEGATIVE_INFINITY, hints = new Map<string, MediaBindingHint>();
  // An inline binding shares its carrier id with other inline bindings, so it is keyed by its own identity; a receipt says which binding it ran.
  const key = (binding: { binding_id: string; cloud_workflow_id?: string | undefined; region: string; submit_mode?: string | undefined }, kind: 'image' | 'video') =>
    binding.submit_mode === 'inline' ? `${binding.region}:inline:${kind}:${binding.binding_id}` : `${binding.region}:${binding.cloud_workflow_id}`;
  return (cloudWorkflowId, region, inline) => {
    if (now() - loadedAt > 300_000) {
      const next = new Map<string, MediaBindingHint>();
      try { for (const binding of videos.configuredBindings()) next.set(key(binding, 'video'), { logical_workflow_id: binding.logical_workflow_id, mode: binding.input_mode ?? 'first_frame', title: binding.title }); } catch { /* no video hints */ }
      try { for (const binding of images.configuredBindings()) next.set(key(binding, 'image'), { logical_workflow_id: binding.logical_workflow_id, mode: binding.mode, title: binding.title }); } catch { /* no image hints */ }
      hints = next; loadedAt = now();
    }
    return hints.get(inline ? `${region}:inline:${inline.kind}:${inline.binding_id}` : `${region}:${cloudWorkflowId}`);
  };
}
