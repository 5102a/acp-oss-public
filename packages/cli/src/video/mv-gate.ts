/** The server-side paid gate (P2) as `acp mv` uses it: caps, quote, authorization. The server's PAID_* denials are mapped by NAME, never by exit-code number
 * (the numeric CLI codes for PAID_* are owned by exit-codes.ts); a denial is never "in progress" or "unknown". */
import { mvPaidShotId, mvPaidTarget, type MVAspectRatio } from '@acp/contract/video';
import type { PaidCapsResponse, PaidQuote } from '@acp/contract';
import { MvRefusal, errorCode, errorStatus, errorText, type Json, type MvDeps, type MvNext } from './mv-core.ts';

export const PAID_DENIAL_CODES = ['PAID_AUTHORIZATION_REQUIRED', 'PAID_CAP_EXCEEDED', 'PAID_SAFETY_STOP'] as const;
export type PaidDenialCode = typeof PAID_DENIAL_CODES[number];
export const paidDenialCode = (error: unknown): PaidDenialCode | null => { const code = errorCode(error); return (PAID_DENIAL_CODES as readonly string[]).includes(code ?? '') ? code as PaidDenialCode : null; };

const DENIAL_NEXT: Record<PaidDenialCode, (shot: string) => MvNext> = {
  PAID_AUTHORIZATION_REQUIRED: shot => ({ actor: 'agent', action: 'mv_confirm', detail: `镜头 ${shot} 缺少有效的付费授权：重新运行 acp mv prepare 取最新报价，再 acp mv confirm（常设授权不被允许时带 --token <报价里的 confirm_token>）。没有提交任何任务。` }),
  PAID_CAP_EXCEEDED: shot => ({ actor: 'none', action: 'none', detail: `镜头 ${shot} 已用满服务端的成功版本上限：不再提交，从已有版本里取最佳（mv status 查看）。` }),
  PAID_SAFETY_STOP: shot => ({ actor: 'agent', action: 'investigate_failures', detail: `镜头 ${shot} 连续失败触发了服务端安全阀：先查清失败原因（mv status / mv reconcile），由用户决定是否继续；不要自行重试。` }),
};
/** A server denial as a refusal of this command (27/28/29). Nothing was submitted by the denied call. */
export function paidDenialRefusal(error: unknown, scope: { shot: string; attempt?: number }): MvRefusal | null {
  const code = paidDenialCode(error);
  if (!code) return null;
  return new MvRefusal(code, `服务端付费闸门拒绝了镜头 ${scope.shot}${scope.attempt ? ` 第 ${scope.attempt} 次` : ''}：${errorText(error)}`, (error as { fix?: string }).fix ?? '见 next。', { shot: scope.shot, attempt: scope.attempt ?? null, server_status: errorStatus(error) }, 'refused', DENIAL_NEXT[code](scope.shot));
}

export interface CapView { limit: number | null; used: number; in_flight: number; pending: number; failure_streak: number; failure_safety_stop: number; overrides: number; reserved: number; remaining: number | null }
export interface ShotCaps { available: boolean; byShot: Record<string, CapView & { mode: string; target_key: string }> }
/** Which server target a shot is counted against: the aspect-scoped paid shot id (`9x16.S1`) and the stage of the shot (sample = video target, final = final target). Without a scope the legacy `mv:<song>:<shot>` key is used. */
export interface CapsScope { aspect: MVAspectRatio | null; stages?: Record<string, 'sample' | 'final'> }
export const capTargetKey = (songId: string, shot: string, scope?: CapsScope): string =>
  scope?.aspect ? mvPaidTarget(songId, mvPaidShotId(scope.aspect, shot), scope.stages?.[shot] === 'final' ? 'final' : 'video') : `mv:${songId}:${shot}`;
/** `GET /paid-caps` for the project (read-only). A Runtime without the gate answers 404 / 503: `available:false`, the local counts alone then apply. */
export async function fetchShotCaps(deps: MvDeps, projectId: string, songId: string, shotIds: readonly string[], scope?: CapsScope): Promise<ShotCaps> {
  let response: PaidCapsResponse;
  try { response = await deps.api.getPaidCaps(projectId); }
  catch (error) { if ([404, 503].includes(errorStatus(error) ?? 0)) return { available: false, byShot: {} }; throw error; }
  const byShot: ShotCaps['byShot'] = {};
  for (const shot of shotIds) {
    const entry = (response.caps ?? []).find(cap => cap.target_key === capTargetKey(songId, shot, scope));
    if (entry) byShot[shot] = { ...entry.cap, mode: entry.mode, target_key: entry.target_key };
  }
  return { available: true, byShot };
}
export const serverVideoSuccesses = (caps: ShotCaps): Record<string, number> => Object.fromEntries(Object.entries(caps.byShot).map(([shot, cap]) => [shot, cap.used]));

