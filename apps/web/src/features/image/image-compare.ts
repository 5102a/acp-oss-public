import type { ImageWorkspaceView } from '@acp/contract/image';
import type { ReferenceImage, ReferenceList } from './image-reference.ts';

/** Pure helpers of the image workspace's side-by-side comparison and edit-source choice. Viewing and choosing here never selects or submits. */
export type ImageCandidate = ImageWorkspaceView['candidates'][number];
export const ZOOM_LEVELS = ['fit', 0.5, 1, 2] as const;
export type Zoom = typeof ZOOM_LEVELS[number];
export const zoomLabel = (zoom: Zoom) => zoom === 'fit' ? '适应窗口' : `${zoom * 100}%`;
export const imageUrl = (id: string) => '/api/materials/' + encodeURIComponent(id) + '/download';
export const REGION_LABEL: Record<string, string> = { cn: '国内站', international: '国际站', local: '本机' };

/** What the Runtime accepts as an edit source (image-workspace-service prepare): an image of this project, including candidates and uploads, or a public one. */
export const SOURCE_NOTE = '可选本作品候选、本项目已登记的图片或资产库图片，也可把本地图片上传到本项目后选用；其他项目的过程候选不会列出，明确选入资产库后可复用。Runtime 准备编辑时会再核对归属、类型和实际文件 SHA。选源图只是准备输入，不代表认可。';

/** Candidates arrive newest first; #1 is the oldest, so a number never changes when new candidates arrive. */
export function candidateNumber(view: ImageWorkspaceView, nodeRunId: string): number {
  const index = view.candidates.findIndex(candidate => candidate.node_run_id === nodeRunId);
  return index < 0 ? 0 : view.candidates.length - index;
}

/** Only a candidate of this very workspace; an id from another workspace finds nothing. */
export function pickCandidate(view: ImageWorkspaceView, nodeRunId: string | null): ImageCandidate | null {
  return nodeRunId ? view.candidates.find(candidate => candidate.node_run_id === nodeRunId) ?? null : null;
}

export const isWorking = (view: ImageWorkspaceView, candidate: ImageCandidate) => view.selected_material_id === candidate.material_id;
export function candidateLabel(view: ImageWorkspaceView, candidate: ImageCandidate): string {
  return `候选 #${candidateNumber(view, candidate.node_run_id)} · ${candidate.source_material_id ? '编辑版本' : '生成版本'}${isWorking(view, candidate) ? ' · 当前工作版' : ''}`;
}

/** Left: the current working version (else the newest); right: the newest other candidate. */
export function defaultPair(view: ImageWorkspaceView): [string | null, string | null] {
  const left = view.candidates.find(candidate => isWorking(view, candidate)) ?? view.candidates[0];
  return [left?.node_run_id ?? null, view.candidates.find(candidate => candidate !== left)?.node_run_id ?? null];
}

/** The pair actually shown: each chosen id while it is still a candidate of this workspace, else the default; never one candidate twice. */
export function comparePair(view: ImageWorkspaceView, chosen: readonly [string | null, string | null]): [ImageCandidate | null, ImageCandidate | null] {
  const fallback = defaultPair(view);
  const left = pickCandidate(view, chosen[0]) ?? pickCandidate(view, fallback[0]);
  const right = pickCandidate(view, chosen[1]) ?? pickCandidate(view, fallback[1]);
  return [left, right && right !== left ? right : view.candidates.find(candidate => candidate !== left) ?? null];
}

export const referenceLabel = (image: ReferenceImage) => `${image.scope === 'project' ? '本项目图片' : '资产库图片'}「${image.name}」`;

/** The real source recorded by the run: text generation, or the exact image the edit started from. */
export function sourceText(view: ImageWorkspaceView, candidate: ImageCandidate, references: ReferenceList | null = null): string {
  if (!candidate.source_material_id) return '文字生成';
  const source = view.candidates.find(item => item.material_id === candidate.source_material_id);
  if (source) return `编辑自候选 #${candidateNumber(view, source.node_run_id)}`;
  const image = references?.project_id === view.project_id ? references.images.find(item => item.material_id === candidate.source_material_id) : undefined;
  return image ? `编辑自${referenceLabel(image)}` : `编辑自素材 ${candidate.source_material_id}`;
}

/** This workspace's successful candidates, one entry per image. */
export function editSources(view: ImageWorkspaceView): ImageCandidate[] {
  const seen = new Set<string>();
  return view.candidates.filter(candidate => !seen.has(candidate.material_id) && Boolean(seen.add(candidate.material_id)));
}

/** The registered images offered besides the candidates, split by scope; only a list read for this very work counts. */
export function referenceOptions(view: ImageWorkspaceView, references: ReferenceList | null): { project: ReferenceImage[]; public: ReferenceImage[] } {
  const candidates = new Set(view.candidates.map(candidate => candidate.material_id));
  const images = references?.project_id === view.project_id ? references.images.filter(image => !candidates.has(image.material_id)) : [];
  return { project: images.filter(image => image.scope === 'project'), public: images.filter(image => image.scope === 'public') };
}

/** Why an edit from this source would not be sent; null for text generation, a candidate of the open work, or an image listed for it. */
export function sourceProblem(view: ImageWorkspaceView | null, projectId: string | null, source: string | null, references: ReferenceList | null = null): string | null {
  if (!source) return null;
  if (!view || view.project_id !== projectId) return '作品还在读取，暂不能确认源图';
  if (view.candidates.some(candidate => candidate.material_id === source)) return null;
  if (references?.project_id !== projectId) return '可选图片还在读取，暂不能确认源图';
  return references.images.some(image => image.material_id === source) ? null : '这张源图不在本作品可选的图片中（本作品候选、本项目或资产库图片），Runtime 会拒绝这次编辑；请重新选择源图';
}

/** One zoom for both sides: fit inside the viewer, or a factor of the image's own pixel size. */
export function zoomStyle(zoom: Zoom, natural?: { width: number; height: number }): { width?: number; maxWidth: string; maxHeight: string } {
  if (zoom === 'fit') return { maxWidth: '100%', maxHeight: '100%' };
  return { ...(natural ? { width: Math.round(natural.width * zoom) } : {}), maxWidth: 'none', maxHeight: 'none' };
}

type Scrollable = { scrollLeft: number; scrollTop: number; scrollWidth: number; scrollHeight: number; clientWidth: number; clientHeight: number };
/** Where the other viewer should scroll to show the same relative spot; null when it is already there (which also ends the echo). */
export function syncedScroll(from: Scrollable, to: Scrollable): { left: number; top: number } | null {
  const ratio = (offset: number, size: number, client: number) => size > client ? offset / (size - client) : 0;
  const left = ratio(from.scrollLeft, from.scrollWidth, from.clientWidth) * Math.max(0, to.scrollWidth - to.clientWidth);
  const top = ratio(from.scrollTop, from.scrollHeight, from.clientHeight) * Math.max(0, to.scrollHeight - to.clientHeight);
  return Math.abs(to.scrollLeft - left) < 1 && Math.abs(to.scrollTop - top) < 1 ? null : { left, top };
}
