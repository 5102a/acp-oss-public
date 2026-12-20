import type { DatabaseSync } from "node:sqlite";
import {
  RUNNINGHUB_CN_POINTS_NOTE, RUNNINGHUB_RATE_EPOCHS, RUNNINGHUB_TIER_LABEL, RUNNINGHUB_TIER_VRAM_GB, RUNNINGHUB_USAGE_SCHEMA, RunningHubUsage,
  type RunningHubTier, type RunningHubUsagePurpose,
} from "@acp/contract";
import { chargeOf, coinsAtCurrentRates, currentRateEpoch, matchesCard, receiptFacts, type ReceiptFacts } from "../execution/runninghub-rates.ts";

/**
 * GET /runninghub/usage (docs/product-spec.md 5.4): what ACP spent on RunningHub, by site, tier, purpose and rate epoch, the tiers by price today, and per workload the tiers
 * in priority order - efficiency first (only tiers that succeeded on the workload, and among them only those within EFFICIENCY_TOLERANCE of the fastest), then the cheapest.
 * Read only over the saved provider receipts; it never calls RunningHub (balances are GET /runninghub/balance).
 */
export const EFFICIENCY_TOLERANCE = 0.1;
const DAY = 86_400_000;
const TIERS: readonly RunningHubTier[] = ["lite", "default", "plus", "ultra"];
const PURPOSE_LABEL: Record<RunningHubUsagePurpose, string> = { image: "图片", video: "视频与 MV", music: "歌曲", other: "其他（调试、旧流程）" };
const round2 = (value: number): number => Math.round(value * 100) / 100;
const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** What a task was for, from the graph node it ran for (the node names the platform writes: image_*, video_*, music_*, plus the older shot and song nodes). */
export function purposeOfNode(nodeId: string | null): RunningHubUsagePurpose {
  const id = (nodeId ?? "").toLowerCase();
  if (/^video_|video|h3|^mv_|motion|dance|pose|depth/.test(id)) return "video";
  if (/^music_|yue2|r2t2|native|mula|qwen_(first|part|whole|exception|once|v1|strategy|alignment)|_qwen_|max48|edited_r2|normal_v13|local_plan|^b4_/.test(id)) return "music";
  if (/^image_|image|reference|card|first-frame|scene|krea|qwen_(basic|high)|upscale|purepostfix|local_edit|warmroom|street|homecoming/.test(id)) return "image";
  return "other";
}

interface Task extends ReceiptFacts { purpose: RunningHubUsagePurpose; now: number | null }

export class RunningHubUsageService {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  private tasks(projectId?: string): { tasks: Task[]; missing: Array<string | null> } {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_provider_tasks'").get()) return { tasks: [], missing: [] };
    const runs = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='graph_node_runs'").get());
    const rows = this.db.prepare(runs
      ? `SELECT p.external_task_id,p.receipt_json,p.updated_at,n.node_id FROM graph_provider_tasks p LEFT JOIN graph_node_runs n ON n.node_run_id=p.node_run_id WHERE p.provider='runninghub' AND p.state='succeeded'${projectId ? " AND n.project_id=?" : ""} ORDER BY p.updated_at DESC`
      : `SELECT external_task_id,receipt_json,updated_at,NULL AS node_id FROM graph_provider_tasks WHERE provider='runninghub' AND state='succeeded'${projectId ? " AND 0" : ""} ORDER BY updated_at DESC`).all(...(projectId && runs ? [projectId] : [])) as
      Array<{ external_task_id: string | null; receipt_json: string; updated_at: string | null; node_id: string | null }>;
    const seen = new Set<string>(), tasks: Task[] = [], missing: Array<string | null> = [];
    for (const row of rows) {
      let receipt: unknown; try { receipt = JSON.parse(row.receipt_json); } catch { missing.push(row.updated_at); continue; }
      const site = (receipt as { runninghub_site?: { region?: string } } | null)?.runninghub_site?.region;
      const key = row.external_task_id ? `${site ?? "unknown"}:${row.external_task_id}` : null;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      const facts = receiptFacts(receipt, row.updated_at);
      if (!facts || !facts.site) { missing.push(row.updated_at); continue; }
      const inline = (receipt as { submit_mode?: unknown; inline_graph_ref?: { kind?: unknown; binding_id?: unknown } }).submit_mode === 'inline' ? (receipt as { inline_graph_ref?: { kind?: unknown; binding_id?: unknown } }).inline_graph_ref : undefined;
      // An inline run names a carrier shared by other inline bindings: its workload is the binding it ran.
      const workflow_id = inline && typeof inline.binding_id === 'string' ? `inline:${String(inline.kind)}:${inline.binding_id}` : facts.workflow_id;
      tasks.push({ ...facts, workflow_id, purpose: purposeOfNode(row.node_id), now: coinsAtCurrentRates(facts) });
    }
    return { tasks, missing };
  }