/** The Runtime's quote (the SDK contract `PaidQuote`: read-only, nothing is authorized or paid by asking). */
export type MvQuote = PaidQuote;
export const quoteNode = (deps: MvDeps, projectId: string, nodeId: string, idempotencyKey: string): Promise<MvQuote> =>
  deps.api.paidQuote(projectId, nodeId, { idempotency_key: idempotencyKey });

/** A quote that cannot be trusted to enforce the per-shot cap is refused before anything is authorized. */
export const MV_LEGACY_TARGET_CODE = 'MV_QUOTE_TARGET_LEGACY';
export function assertMvQuote(quote: MvQuote, targetKey: string, shot: string, attempt: number): void {
  if (!quote.paid) throw new MvRefusal('MV_NODE_NOT_PAID', `服务端不把镜头 ${shot} 第 ${attempt} 次的节点当作付费节点（paid=false）`, '节点没有 RunningHub 付费执行绑定或没有 paid_target：不能受每镜 3 版上限约束，已拒绝继续。检查 acp mv prepare 建出的节点。', { shot, attempt });
  // A node prepared before the aspect-scoped targets (mv:<song>:S1 instead of mv:<song>:9x16.S1): nothing was authorized for it, `acp mv prepare` rebuilds it with the right target.
  if (quote.domain === 'mv_generation' && quote.target_key !== targetKey && quote.target_key === targetKey.replace(/:(?:9x16|16x9)\./, ':'))
    throw new MvRefusal(MV_LEGACY_TARGET_CODE, `镜头 ${shot} 第 ${attempt} 次的节点是按旧版付费目标 ${quote.target_key} 准备的（还没有授权、没有付费），新版按画幅计数：${targetKey}`,
      '运行 acp mv prepare：它会把这个没有授权的旧节点换成新目标的节点（没有付费），再 acp mv confirm。', { shot, attempt, quote_target: quote.target_key, expected_target: targetKey }, 'refused',
      { actor: 'cli', action: 'mv_prepare', detail: '旧版准备、还没有授权的镜头节点要重建：运行 acp mv prepare（不付费），再 acp mv confirm。' });
  if (quote.domain !== 'mv_generation' || quote.target_key !== targetKey)
    throw new MvRefusal('MV_QUOTE_TARGET_MISMATCH', `报价的付费目标是 ${quote.domain}/${quote.target_key}，应为 mv_generation/${targetKey}`, '节点的 paid_target 与镜头不一致：不要提交；重新 acp mv prepare。', { shot, attempt, quote_domain: quote.domain, quote_target: quote.target_key });
  if (quote.expected_submissions !== 1) throw new MvRefusal('MV_QUOTE_SUBMISSIONS', `报价预计提交 ${quote.expected_submissions} 次，H3 单镜头应恰为 1 次`, '节点配置异常：不要提交。', { shot, attempt });
}

/**
 * The quote of a node that runs on this machine: the Runtime classifies a local node as not paid (`paid: false`, no domain, no cap), so there is nothing to authorize and the paid
 * gate has nothing to count. A quote that says paid for a node this CLI built as local means the node is not what it was meant to be (a runninghub_* key slipped in, or the Runtime
 * reads it as a cloud node): refuse before anything is recorded, because a paid node would be submitted without the authorization and cap a cloud shot goes through.
 */
export const MV_LOCAL_NODE_PAID_CODE = 'MV_LOCAL_NODE_PAID';
export function assertLocalQuote(quote: MvQuote, shot: string, attempt: number): void {
  if (quote.paid) throw new MvRefusal(MV_LOCAL_NODE_PAID_CODE, `服务端把本机镜头 ${shot} 第 ${attempt} 次的节点当作付费节点（paid=true，${quote.domain}/${quote.target_key}）`, '本机节点不该是付费节点：不要提交，也不要授权；新开一次 MV 运行重新 acp mv prepare（检查节点没有 runninghub_* 参数）。', { shot, attempt, quote_domain: quote.domain, quote_target: quote.target_key });
}
/** The quote check of one shot attempt, by where the run executes: the paid gate's checks for a cloud site, the free-node check for this machine. */
export function assertShotQuote(local: boolean, quote: MvQuote, targetKey: string, shot: string, attempt: number): void {
  if (local) assertLocalQuote(quote, shot, attempt); else assertMvQuote(quote, targetKey, shot, attempt);
}
