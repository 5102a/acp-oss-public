import type { FastifyInstance } from "fastify";
import { RunningHubClient } from "@acp/adapter-runninghub";
import { RUNNINGHUB_BALANCE_SCHEMA, RunningHubBalance, type RunningHubBalanceRegion, type RunningHubBalanceSite } from "@acp/contract";
import { responseContract } from "../../api/response-validation.ts";

/** The key each site reads (its own variable only; a regional key is never borrowed from the other site or from the generic one). */
const SITES: ReadonlyArray<{ region: RunningHubBalanceRegion; site: RunningHubBalanceSite["site"]; env: string }> = [
  { region: "international", site: "runninghub.ai", env: "RUNNINGHUB_INTERNATIONAL_API_KEY" },
  { region: "cn", site: "runninghub.cn", env: "RUNNINGHUB_CN_API_KEY" },
];
const QUERY_TIMEOUT_MS = 10_000;

export interface RunningHubBalanceOptions {
  /** Replaces the network (tests); default: the global fetch with a 10 s limit. */
  fetchFn?: typeof fetch;
  /** The credentials (tests); default: the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Clock in ms (tests); default Date.now. */
  now?: () => number;
  /** How long a good reading is reused; default 60 s. */
  ttlMs?: number;
  /** How long a failure is remembered before the next attempt; default 15 s (never longer than ttlMs). */
  failureTtlMs?: number;
}

export function runningHubBalanceBlock(site: RunningHubBalanceSite | undefined): string | null {
  if (!site?.configured) return null;
  if (!site.ok || site.stale) return '账号余额暂无法核实，请刷新余额后再生成';
  if ((site.remain_coins !== null && site.remain_coins < 0) || (site.remain_points !== null && site.remain_points < 0)) return '账号已欠费，暂停向此站点提交生成';
  // Consumer API rejection 821: promotional coins cannot cover exhausted paid points.
  if (site.remain_points === 0) return '账号付费积分已耗尽，API密钥不能使用免费点数';
  const money = site.remain_money?.trim() ? Number(site.remain_money) : NaN;
  if ((site.remain_coins ?? 0) > 0 || (site.remain_points ?? 0) > 0 || Number.isFinite(money) && money > 0) return null;
  return site.remain_coins !== null && site.remain_points !== null && Number.isFinite(money) ? '账号可用额度已耗尽，请充值或使用另一站点' : '账号可用额度未知，请核实余额后再生成';
}

type Good = { remain_coins: number; remain_money: string; remain_points: number | null; running_tasks: number; at: number };
type SiteState = { good: Good | null; failure: { error: string; at: number } | null; inflight: Promise<void> | null };

/** A readable Chinese line for a failed account query: the HTTP status or the provider's own code, never a key, a URL or a raw network error. */
export function balanceErrorText(error: unknown, key: string | undefined): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = (text: string) => (key ? text.split(key).join("***") : text).replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
  const http = /HTTP (\d{3})/.exec(raw);
  if (http) return `RunningHub 账户查询失败（HTTP ${http[1]}）`;
  const api = /API error \((-?\d+)\):\s*(.*)$/.exec(raw);
  if (api) return `RunningHub 返回错误（代码 ${api[1]}）${clean(api[2] ?? "") ? "：" + clean(api[2] ?? "") : ""}`;
  if (/abort|timeout|timed out/i.test(raw)) return "RunningHub 账户查询超时";
  return "无法连接 RunningHub 查询账户";
}

/**
 * The per-site balance with a server-side cache: a good reading is reused for `ttlMs`, concurrent requests share one query per site (single flight), and a failed
 * query answers with the last good reading marked stale. Read only; the accountStatus call is the only thing that talks to RunningHub.
 */
export class RunningHubBalanceService {
  private readonly states = new Map<RunningHubBalanceRegion, SiteState>(SITES.map(site => [site.region, { good: null, failure: null, inflight: null }]));
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly failureTtl: number;
  constructor(private readonly options: RunningHubBalanceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 60_000;
    this.failureTtl = Math.min(options.failureTtlMs ?? 15_000, this.ttl);
  }
  private keyOf(env: string): string | undefined { const value = (this.options.env ?? process.env)[env]; return typeof value === "string" && value.trim() ? value.trim() : undefined; }
  private client(region: RunningHubBalanceRegion, key: string): RunningHubClient {
    const base = this.options.fetchFn ?? globalThis.fetch.bind(globalThis);
    const fetchFn = ((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => base(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(QUERY_TIMEOUT_MS) })) as typeof fetch;
    return new RunningHubClient({ region, apiKey: key, fetchFn });
  }
  private fresh(state: SiteState): boolean {
    const at = this.now();
    return (state.good !== null && at - state.good.at < this.ttl && state.failure === null) || (state.failure !== null && at - state.failure.at < this.failureTtl);
  }
  private async refresh(region: RunningHubBalanceRegion, key: string, state: SiteState): Promise<void> {
    try {
      const status = await this.client(region, key).accountStatus();
      // An answer without a readable balance is a failed reading, never a 0.
      if (!Number.isFinite(status.remainCoins)) throw new Error("RunningHub API error (0): 余额字段无法识别");
      state.good = { remain_coins: status.remainCoins, remain_money: String(status.remainMoney), remain_points: status.remainPoint ?? null, running_tasks: Math.max(0, Math.trunc(Number(status.currentTaskCounts) || 0)), at: this.now() };
      state.failure = null;
    } catch (error) {
      state.failure = { error: balanceErrorText(error, key), at: this.now() };
    }
  }
  async get(force = false): Promise<RunningHubBalance> {
    const sites = await Promise.all(SITES.map(async (site): Promise<RunningHubBalanceSite> => {
      const key = this.keyOf(site.env), state = this.states.get(site.region)!;
      if (!key) return { region: site.region, site: site.site, configured: false, ok: false, remain_coins: null, remain_money: null, remain_points: null, running_tasks: null, stale: false, fetched_at: null, error: null };
      if (force || !this.fresh(state)) {
        // One query per site at a time: everyone who asks meanwhile waits for the same one.
        state.inflight ??= this.refresh(site.region, key, state).finally(() => { state.inflight = null; });
        await state.inflight;
      }
      const good = state.good, failed = state.failure;
      return { region: site.region, site: site.site, configured: true, ok: failed === null && good !== null,
        remain_coins: good?.remain_coins ?? null, remain_money: good?.remain_money ?? null, remain_points: good?.remain_points ?? null, running_tasks: good?.running_tasks ?? null,
        stale: failed !== null && good !== null, fetched_at: good ? new Date(good.at).toISOString() : null, error: failed?.error ?? null };
    }));
    return RunningHubBalance.parse({ schema: RUNNINGHUB_BALANCE_SCHEMA, observed_at: new Date(this.now()).toISOString(), sites });
  }
}

/** GET /runninghub/balance. Read only, no query parameters. */
export function registerBalanceRoutes(app: FastifyInstance, options: RunningHubBalanceOptions | RunningHubBalanceService = {}): RunningHubBalanceService {
  const service = options instanceof RunningHubBalanceService ? options : new RunningHubBalanceService(options);
  app.get("/runninghub/balance", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return responseContract(RunningHubBalance, await service.get());
  });
  return service;
}
