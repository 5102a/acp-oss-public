/** Request bookkeeping of the image workspace, pure so its guarantees are testable without a browser. */
import { IMAGE_ASPECT_MESSAGE, IMAGE_ASPECT_VALUES, IMAGE_WORK_CAP_FIX, type ImageAspect, type ImageBindingCatalog, type ImageWorkspaceView, type PrepareImageCandidateInput } from '@acp/contract/image';

type Binding = ImageBindingCatalog['bindings'][number];
export type ImageMode = Binding['mode'];
export const IMAGE_MODE_LABEL: Record<ImageMode, string> = { generate: '生成', edit: '编辑', local_edit: '局部编辑', upscale: '超清放大' };
export type ImageCreationStep = 'idea' | 'parameters' | 'results';

export function imageInitialStep(view: ImageWorkspaceView): ImageCreationStep {
  return view.candidates.length || view.jobs.length || view.prepared.length || view.generation.in_flight ? 'results' : 'idea';
}

export function imageToolAvailability(bindings: readonly Binding[] | null, localEditIds: readonly string[], upscaleIds: readonly string[]) {
  return {
    publicLocalEdit: bindings?.some(item => item.mode === 'local_edit' && item.ready && localEditIds.includes(item.binding_id)) ?? false,
    nativeLocalEdit: bindings !== null && localEditIds.some(id => !bindings.some(item => item.binding_id === id)),
    upscale: bindings?.some(item => item.mode === 'upscale' && item.ready && upscaleIds.includes(item.binding_id)) ?? false,
  };
}

export const ASPECT_LABEL: Record<ImageAspect, string> = { '9:16': '9:16 竖屏', '16:9': '16:9 横屏', '1:1': '1:1 方形' };
export function imageFrame(aspect: ImageAspect | null, source: string | null, sourceAspect: ImageAspect | null): ImageAspect | null {
  return source ? sourceAspect ?? aspect : aspect ?? '16:9';
}

/** Reusing a candidate fills prompt, original source and frame back in; the site is chosen again automatically at the next submit. */
export function reusedImageParameters(candidate: ImageWorkspaceView['candidates'][number]) {
  return { prompt: candidate.prompt, source: candidate.source_material_id, aspect: candidate.aspect,
    notice: '已填入此版提示词、原源图和画幅；尚未提交生成，站点会在提交时自动选择。' };
}

export type SitePick = { binding: Binding; reason: string; detail: string } | { binding: null; reason: string; detail: string };
const REGIONS = [['international', '国际站'], ['cn', '国内站'], ['local', '本机']] as const;

/**
 * The Runtime orders cloud bindings by available paid points; this machine remains the last fallback. A site takes part only
 * when its binding of this mode is ready and (once the frame is known) can produce that frame. Two ready bindings of one site stay an ambiguity the page
 * does not resolve, because it must not pick a model for the user.
 * `reason` is what is recorded on the candidate as `site_reason`; it depends only on the chosen binding so a retried request keeps an identical body.
 * `detail` is the longer sentence shown on the page.
 */
export function chooseSite(bindings: readonly Binding[], mode: ImageMode, aspect: ImageAspect | null): SitePick {
  const ofMode = bindings.filter(item => item.mode === mode), notes: string[] = [];
  const chosen: Array<{ binding: Binding; region: string }> = [];
  const what = IMAGE_MODE_LABEL[mode];
  const regions = [...new Set([...ofMode.filter(item => item.ready && item.region !== 'local').map(item => item.region), ...REGIONS.map(([region]) => region)])];
  for (const region of regions) {
    const label = REGIONS.find(([value]) => value === region)![1];
    const inRegion = ofMode.filter(item => item.region === region), ready = inRegion.filter(item => item.ready);
    const fits = ready.filter(item => !aspect || item.aspects.includes(aspect));
    // An ambiguous last fallback never blocks a cloud site already chosen: this machine just takes no part.
    if (fits.length > 1 && region === 'local' && chosen.length) { notes.push(`本机有 ${fits.length} 个同类方案都已就绪，不作后备`); continue; }
    if (fits.length > 1) {
      const why = `${label}有 ${fits.length} 个同类方案都已就绪（${fits.map(item => item.binding_id).join('、')}），页面不替你选模型，请让 Agent 指定其中一个`;
      return { binding: null, reason: why, detail: why };
    }
    if (fits[0]) chosen.push({ binding: fits[0], region: label });
    // A capability with no local binding says nothing about this machine: the two sites' notes stay exactly as they were.
    else if (region !== 'local' || inRegion.length) notes.push(!inRegion.length ? `${label}没有对应方案` : !ready.length ? `${label}暂不可用（${inRegion.map(item => item.reason).join('；').slice(0, 120)}）` : `${label}出不了 ${aspect} 画幅`);
  }
  const first = chosen[0];
  if (!first) {
    const why = ofMode.length ? `没有可用的${what}方案：${notes.join('；')}` : `没有登记${what}方案`;
    return { binding: null, reason: why, detail: ofMode.length ? '当前没有可用的生成资源，请检查生成额度或稍后重试' : why };
  }
  const local = first.binding.region === 'local';
  return { binding: first.binding,
    reason: local ? `本机后备：${first.binding.binding_id}（云端没有可用的同类方案）` : `按当前可用积分优先使用 ${first.binding.binding_id}`,
    detail: local ? '生成资源已就绪' : '生成资源已就绪，自动优先使用可用积分更多的账号' };
}

