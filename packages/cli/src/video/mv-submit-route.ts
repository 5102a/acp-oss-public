/**
 * How the shots of an MV run are submitted (docs/portable-workflows-inline-capabilities.md): the saved cloud workflow of the site (the default so far) or the platform's
 * own MV shot graph compiled for the site and submitted inline. The Runtime says where the inline route stands per site (`workflows inline-capabilities`, kind mv_shot:
 * pending until one real successful inline run of that site, qualified after it, drift when the site's node catalog or the compile rules changed since); this module turns that
 * state and the `--submit-mode` flag into one route per run. The route is frozen by the first prepare (project.json); a shot never moves between routes.
 */
import { MvRefusal, errorStatus, type MvDeps } from './mv-core.ts';
import { isLocalTarget, type MvSite, type MvTarget } from './mv-graph.ts';

export const MV_SUBMIT_MODES = ['auto', 'saved_id', 'inline', 'inline_probe'] as const;
export type MvSubmitMode = (typeof MV_SUBMIT_MODES)[number];
export type MvRouteMode = 'saved_id' | 'inline';

/** The part of the Runtime's capability entry this module needs. */
export interface MvInlineEntry {
  binding_id: string; state: 'qualified' | 'pending' | 'drift' | 'blocked'; ready: boolean; reason: string;
  carrier_workflow_id: string | null; expected_provider_prompt_sha256: string; compile_plan_sha256: string | null;
}
/** The route of a run: `probe` marks the nodes of the one run that qualifies an inline route which is not qualified yet. */
export interface MvRoute { mode: MvRouteMode; probe: boolean; entry: MvInlineEntry | null; note: string }

/** The value of `--submit-mode` (the command reads the flag itself): absent means auto. */
export function parseSubmitMode(value: string | undefined): MvSubmitMode {
  if (value === undefined) return 'auto';
  if (!(MV_SUBMIT_MODES as readonly string[]).includes(value)) throw new MvRefusal('MV_SUBMIT_MODE_INVALID', `--submit-mode 只能是 ${MV_SUBMIT_MODES.join('、')}，收到 ${value}`, '缺省 auto：两站的内联路线都已有成功运行（同一原件图）才内联，否则用已保存工作流；inline_probe 是内联路线的那一次探测运行。');
  return value as MvSubmitMode;
}

/** The Runtime's entry for the MV shot capability on a site (or `local`: this machine's ComfyUI, no carrier), or null when this Runtime has no such route (an older one) or no entry for the site. */
export async function mvInlineEntry(deps: MvDeps, site: MvTarget): Promise<MvInlineEntry | null> {
  let answer;
  try { answer = await deps.api.workflows.inlineCapabilities({ kind: 'mv_shot', site }); }
  catch (error) {
    if (errorStatus(error) === 404) return null;
    throw error;
  }
  const entry = answer.capabilities.find(item => item.site === site && item.kind === 'mv_shot');
  return entry ? { binding_id: entry.binding_id, state: entry.state, ready: entry.ready, reason: entry.reason, carrier_workflow_id: entry.carrier_workflow_id, expected_provider_prompt_sha256: entry.expected_provider_prompt_sha256, compile_plan_sha256: entry.compile_plan_sha256 } : null;
}

const savedRoute = (note: string): MvRoute => ({ mode: 'saved_id', probe: false, entry: null, note });

/**
 * The route for this call. `pinned` is what the run froze (null before its first prepare) and `pinnedProbe` whether it was frozen as the qualifying run of a route that was not
 * qualified yet (`inline_probe`); asking for another route than the pinned one is refused, so one run never mixes two ways of submitting. `auto` never fails because the inline
 * route is missing: a run that is not pinned falls back to the saved workflow, and it chooses inline only when BOTH sites are qualified for the same graph (the cloud pool then
 * balances the shots between them; with only one site qualified every new run would stay on that site). A probe is only ever the explicit `inline_probe`, or the rest of a run
 * that started as one. A run frozen as inline while qualified is not prepared again once the route is not qualified any more (`MV_INLINE_NOT_QUALIFIED`).
 */
