import type { DatabaseSync } from "node:sqlite";
import { estimateCoins, receiptFacts } from "./runninghub-rates.ts";

/**
 * RunningHub coins as the Runtime records them: the saved provider receipt of a task (`graph_provider_tasks.receipt_json`, `output_files[].consumeCoins`).
 * One reader for every "累计 X 币" and every "本次估算" the pages show (docs/product-spec.md 5.2): song renders, MV shots, images and standalone videos.
 * Everything here is read only. An estimate is always an ESTIMATE (it says so and is never a quote); no history means no number, never an invented one.
 */
/** `coins` is what the task would cost at today's RunningHub rates when its run time is known (docs/product-spec.md 5.4), else what it was charged; `repriced` says which. */
export interface CoinSample { coins: number; frames: number | null; pixels: number | null; repriced?: boolean }
export type CoinSite = "international" | "cn";

export const coinNumber = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};
export const medianOf = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
/** Two decimals, the precision every coin figure of the pages uses. */
export const roundCoins = (value: number): number => Math.round(value * 100) / 100;
const hasTable = (db: DatabaseSync, name: string): boolean => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

/** The coins one saved provider receipt says the task consumed: every output file must carry the same non-negative amount; null when unknown or inconsistent. */
export function receiptCoins(receipt: unknown): number | null {
  const files: unknown[] = receipt && typeof receipt === "object" && Array.isArray((receipt as { output_files?: unknown }).output_files) ? (receipt as { output_files: unknown[] }).output_files : [];
  const amounts = files.map(file => coinNumber((file as { consumeCoins?: unknown } | null)?.consumeCoins));
  return amounts.length && amounts.every(amount => amount !== null && amount === amounts[0]) ? amounts[0]! : null;
}

/** Earlier successful tasks of the workflow (newest first, at most 600 rows scanned): coins per task with the frame count and pixels it was asked for when the receipt says so. */
/** An inline binding (docs/plans/portable-runninghub-workflows-20261110.md) is identified by its binding, not by the carrier workflow id it shares with other bindings. */
export type InlineCoinRef = { kind: 'image' | 'video'; binding_id: string };
/**
 * The successful runs of one workflow on one site. A receipt of a compiled inline submission names a shared carrier as its workflow id, so it counts only for the
 * inline binding it ran (`inline`), and never for a plain workflow id query.
 */
export function readCoinHistory(db: DatabaseSync, workflowId: string, site: CoinSite, inline?: InlineCoinRef): CoinSample[] {
  if (!hasTable(db, "graph_provider_tasks")) return [];
  const rows = db.prepare(`WITH recent AS MATERIALIZED (
    SELECT rowid,external_task_id,receipt_json FROM graph_provider_tasks WHERE provider='runninghub' AND state='succeeded' ORDER BY rowid DESC LIMIT 600
  ) SELECT external_task_id,receipt_json FROM recent WHERE CASE WHEN json_valid(receipt_json) THEN
    (COALESCE(json_type(receipt_json,'$.runninghub_workflow_id'),'')<>'text' OR json_extract(receipt_json,'$.runninghub_workflow_id')=?)
    AND json_extract(receipt_json,'$.runninghub_site.region')=? END ORDER BY rowid DESC`)
    .all(workflowId, site) as Array<{ external_task_id: string | null; receipt_json: string }>;
  const seen = new Set<string>(), samples: CoinSample[] = [];
  for (const row of rows) {
    let receipt: any; try { receipt = JSON.parse(row.receipt_json); } catch { continue; }
    if (String(receipt?.runninghub_workflow_id ?? "") !== workflowId || receipt?.runninghub_site?.region !== site) continue;
    if (receipt?.submit_mode === "inline" ? !inline || receipt.inline_graph_ref?.kind !== inline.kind || receipt.inline_graph_ref?.binding_id !== inline.binding_id : !!inline) continue;
    if (row.external_task_id) { if (seen.has(row.external_task_id)) continue; seen.add(row.external_task_id); }
    const facts = receiptFacts(receipt);
    if (facts === null) continue;
    const { coins, repriced } = estimateCoins(facts);
    const fields: any[] = Array.isArray(receipt.node_info_list) ? receipt.node_info_list : [];
    const field = (name: string) => coinNumber(fields.find(item => item?.fieldName === name)?.fieldValue);
    const width = field("width"), height = field("height"), length = field("length");
    samples.push({ coins, frames: length && length > 0 ? length : null, pixels: width && height && width > 0 && height > 0 ? width * height : null, ...(repriced ? { repriced } : {}) });
  }
  return samples;
}

