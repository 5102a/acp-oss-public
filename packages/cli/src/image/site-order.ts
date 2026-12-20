import { PlatformError } from '@acp/contract';
import { RuntimeUnavailable } from '../runtime-retry.ts';

/**
 * Where an image or video run goes (docs/product-spec.md 4.4): the international site first, then the cn site, and this machine's own ComfyUI (`local`) only as the last
 * fallback. Shared by `image-workspace run` and `video-workspace run`. The order only decides between bindings that are already ready and of the same mode; it never swaps a
 * model or a route. A caller who pins a binding or a region (`region: "local"` included) gets exactly that one, with no fallback.
 */
export type Region = 'international' | 'cn' | 'local';
export const SITE_ORDER: readonly Region[] = ['international', 'cn', 'local'];
/** How a region is named to the user in the plan's reasons. */
const placeName = (region: Region) => region === 'local' ? '本机' : region === 'cn' ? '国内站' : '国际站';
export interface SiteBinding { binding_id: string; region: Region; ready: boolean; reason: string }
export interface SitePlan<B extends SiteBinding> {
  /** The sites to try in order; the first one is used now, the rest only after a definitive refusal. */
  order: B[];
  /** Why the first one was chosen (recorded on the candidate as `site_reason`). */
  reason: string;
}
const unavailable = (message: string, fix: string): never => { throw new PlatformError('ADAPTER_UNAVAILABLE', message, fix, 503); };

/**
 * `bindings` are the catalog entries of the requested mode (generate/edit, first frame/text). `explicit` is a binding the caller pinned by id, `region` a region the caller pinned:
 * either one disables the fallback (the caller chose the site). Without a pin, each region needs exactly one ready binding to take part; two ready bindings in one region stay an
 * ambiguity and are refused, because the Runtime cannot tell which model the caller meant. Image catalogs pass catalogOrder to use the Runtime's current credit ranking.
 */
export function planSites<B extends SiteBinding>(bindings: readonly B[], pin: { explicit?: B | undefined; region?: Region | undefined }, listCommand: string, what = '图片', catalogOrder = false): SitePlan<B> {
  if (pin.explicit) {
    if (!pin.explicit.ready) return unavailable(pin.explicit.reason, `运行 ${listCommand}；明确选择对应模式/区域的binding_id，不自动换模型或路线。`);
    return { order: [pin.explicit], reason: pin.explicit.region === 'local' ? '按调用方指定的 binding_id 使用本机 ComfyUI' : `按调用方指定的 binding_id 使用 ${pin.explicit.region} 站点` };
  }
  const usable = bindings.filter(binding => !pin.region || binding.region === pin.region), order: B[] = [], notes: string[] = [];
  const regions = catalogOrder ? [...new Set([...usable.filter(b => b.ready && b.region !== 'local').map(b => b.region), ...SITE_ORDER])] : SITE_ORDER;
  for (const region of regions) {
    const inRegion = usable.filter(binding => binding.region === region), ready = inRegion.filter(binding => binding.ready);
    // An ambiguous last fallback never blocks a cloud site already chosen: this machine just takes no part (it would only be reached after both sites refused).
    if (ready.length > 1 && region === 'local' && order.length) { notes.push(`本机有 ${ready.length} 个同模式${what}绑定都已就绪（${ready.map(b => b.binding_id).join('、')}），不作后备`); continue; }
    if (ready.length > 1) return unavailable(`${region === 'local' ? '本机' : region + ' 站点'}有 ${ready.length} 个同模式${what}绑定都已就绪（${ready.map(b => b.binding_id).join('、')}），不能替你选模型`,
      `运行 ${listCommand}；用 binding_id 明确选择其中一个。`);
    if (ready[0]) order.push(ready[0]);
    // A machine without a local binding for this capability says nothing about it: the messages of the two sites stay as they were.
    else if (region !== 'local' || inRegion.length) notes.push(inRegion.length ? `${region === 'local' ? '本机' : region + ' 站点'}未就绪（${inRegion.map(b => b.reason).join('；').slice(0, 160)}）` : `${region} 站点没有对应绑定`);
  }
  if (!order.length) return unavailable(`没有就绪的${what}绑定：${notes.join('；')}`, `运行 ${listCommand}；核对绑定、所有权与凭据，不自动换模型或路线。`);
  const first = order[0]!;
  const reason = pin.region ? (first.region === 'local' ? '按调用方指定的 region 使用本机 ComfyUI' : `按调用方指定的 region 使用 ${first.region} 站点`)
    : catalogOrder && first.region !== 'local' ? `按当前可用积分优先使用 ${first.binding_id}（${first.region}）`
    : first.region === 'international' ? `国际站优先：${first.binding_id} 已就绪${order[1] ? `（${placeName(order[1].region)} ${order[1].binding_id} 只作后备）` : ''}`
    : first.region === 'local' ? `本机后备：云端站点都没有就绪的绑定（${notes.join('；').slice(0, 200) || '没有对应绑定'}），改用本机 ComfyUI 的 ${first.binding_id}`
    : `国内站后备：${notes[0] ?? '国际站没有可用绑定'}`;
  return { order, reason };
}

/**
 * A refusal that happened before any provider task existed, so using the other site cannot double-spend or hide an outcome: the Runtime answered a 4xx or ADAPTER_UNAVAILABLE and
 * nothing was created. An unknown outcome (the Runtime unreachable, a lost answer, any 5xx other than ADAPTER_UNAVAILABLE) and every paid-gate refusal are NOT definitive.
 */
export function definitiveSiteRefusal(error: unknown): boolean {
  // Nobody answered (or the Runtime is draining): the request may have been delivered, so this says nothing about the site.
  if (!(error instanceof PlatformError) || error instanceof RuntimeUnavailable) return false;
  if (error.code.startsWith('PAID_') || error.code === 'IMAGE_WORK_CAP' || error.code === 'VALIDATION_FAILED' || error.code === 'RUNTIME_MAINTENANCE') return false;
  return error.code === 'ADAPTER_UNAVAILABLE' ? error.httpStatus === 503 : error.httpStatus >= 400 && error.httpStatus < 500;
}

export const fallbackReason = (from: SiteBinding, to: SiteBinding, error: PlatformError): string =>
  `${from.region === 'local' ? '本机' : from.region + ' 站点'}（${from.binding_id}）被明确拒绝（${error.code}：${error.message.slice(0, 120)}），改用 ${to.region === 'local' ? '本机' : to.region + ' 站点'}`;