export async function resolveMvRoute(deps: MvDeps, target: MvTarget, requested: MvSubmitMode, pinned: MvRouteMode | null, pinnedProbe = false): Promise<MvRoute> {
  if (isLocalTarget(target)) return resolveLocalRoute(deps, requested, pinned, pinnedProbe);
  const site: MvSite = target;
  const wantsInline = requested === 'inline' || requested === 'inline_probe';
  if (pinned === 'saved_id' && wantsInline) throw new MvRefusal('MV_SUBMIT_MODE_CHANGED', `这次运行已按已保存工作流准备，不能换成 ${requested}`, '提交方式在首次 prepare 时定下；要内联提交，新开一次 MV 运行（新的 --run-root）。');
  if (pinned === 'inline' && requested === 'saved_id') throw new MvRefusal('MV_SUBMIT_MODE_CHANGED', '这次运行已按内联路线准备，不能换成 saved_id', '提交方式在首次 prepare 时定下；要用已保存工作流，新开一次 MV 运行（新的 --run-root）。');
  if (pinned === 'saved_id' || requested === 'saved_id') return savedRoute(pinned === 'saved_id' ? '沿用本次运行已定的已保存工作流' : '按 --submit-mode saved_id 用已保存工作流');
  const fallback = requested === 'auto' && pinned === null;
  const entry = await mvInlineEntry(deps, site);
  // A run pinned inline stays inline until the Runtime says the route cannot even be compiled. While the route is qualified its shots go on. Once it is not (a plan drift, a node
  // catalog change) a run frozen as qualified stops: its compile plan was never verified on the site, and only an explicit `inline_probe` makes the next shots the qualifying run.
  // A run that started as a probe goes on being one; an explicit `inline` insists on a route that has its successful run.
  if (pinned === 'inline' && entry && entry.state !== 'blocked') {
    if (entry.ready) return { mode: 'inline', probe: false, entry, note: '沿用本次运行已定的内联路线' };
    if (requested === 'inline_probe' || (requested === 'auto' && pinnedProbe)) return { mode: 'inline', probe: true, entry, note: '沿用本次运行已定的内联路线：这些镜头是资格运行' };
    if (!pinnedProbe) throw new MvRefusal('MV_INLINE_NOT_QUALIFIED', `这次运行按已资格的内联路线定下，但 MV 镜头内联路线在 ${site} 站现在不再合格：${entry.reason}`,
      '用 acp mv prepare --submit-mode inline_probe 重做这一站的资格运行（付费闸门照常：mv confirm 报价与授权），或新开一次运行（两站都已资格才内联，否则用已保存工作流）。', { site, binding_id: entry.binding_id, state: entry.state });
  }
  if (!entry) { if (fallback) return savedRoute('这个 Runtime 没有内联路线，用已保存工作流'); throw new MvRefusal('MV_INLINE_UNAVAILABLE', 'Runtime 没有 MV 镜头内联路线（workflows inline-capabilities 查不到 mv_shot）', '更新 Runtime 后重试；或新开一次运行并用 --submit-mode saved_id。'); }
  if (entry.state === 'blocked') {
    if (fallback) return savedRoute(`内联路线不可用（${entry.reason}），用已保存工作流`);
    throw new MvRefusal('MV_INLINE_BLOCKED', `MV 镜头内联路线在 ${site} 站不可用：${entry.reason}`, '按原因修正登记表载体、compiled_inline.enabled 或原件图（工程会话）；本次没有外部提交。', { site, binding_id: entry.binding_id });
  }
  if (entry.ready) {
    if (fallback) {
      const other: MvSite = site === 'cn' ? 'international' : 'cn', twin = await mvInlineEntry(deps, other);
      if (!twin || !twin.ready || !twin.carrier_workflow_id || twin.expected_provider_prompt_sha256 !== entry.expected_provider_prompt_sha256)
        return savedRoute(`另一站（${other}）的内联路线${twin ? `还不能用（${twin.state}）或原件图不同` : '不可用'}：两站都资格才自动内联（否则新运行都留在同一站），这次用已保存工作流`);
    }
    return { mode: 'inline', probe: false, entry, note: '内联：本站该图已有成功运行' };
  }
  if (requested === 'inline_probe') return { mode: 'inline', probe: true, entry, note: `内联探测：${entry.state === 'drift' ? '编译计划变了，重新资格运行' : '本站还没有成功运行'}，这些镜头是资格运行` };
  if (fallback) return savedRoute(`内联路线还没有可用的成功运行（${entry.state}），用已保存工作流`);
  throw new MvRefusal('MV_INLINE_NOT_QUALIFIED', `MV 镜头内联路线在 ${site} 站还不能用：${entry.reason}`, '用 --submit-mode inline_probe 做这一站的资格运行（付费闸门照常：mv confirm 报价与授权），或新开一次运行用 --submit-mode saved_id。', { site, binding_id: entry.binding_id, state: entry.state });
}

/**
 * What the Runtime's reason says of a qualified local entry while ComfyUI is not running (LOCAL_COMFY_DOWN_REASON, packages/runtime/src/execution/local-inline.ts): the entry rests on the last success
 * alone, the plan was not checked against today's node catalog. A listing never starts ComfyUI and no Runtime route does it for a CLI caller (the region-edit and singing routes start it inside the Runtime,
 * which `mv prepare` has no way to do), so prepare refuses in that case; tests/mv-cli-local-runner.test.ts holds this mark inside the Runtime's sentence.
 */