export function siteLabel(binding: Pick<Binding, 'region'> | null): string {
  return binding ? (binding.region === 'international' ? '国际站' : binding.region === 'local' ? '本机' : '国内站') : '';
}

export type AspectChoice = { value: ImageAspect; label: string; disabled: boolean; reason: string };
/**
 * The frames offered for the next image. A frame no ready site can produce is shown disabled with the reason; an edit follows its source, so a source with a recorded
 * frame locks the choice to it.
 */
export function aspectChoices(bindings: readonly Binding[], mode: ImageMode, lockedTo: ImageAspect | null): AspectChoice[] {
  const ready = bindings.filter(item => item.mode === mode && item.ready);
  return IMAGE_ASPECT_VALUES.map(value => {
    if (lockedTo && value !== lockedTo) return { value, label: ASPECT_LABEL[value], disabled: true, reason: `编辑沿用源图画幅 ${lockedTo}` };
    const can = ready.some(item => item.aspects.includes(value));
    return { value, label: ASPECT_LABEL[value], disabled: !can, reason: can ? '' : ready.length ? `当前可用方案出不了 ${value}` : '暂无可用方案' };
  });
}

export function imageCandidateRequest(binding: Binding, fields: { prompt: string; aspect: ImageAspect | null; source: string | null; mask: string | null; siteReason: string }): Omit<PrepareImageCandidateInput, 'idempotency_key'> {
  if (!binding.ready) throw new Error(binding.reason || '当前云端方案尚未就绪');
  if (!fields.aspect) throw new Error(IMAGE_ASPECT_MESSAGE);
  if (!binding.aspects.includes(fields.aspect)) throw new Error(`当前方案出不了 ${fields.aspect} 画幅`);
  if (binding.mode !== 'generate' && !fields.source) throw new Error('先选择源图');
  if (binding.mode === 'local_edit' && !fields.mask) throw new Error('先选择与源图同尺寸的黑白 PNG 蒙版');
  const prompt = binding.mode === 'upscale' ? '超清放大' : fields.prompt.trim();
  if (!prompt) throw new Error('先填写图片描述或修改要求');
  return { binding_id: binding.binding_id, prompt, aspect: fields.aspect, site_reason: fields.siteReason,
    ...(binding.mode !== 'generate' ? { source_material_id: fields.source! } : {}), ...(binding.mode === 'local_edit' ? { mask_material_id: fields.mask! } : {}) };
}

/** What the "已用 n/12" line shows. Coins and the estimate come from the Runtime only when it sends them. */
export function imageUsage(generation: ImageWorkspaceView['generation'], binding: Binding | null) {
  const estimate = binding?.estimate ?? generation.estimate ?? null;
  return { used: generation.used, cap: generation.cap, inFlight: generation.in_flight, remaining: generation.remaining, coinsTotal: generation.coins_total ?? null,
    estimate: estimate ? { coins: estimate.per_image_coins, basis: estimate.basis, label: '下一张' } : null };
}
export const capReached = (generation: Pick<ImageWorkspaceView['generation'], 'remaining'>): string | null => generation.remaining <= 0 ? IMAGE_WORK_CAP_FIX : null;

export type HeldRequest = { value: string; key: string };

/** The idempotency key of one prepare body: kept (in this tab, else as saved for this work) while the body is unchanged, so a retry after a network error or a reload replays the same candidate; a changed body is a new request. */
export function heldRequest(held: HeldRequest | null, saved: string | null, value: string, newKey: () => string): HeldRequest {
  let current = held;
  if (!current) try { current = JSON.parse(saved ?? 'null') as HeldRequest | null; } catch { current = null; }
  return current && current.value === value && typeof current.key === 'string' && current.key ? current : { value, key: newKey() };
}

/** A confirmed enhancement failure precedes media submission; an unanswered generation request still needs reconciliation. */
export function generateFailure(error: unknown): string {
  const failure = error as { httpStatus?: unknown; message?: unknown; fix?: unknown; details?: { stage?: unknown; generation_submitted?: unknown; enhancement_id?: unknown } } | null;
  const text = typeof failure?.message === 'string' && failure.message ? failure.message : String(error);
  if (failure?.details?.stage === 'prompt_enhancement' && failure.details.generation_submitted === false)
    return `${text}。原输入与已有产物保留，未提交图片生成。${typeof failure.fix === 'string' ? failure.fix : ''}${typeof failure.details.enhancement_id === 'string' ? ` 增强记录：${failure.details.enhancement_id}` : ''}`;
  if (typeof failure?.httpStatus === 'number' && failure.httpStatus >= 400 && failure.httpStatus < 500) return text;
  return `结果未知：${text}。候选可能已经提交；用相同内容重试会沿用同一请求键，不会重复生成；修改提示词、画幅、源图或蒙版会成为新的请求。`;
}

/** Only the newest read of the work still open may land; a slower read of an earlier moment or of another work is dropped. */
export function latestReads<T extends { project_id: string }>(openWork: () => string | null, land: (value: T) => void) {
  let seq = 0;
  return async (id: string, read: () => Promise<T>) => {
    const request = ++seq, value = await read();
    if (request === seq && openWork() === id && value.project_id === id) land(value);
  };
}