/**
 * The coins of a set of node runs: each saved receipt once (a task is counted by its external task id when it has one), the amounts of the runs whose receipt says
 * so added up. `null` when no run has a readable amount (nothing is known), never 0 for "unknown".
 */
export function coinsOfNodeRuns(db: DatabaseSync, nodeRunIds: readonly string[]): number | null {
  if (!nodeRunIds.length || !hasTable(db, "graph_provider_tasks")) return null;
  const seen = new Set<string>();
  let total = 0, known = 0;
  for (let i = 0; i < nodeRunIds.length; i += 400) {
    const part = nodeRunIds.slice(i, i + 400);
    const rows = db.prepare(`SELECT node_run_id,external_task_id,receipt_json FROM graph_provider_tasks WHERE node_run_id IN (${part.map(() => "?").join(",")})`).all(...part) as
      Array<{ node_run_id: string; external_task_id: string | null; receipt_json: string }>;
    for (const row of rows) {
      let receipt: unknown; try { receipt = JSON.parse(row.receipt_json); } catch { continue; }
      const coins = receiptCoins(receipt);
      if (coins === null) continue;
      if (row.external_task_id) { if (seen.has(row.external_task_id)) continue; seen.add(row.external_task_id); }
      total += coins; known++;
    }
  }
  return known ? roundCoins(total) : null;
}

/**
 * Cost per generation from history: scaled by frames and pixels when the history knows both (a per frame-pixel rate), otherwise the plain median per task
 * scaled by the pixel ratio to the size the history was made at (`referencePixels`). Pure over its input.
 */
export function coinEstimator(history: readonly CoinSample[], referencePixels: number) {
  const scaled = history.filter(sample => sample.frames !== null && sample.pixels !== null);
  const perFramePixel = medianOf(scaled.map(sample => sample.coins / (sample.frames! * sample.pixels!)));
  const medianCoins = medianOf(history.map(sample => sample.coins));
  return {
    perFramePixel, medianCoins,
    /** Expected coins of one generation of `frames` frames at `pixels` pixels; null without usable history. */
    estimate(frames: number, pixels: number): number | null {
      return perFramePixel !== null ? roundCoins(perFramePixel * frames * pixels) : medianCoins !== null ? roundCoins(medianCoins * (pixels / referencePixels)) : null;
    },
  };
}

/** The usual wording of the site in the notes the pages show. */
export const siteLabel = (site: CoinSite): string => site === "cn" ? "国内站" : "国际站";
/** Median coins of one task of the workflow on the site, from the saved receipts; null when there is no history. */
export function medianCoinsOfWorkflow(db: DatabaseSync, workflowId: string, site: CoinSite, inline?: InlineCoinRef): { median: number | null; samples: number; repriced: number } {
  const history = readCoinHistory(db, workflowId, site, inline), median = medianOf(history.map(sample => sample.coins));
  return { median: median === null ? null : roundCoins(median), samples: history.length, repriced: repricedCount(history) };
}
/** How many samples were converted to today's rates (the estimate text says so). */
export const repricedCount = (history: readonly CoinSample[]): number => history.filter(sample => sample.repriced).length;
/** The clause an estimate adds when part of its history was charged at an older RunningHub rate. */
export const repricedNote = (repriced: number): string => repriced ? `（其中 ${repriced} 次是调价前的任务，已按现行费率和实际运行时长折算）` : "";