export const LOCAL_COMFY_DOWN_MARK = '本机 ComfyUI 当前未运行';

/** What every refusal of the local route names: the one qualifying run, which costs nothing (no paid quote, no authorization). */
export const LOCAL_PROBE_FIX = '本机运行免费、不过付费闸门：先做这一次资格运行 acp mv prepare --run-root <R> --site local --submit-mode inline_probe --shots <最短镜头>，再 acp mv confirm、acp mv resume --until-change（不需要 --token）；成功后 acp workflows inline-capabilities --kind mv_shot --site local 应显示 qualified。';

/**
 * The route of a run that asked for this machine (`--site local`; nothing ever picks local by itself). Local has only the inline route: there is no saved workflow here, so `saved_id`
 * is refused and `auto` means inline when the local entry is qualified and a refusal naming the free `inline_probe` when it is not (it never falls back to a cloud site or a saved
 * workflow). The qualification rules are the cloud route's: `inline_probe` is the one run that qualifies a pending or drifted entry, a run pinned as a probe goes on being one, a run
 * frozen as qualified stops when the entry no longer is, and a blocked entry (local GPU off, the graph does not compile for the local node catalog) is never allowed.
 */
async function resolveLocalRoute(deps: MvDeps, requested: MvSubmitMode, pinned: MvRouteMode | null, pinnedProbe: boolean): Promise<MvRoute> {
  if (pinned === 'saved_id') throw new MvRefusal('MV_SUBMIT_MODE_CHANGED', '这次运行已按已保存工作流准备，不能换成本机', '提交方式在首次 prepare 时定下；要在本机运行，新开一次 MV 运行（新的 --run-root）。');
  if (requested === 'saved_id') throw new MvRefusal('MV_LOCAL_SAVED_ID', '本机没有已保存的工作流：本机只走内联路线（平台自带的 MV 镜头原件图）', '去掉 --submit-mode（auto：本机路线已有成功运行就内联）或用 inline_probe 做资格运行；已保存工作流只在云站点上有。');
  const entry = await mvInlineEntry(deps, 'local');
  if (!entry) throw new MvRefusal('MV_INLINE_UNAVAILABLE', 'Runtime 没有本机的 MV 镜头内联路线（workflows inline-capabilities 查不到 site=local 的 mv_shot）', '更新 Runtime 后重试；本机不会退到已保存工作流，也不会自动换到云站点。');
  if (entry.state === 'blocked') throw new MvRefusal('MV_INLINE_BLOCKED', `MV 镜头的本机内联路线不可用：${entry.reason}`, '按原因处理（本机 GPU 开关 ACP_LOCAL_GPU_ENABLED、本机节点目录或原件图）；本次没有任何提交，也不会自动换到云站点。', { site: 'local', binding_id: entry.binding_id });
  if (entry.ready) {
    if (entry.state === 'qualified' && entry.reason.includes(LOCAL_COMFY_DOWN_MARK)) throw new MvRefusal('MV_LOCAL_COMFY_DOWN', `本机 ComfyUI 当前未运行：MV 镜头的本机条目只凭上次成功运行显示 qualified，编译计划还没有按今天的节点目录核验（${entry.reason}）`,
      '先启动本机 ComfyUI：acp service start（它在 MCP 里是 elevated，没有权限的会话请用户启动），等它在线后重跑本命令：Runtime 会按今天的节点目录重新核验计划，变了就显示 drift 或 blocked，按那时的提示处理。本次没有任何提交，没有建节点，也不会改用云端。', { site: 'local', binding_id: entry.binding_id, state: entry.state });
    return { mode: 'inline', probe: false, entry, note: pinned === 'inline' ? '沿用本次运行已定的本机内联路线' : '本机内联：该图已有成功运行' };
  }
  if (requested === 'inline_probe') return { mode: 'inline', probe: true, entry, note: `本机内联探测：${entry.state === 'drift' ? '编译计划变了，重新资格运行' : '本机还没有成功运行'}，这些镜头是资格运行（免费）` };
  if (pinned === 'inline') {
    if (requested === 'auto' && pinnedProbe) return { mode: 'inline', probe: true, entry, note: '沿用本次运行已定的本机内联路线：这些镜头是资格运行（免费）' };
    if (!pinnedProbe) throw new MvRefusal('MV_INLINE_NOT_QUALIFIED', `这次运行按已资格的本机内联路线定下，但它现在不再合格：${entry.reason}`, `${LOCAL_PROBE_FIX}`, { site: 'local', binding_id: entry.binding_id, state: entry.state });
  }
  throw new MvRefusal('MV_INLINE_NOT_QUALIFIED', `MV 镜头的本机内联路线还不能用：${entry.reason}`, LOCAL_PROBE_FIX, { site: 'local', binding_id: entry.binding_id, state: entry.state });
}