  get(days: number | null = 30, projectId?: string): RunningHubUsage {
    const observed = this.tasks(projectId), all = observed.tasks, nowMs = this.now(), since = days === null ? null : nowMs - days * DAY;
    const inWindow = all.filter(task => since === null || (task.completed_at !== null && Date.parse(task.completed_at) >= since));
    const missing = observed.missing.filter(at => since === null || (at !== null && Date.parse(at) >= since)).length;
    const cell = (list: Task[]) => {
      const unknown = list.some(task => task.now === null && task.epoch.id !== currentRateEpoch().id);
      return { tasks: list.length, run_seconds: list.reduce((sum, task) => sum + (task.seconds ?? 0), 0), coins: round2(list.reduce((sum, task) => sum + task.coins, 0)),
        tasks_charged_elsewhere: list.filter(task => task.charged_elsewhere).length,
        coins_at_current_rates: unknown ? null : round2(list.reduce((sum, task) => sum + (task.now ?? task.coins), 0)) };
    };
    const groupBy = <K extends string>(list: Task[], key: (task: Task) => K): Map<K, Task[]> => {
      const map = new Map<K, Task[]>();
      for (const task of list) { const k = key(task); map.set(k, [...(map.get(k) ?? []), task]); }
      return map;
    };
    const sites = (["international", "cn"] as const);
    const totals = sites.map(site => ({ site, ...cell(inWindow.filter(task => task.site === site)) })).filter(row => row.tasks > 0);
    const by_tier = sites.flatMap(site => TIERS.map(tier => ({ site, tier, ...cell(inWindow.filter(task => task.site === site && task.tier === tier)) }))).filter(row => row.tasks > 0);
    const by_purpose = (["video", "image", "music", "other"] as const).map(purpose => ({ purpose, label: PURPOSE_LABEL[purpose], ...cell(inWindow.filter(task => task.purpose === purpose)) })).filter(row => row.tasks > 0);
    const by_epoch = RUNNINGHUB_RATE_EPOCHS.map(epoch => ({ epoch_id: epoch.id, ...cell(inWindow.filter(task => task.epoch.id === epoch.id)) })).filter(row => row.tasks > 0);

    const current = currentRateEpoch(), previous = RUNNINGHUB_RATE_EPOCHS.slice(0, -1).reverse(), before = previous[0] ?? null;
    // Rate check: the newest receipts of the current epoch, per tier.
    const recent = all.filter(task => task.epoch.id === current.id).sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)));
    const checkRows = TIERS.map(tier => {
      const list = recent.filter(task => task.tier === tier && task.seconds !== null).slice(0, 50);
      return { tier, card_rate: current.coins_per_second[tier], observed_rate: list.length ? Math.round(1000 * median(list.map(task => task.coins / task.seconds!))!) / 1000 : null,
        tasks: list.length, matching: list.filter(task => matchesCard(task) === true).length };
    }).filter(row => row.tasks > 0);
    const drift = checkRows.filter(row => row.card_rate !== null && row.tasks >= 3 && row.matching / row.tasks < 0.8);
    const unknownTier = checkRows.filter(row => row.card_rate === null);
    const rate_check = { status: checkRows.length === 0 ? "no_recent" as const : drift.length ? "drift" as const : "matches" as const, rows: checkRows,
      note: checkRows.length === 0 ? "现行费率之后还没有成功任务，暂时无法核对" : drift.length
        ? `最近的回执与现行费率不符（${drift.map(row => `${RUNNINGHUB_TIER_LABEL[row.tier]} 实测约 ${row.observed_rate} 币/秒，费率表 ${row.card_rate}`).join("；")}）：RunningHub 可能又调价了，估算会偏差，需要更新费率表`
        : `最近的回执都符合现行费率（向上取整到整币）${unknownTier.length ? `；${unknownTier.map(row => RUNNINGHUB_TIER_LABEL[row.tier]).join("、")} 实测约 ${unknownTier.map(row => row.observed_rate).join("、")} 币/秒，尚未写入费率表` : ""}` };

    const defaultRate = current.coins_per_second.default;
    const priced = TIERS.map(tier => ({ tier, rate: current.coins_per_second[tier] })).sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity));
    const tierNote = (tier: RunningHubTier, rate: number | null): string => {
      const ratio = rate !== null && defaultRate ? round2(rate / defaultRate) : null;
      if (tier === "lite") return "RunningHub 按工作流自动调度，不能手选";
      if (tier === "default") return "可手选档位里单价最低：显存够用、且 Plus 快不到 " + (current.coins_per_second.plus && defaultRate ? round2(current.coins_per_second.plus / defaultRate) : "?") + " 倍时用它";
      if (tier === "plus") return `单价是标准的 ${ratio ?? "?"} 倍：比标准快 ${ratio ?? "?"} 倍以上，或标准显存不够（如 YuE2 原生、约 1MP 视频）时用它，反而更省或唯一可行`;
      return "需显式节点选择和独立执行上下文，平台默认不用";
    };
    const tiers = priced.map((row, index) => ({ priority: index + 1, tier: row.tier, label: RUNNINGHUB_TIER_LABEL[row.tier], vram_gb: RUNNINGHUB_TIER_VRAM_GB[row.tier], coins_per_second: row.rate,
      coins_per_hour: row.rate === null ? null : round2(row.rate * 3600), relative_to_default: row.rate !== null && defaultRate ? round2(row.rate / defaultRate) : null,
      previous_coins_per_second: before?.coins_per_second[row.tier] ?? null, note: tierNote(row.tier, row.rate) }));

    const workloads = [...groupBy(all.filter(task => task.workflow_id && task.site), task => `${task.site}|${task.workflow_id}` as string).entries()].map(([key, list]) => {
      const [site, workflow_id] = key.split("|") as ["international" | "cn", string];
      const perTier = [...groupBy(list.filter(task => task.seconds !== null), task => task.tier).entries()].map(([tier, items]) => {
        const seconds = median(items.map(task => task.seconds!))!, rate = current.coins_per_second[tier];
        const nowCoins = rate !== null ? chargeOf(rate, seconds) : (() => { const fresh = items.filter(task => task.epoch.id === current.id && !task.charged_elsewhere); return fresh.length ? round2(median(fresh.map(task => task.coins))!) : null; })();
        return { tier, tasks: items.length, median_seconds: round2(seconds), coins_per_task_now: nowCoins };
      });
      const fastest = Math.min(...perTier.map(row => row.median_seconds));
      const ranked = perTier.map(row => ({ ...row, efficient: row.median_seconds <= fastest * (1 + EFFICIENCY_TOLERANCE) }))
        .sort((a, b) => Number(b.efficient) - Number(a.efficient) || (a.efficient ? (a.coins_per_task_now ?? Infinity) - (b.coins_per_task_now ?? Infinity) : a.median_seconds - b.median_seconds));
      const best = ranked[0];
      const rows = ranked.map((row, index) => ({ priority: index + 1, ...row, verdict: index === 0 ? (ranked.length > 1 ? "效率同档里最省：首选" : "唯一跑过的档位")
        : row.efficient ? `效率相近（相差不到 ${EFFICIENCY_TOLERANCE * 100}%）但每次约多 ${row.coins_per_task_now !== null && best?.coins_per_task_now != null ? round2(row.coins_per_task_now - best.coins_per_task_now) : "?"} 币`
          : `比最快的档位慢 ${Math.round((row.median_seconds / fastest - 1) * 100)}%：效率优先，不选` }));
      const last = list.map(task => task.completed_at).filter((at): at is string => at !== null).sort().at(-1) ?? null;
      const choosable = rows.filter(row => row.tier !== "lite");
      return { workflow_id, site, purpose: groupBy(list, task => task.purpose).size === 1 ? list[0]!.purpose : [...groupBy(list, task => task.purpose).entries()].sort((a, b) => b[1].length - a[1].length)[0]![0],
        tasks: list.length, last_used_at: last, recommended_tier: choosable[0]?.tier ?? null, tiers: rows,
        note: choosable.length > 1 ? `按实测：效率优先（只比运行时长相差 ${EFFICIENCY_TOLERANCE * 100}% 以内的档位），再选现价最低的`
          : choosable.length === 1 ? "只在一个档位跑过：先用它；别的档位没有实测速度和显存，不盲目切换" : "只有 RunningHub 自动调度的 Lite 任务" };
    }).sort((a, b) => String(b.last_used_at).localeCompare(String(a.last_used_at))).slice(0, 40);

    const windowCoins = inWindow.reduce((sum, task) => sum + task.coins, 0), windowNow = inWindow.reduce((sum, task) => sum + (task.now ?? task.coins), 0);
    const notes = [
      `现行费率（${current.effective_from ? `${current.effective_from.slice(0, 10)} 起，北京时间 2026-11-03 0 点` : "最早"}）：${TIERS.filter(tier => current.coins_per_second[tier] !== null).map(tier => `${RUNNINGHUB_TIER_LABEL[tier]} ${current.coins_per_second[tier]} 币/秒`).join("，")}；每个任务按 ceil(费率×运行秒数) 收费，两站相同。`,
      ...(before ? [`调价前：${TIERS.filter(tier => before.coins_per_second[tier] !== null).map(tier => `${RUNNINGHUB_TIER_LABEL[tier]} ${before.coins_per_second[tier]} 币/秒`).join("，")}。`] : []),
      ...(inWindow.length ? [`本窗口 ${inWindow.length} 个任务实际花 ${round2(windowCoins)} 币；同样的任务按现价约 ${round2(windowNow)} 币。`] : []),
      "档位选择：先看效率（能跑、不爆显存、运行时长与最快档相差不到 10%），再在这些档位里选现价最低的；没有实测的档位不推荐，换档前先实测。",
      RUNNINGHUB_CN_POINTS_NOTE,
      `成功任务费用覆盖：${inWindow.length} 条可读 RH 币回执，${missing} 条缺少可读币值；缺失不代表免费。这里只统计已保存的成功任务回执，不含失败任务可能产生的费用，也不能由 RH 币推算积分或现金。`,
      ...(inWindow.some(task => task.charged_elsewhere) ? [`本窗口有 ${inWindow.filter(task => task.charged_elsewhere).length} 个任务没有扣 RH 币（扣的是积分或钱包），金额不在回执里，没有计入“币”。`] : []),
    ];
    return RunningHubUsage.parse({ schema: RUNNINGHUB_USAGE_SCHEMA, observed_at: new Date(nowMs).toISOString(), window_days: days, ...(projectId ? { project_id: projectId } : {}), coverage: { successful_tasks: inWindow.length + missing, cost_receipts: inWindow.length, missing_cost_receipts: missing },
      rate_card: { current: { ...current, coins_per_second: { ...current.coins_per_second } }, previous: previous.map(epoch => ({ ...epoch, coins_per_second: { ...epoch.coins_per_second } })) },
      rate_check, totals, by_tier, by_purpose, by_epoch, tiers, efficiency_tolerance: EFFICIENCY_TOLERANCE, workloads, notes });
  }
}
