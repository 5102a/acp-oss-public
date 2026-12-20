import type { MaterialDescriptor } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

/**
 * A work may use its own process images and explicitly curated assets from other projects.
 * The Runtime re-checks ownership, type, MIME and the actual file SHA when it prepares the edit; listing and uploading here never prepare or submit.
 */
export const REFERENCE_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const REFERENCE_SOURCE = 'image-workbench-reference';
export type ReferenceImage = { material_id: string; scope: 'project' | 'public'; name: string; mime_type: string; sha256: string; created_at: string };
export type ReferenceList = { project_id: string; images: ReferenceImage[] };
export type ReferenceClient = Pick<HttpCreativePlatformApi, 'listMaterialsV2' | 'registerResumableMaterial'> & { assets: Pick<HttpCreativePlatformApi['assets'], 'listMaterialLibrary'> };
type KeyStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

const isImage = (material: MaterialDescriptor) => material.type_id === 'image' && material.mime_type.startsWith('image/');
function reference(material: MaterialDescriptor, scope: ReferenceImage['scope']): ReferenceImage {
  const name = typeof material.metadata_json.name === 'string' && material.metadata_json.name ? material.metadata_json.name : material.material_id;
  return { material_id: material.material_id, scope, name, mime_type: material.mime_type, sha256: material.sha256, created_at: material.created_at };
}

/** This project's images first, then public ones; anything of another project, or not an image, is left out. */
export function referenceImages(projectId: string, project: MaterialDescriptor[], all: MaterialDescriptor[]): ReferenceImage[] {
  const seen = new Set<string>(), images: ReferenceImage[] = [];
  for (const [list, scope] of [[project, 'project'], [all, 'public']] as const)
    for (const material of list)
      if (isImage(material) && material.project_id === (scope === 'project' ? projectId : null) && !seen.has(material.material_id)) {
        seen.add(material.material_id); images.push(reference(material, scope));
      }
  return images;
}

/** Project images use a stable cursor; cross-project references come only from the curated library. */
export async function loadReferences(client: Pick<ReferenceClient, 'listMaterialsV2' | 'assets'>, projectId: string): Promise<ReferenceList> {
  const pages = async (owner: string) => {
    const items: MaterialDescriptor[] = []; let before: MaterialDescriptor | undefined;
    for (;;) {
      const page = await client.listMaterialsV2(owner, 'image', { limit: 1000,
        ...(before ? { before_created_at: before.created_at, before_id: before.material_id } : {}) });
      const last = page.at(-1);
      if (before && last && (last.created_at > before.created_at || (last.created_at === before.created_at && last.material_id >= before.material_id)))
        throw new Error('素材分页没有前进；请核对Runtime版本，不重复读取同一页');
      items.push(...page);
      if (page.length < 1000) return items;
      before = last;
    }
  };
  const assets = async () => {
    const images: ReferenceImage[] = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await client.assets.listMaterialLibrary({ collection: 'assets', kind: 'image', offset, limit: 1000 }, false);
      images.push(...page.items.filter(item => item.sha256 && item.project_id !== projectId).map(item => ({ material_id: item.material_id, scope: 'public' as const, name: item.label, mime_type: item.mime_type, sha256: item.sha256!, created_at: item.created_at })));
      if (offset + page.items.length >= page.total || !page.items.length) return images;
    }
  };
  const [project, selected] = await Promise.all([pages(projectId), assets()]);
  return { project_id: projectId, images: [...referenceImages(projectId, project, []), ...selected] };
}

export function uploadProblem(file: { size: number; type: string }): string | null {
  if (!(REFERENCE_MIME as readonly string[]).includes(file.type)) return `只能上传 PNG、JPEG 或 WebP 图片（当前：${file.type || '未知类型'}）`;
  if (!file.size) return '文件是空的';
  if (file.size > MAX_REFERENCE_BYTES) return `图片 ${Math.ceil(file.size / 1024 / 1024)} MB，超过 ${MAX_REFERENCE_BYTES / 1024 / 1024} MB 上限`;
  return null;
}

export function droppedReference(files: ArrayLike<File>): { file: File; error?: never } | { file?: never; error: string } {
  if (files.length !== 1) return { error: '请一次拖入一张本地图片；不会读取网页链接或忽略多余文件。' };
  const file = files[0]!, error = uploadProblem(file);
  return error ? { error } : { file };
}

/**
 * Registers the file as an image of this project through the resumable SDK upload. The session is remembered per project, file name, size and SHA,
 * so retrying the same file after a lost response resumes or returns the same material instead of starting another upload.
 */
export async function uploadReference(client: Pick<ReferenceClient, 'registerResumableMaterial'>, projectId: string, file: Blob & { name: string }, keys: KeyStore | null): Promise<ReferenceImage> {
  const problem = uploadProblem(file);
  if (problem) throw Object.assign(new Error(problem), { httpStatus: 400 });
  const name = file.name.slice(0, 255) || 'reference-image', prefix = `acp-image-reference:${projectId}:${name}:${file.size}`;
  const resumeStore = keys ? {
    get: (sha256: string) => { try { return keys.getItem(`${prefix}:${sha256}`); } catch { return null; } },
    set: (sha256: string, uploadId: string) => { try { keys.setItem(`${prefix}:${sha256}`, uploadId); } catch { /* resume stays available within this call */ } },
    delete: (sha256: string) => { try { keys.removeItem(`${prefix}:${sha256}`); } catch { /* the Runtime expires stale sessions */ } },
  } : undefined;
  const material = await client.registerResumableMaterial({ type_id: 'image', mime_type: file.type, project_id: projectId, retention_class: 'project', name, source: REFERENCE_SOURCE },
    file, { resumeStore, cleanupOnComplete: true });
  if (material.project_id !== projectId || !isImage(material)) throw new Error('Runtime 返回的素材不属于本项目或不是图片，未选用；请在素材库核对');
  return reference(material, 'project');
}

/** A 4xx answer is a refusal; anything else may have registered the file, and uploading the same file again resumes or returns it. */
export function uploadFailure(error: unknown): string {
  const failure = error as { httpStatus?: unknown; message?: unknown } | null;
  const text = typeof failure?.message === 'string' && failure.message ? failure.message : String(error);
  if (typeof failure?.httpStatus === 'number' && failure.httpStatus >= 400 && failure.httpStatus < 500) return text;
  return `上传结果未知：${text}。再次选择同一文件会续传或取回已登记的图片，不会重复上传。`;
}

/** What a finished upload may still do: nothing once another work is open; join the list; become the source only if no other source was chosen meanwhile. */
export function uploadLanding(target: string, openWork: string | null, sourceAtStart: string | null, sourceNow: string | null): 'drop' | 'list' | 'select' {
  return openWork !== target ? 'drop' : sourceNow === sourceAtStart ? 'select' : 'list';
}

/** The new image joins the list of the work it was uploaded for, once. */
export function withReference(list: ReferenceList | null, projectId: string, image: ReferenceImage): ReferenceList {
  const images = list && list.project_id === projectId ? list.images.filter(item => item.material_id !== image.material_id) : [];
  return { project_id: projectId, images: [image, ...images] };
}
