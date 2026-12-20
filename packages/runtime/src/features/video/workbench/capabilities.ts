import { WorkbenchCapabilities, type WorkbenchCapabilityId } from '@acp/contract';
import type { ImageWorkspaceService } from '../../image/workspace-service.ts';
import type { VideoWorkspaceService } from './video-workspace-service.ts';
import { localGpuEnabled } from '../../../system/local-gpu.ts';

type Entry = { available: boolean; reason: string; binding_ids: string[] };
type Catalog<T> = { ok: true; items: T[] } | { ok: false; why: string };

/**
 * Which creation entries the product can offer right now (docs/product-spec.md 4.3: an entry stays hidden until its route is found). Derived only from the bindings the
 * Runtime itself reports as ready (the same catalogs the workbench lists show); nothing is probed beyond them and no local GPU route is ever counted while
 * ACP_LOCAL_GPU_ENABLED is off. An entry whose catalog cannot be read is unavailable with the reason, never guessed.
 */
export class WorkbenchCapabilityService {
  constructor(private readonly images: Pick<ImageWorkspaceService, 'catalog' | 'regionEditBindings'>, private readonly videos: Pick<VideoWorkspaceService, 'catalog' | 'depthBindings'>,
    private readonly localGpu: () => boolean = localGpuEnabled) {}

  private async read<T>(load: () => Promise<{ bindings: T[] }>): Promise<Catalog<T>> {
    try { return { ok: true, items: (await load()).bindings }; }
    catch (error) { return { ok: false, why: error instanceof Error ? error.message.slice(0, 160) : '绑定目录读取失败' }; }
  }
  private entry<T extends { binding_id: string; ready: boolean; reason: string }>(catalog: Catalog<T>, pick: (item: T) => boolean, none: string): Entry {
    if (!catalog.ok) return { available: false, reason: `读取绑定失败：${catalog.why}`, binding_ids: [] };
    const matching = catalog.items.filter(pick), ready = matching.filter(item => item.ready);
    // A local binding (this machine's ComfyUI) is counted apart so the line stays true: it is not a cloud binding.
    const local = ready.filter(item => (item as { region?: string }).region === 'local').length;
    if (ready.length) return { available: true, reason: local ? `${ready.length - local} 个云端绑定、${local} 个本机绑定已就绪` : `${ready.length} 个云端绑定已就绪`, binding_ids: ready.map(item => item.binding_id) };
    return { available: false, reason: matching.length ? `没有就绪的绑定：${matching.map(item => `${item.binding_id}（${item.reason.slice(0, 80)}）`).join('；')}` : none, binding_ids: [] };
  }

  async get(): Promise<WorkbenchCapabilities> {
    const [images, edits, videos, depth] = await Promise.all([
      this.read(() => this.images.catalog()), this.read(() => this.images.regionEditBindings()), this.read(() => this.videos.catalog()), this.read(() => this.videos.depthBindings())]);
    const gpu = this.localGpu();
    const nativeEdit = this.entry(edits, () => true, '没有登记原生局部编辑（蒙版）绑定');
    const publicEdit = this.entry(images, item => (item as { mode?: string }).mode === 'local_edit', '没有登记公开局部编辑（蒙版）绑定');
    const localEditIds = [...nativeEdit.binding_ids, ...publicEdit.binding_ids];
    const depthMotion = this.entry(depth, () => true, '没有登记动作迁移云端绑定（深度）');
    const publicMotion = this.entry(videos, item => (item as { input_mode?: string }).input_mode === 'reference_video', '没有登记公开 RGB 动作迁移绑定');
    const motionIds = [...depthMotion.binding_ids, ...publicMotion.binding_ids];
    const entries: Record<WorkbenchCapabilityId, Entry> = {
      text_to_image: this.entry(images, item => (item as { mode?: string }).mode === 'generate', '没有登记文生图绑定'),
      image_edit: this.entry(images, item => (item as { mode?: string }).mode === 'edit', '没有登记图片编辑绑定'),
      image_local_edit: { available: localEditIds.length > 0, binding_ids: localEditIds, reason: localEditIds.length ? `${localEditIds.length} 个云端局部编辑绑定已就绪；输出须试看` : `${nativeEdit.reason}；${publicEdit.reason}` },
      first_frame_video: this.entry(videos, item => (item as { input_mode?: string }).input_mode === 'first_frame', '没有登记首帧视频绑定'),
      text_to_video: this.entry(videos, item => (item as { input_mode?: string }).input_mode === 'text', '没有登记纯文本视频绑定'),
      motion_transfer: { available: motionIds.length > 0, binding_ids: motionIds, reason: motionIds.length ? `${motionIds.length} 个云端动作参考绑定已就绪；输出须试看` : `${depthMotion.reason}；${publicMotion.reason}` },
      upscale: this.entry(images, item => (item as { mode?: string }).mode === 'upscale', '没有登记云端放大绑定'),
    };
    return WorkbenchCapabilities.parse({ local_gpu_enabled: gpu, entries });
  }
}
