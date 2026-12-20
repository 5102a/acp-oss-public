import { useEffect, useState } from "react";
import type { ImageRefineAction, ImageRefineOption, ImageRefineState, ImageRefineView, ImageRefinement } from "@acp/contract/assets";
import { formatApiError } from "./runtime-api.ts";

/**
 * Image refinement ("图片精修": 超分 and 生成 2K) on the page. Everything the page shows about what is possible comes from the Runtime's answer to
 * GET /materials-v2/:id/refine; the page never decides availability itself. Both actions are paid: they are started only after the user confirms
 * (ImageRefineActions) and with an idempotency key that stays the same for one attempt, so a double click or a retry after an unknown result cannot pay twice.
 *
 * This file holds the page-independent parts: a small per-material cache with polling while a refinement is running (createImageRefineStore), the
 * attempt keys (createAttemptKeys), the start call and how its failures read (createRefineStarter, describeRefineFailure), and the sentences of the
 * confirmation (refineConfirmCopy). An older Runtime without the routes answers 404/405: the actions then stay hidden, quietly.
 */

export const REFINE_ACTIONS: readonly ImageRefineAction[] = ["upscale", "regenerate_2k"];
export const REFINE_ACTION_LABEL: Record<ImageRefineAction, string> = { upscale: "超分（VOSR2 · 2 倍）", regenerate_2k: "生成 2K" };
export const REFINE_ACTION_SHORT: Record<ImageRefineAction, string> = { upscale: "超分", regenerate_2k: "生成 2K" };
export const ESTIMATE_DISCLAIMER = "估算，不是报价；实际以账单为准";

export const sizeText = (size: { width: number; height: number } | null | undefined): string | null => (size ? `${size.width}×${size.height}` : null);
export const isActiveRefinement = (refinement: Pick<ImageRefinement, "state">): boolean => refinement.state === "submitted" || refinement.state === "running";
export const hasActiveRefinement = (view: Pick<ImageRefineView, "refinements">): boolean => view.refinements.some(isActiveRefinement);

/** "约 12 币" for a number, the plain "暂无估算" when the Runtime has none. */
export function estimateText(coins: number | null | undefined): string {
  return typeof coins === "number" && Number.isFinite(coins) ? `约 ${Number(coins.toFixed(2))} 币` : "暂无估算";
}

// ---- read state: a per-material cache that polls while a refinement is in flight ------------------------------------------------------------------

export type ImageRefineReadState =
  | { status: "idle" }
  | { status: "loading" }
  /** `readError`: the last re-read failed; the view shown is the previous answer. */
  | { status: "ready"; view: ImageRefineView; readError: string | null }
  | { status: "hidden" }
  | { status: "error"; message: string };

export type RefineReadErrorKind = "route_missing" | "unavailable" | "failed";

/**
 * What a failed read means. 404/405 from a Runtime that has no refine route is Fastify's own body, which the SDK reports with the generic INTERNAL_ERROR
 * code: the actions are then hidden for every image. A 404 that carries an error envelope of its own is this one image (unknown or expired): hidden for it only.
 */
export function classifyRefineReadError(error: unknown): RefineReadErrorKind {
  if (typeof error !== "object" || error === null) return "failed";
  const { httpStatus, code } = error as { httpStatus?: unknown; code?: unknown };
  if (httpStatus !== 404 && httpStatus !== 405) return "failed";
  return code === undefined || code === "INTERNAL_ERROR" ? "route_missing" : "unavailable";
}

export interface ImageRefineStoreOptions {
  fetchView: (materialId: string) => Promise<ImageRefineView>;
  classifyReadError?: (error: unknown) => RefineReadErrorKind;
  describeError?: (error: unknown) => string;
  /** Runs `task` after `delayMs`; returns a function that cancels it. */
  schedule?: (task: () => void, delayMs: number) => () => void;
  now?: () => number;
  /** A hidden tab does not poll (the timer keeps checking cheaply). */
  isVisible?: () => boolean;
  /** First poll delay while a refinement is in flight, the growth factor and the longest delay. */
  pollMs?: number;
  pollFactor?: number;
  pollMaxMs?: number;
  /** A cached answer older than this is read again when the image is shown again. */
  staleMs?: number;
  /** A failed read is retried by a new request only after this long. */
  errorRetryMs?: number;
}

type Listener = () => void;
interface Entry {
  state: ImageRefineReadState; listeners: Set<Listener>; loading: boolean; seq: number; loadedAt: number; retryAt: number;
  signature: string; step: number; cancel: (() => void) | null;
}

export interface ImageRefineStore {
  get(materialId: string): ImageRefineReadState;
  /** Reads when nothing is known, the answer is stale or a retry is due; resumes polling when a refinement is in flight. Returns at once. */
  request(materialId: string): void;
  /** Reads now (after a start); resolves when the read has finished, never rejects. */
  refresh(materialId: string): Promise<void>;
  subscribe(materialId: string, listener: Listener): () => void;
  /** Forgets everything and stops every timer (tests; a changed Runtime). */
  reset(): void;
}

export function createImageRefineStore(options: ImageRefineStoreOptions): ImageRefineStore {
  const { fetchView } = options;
  const schedule = options.schedule ?? ((task: () => void, delay: number) => { const timer = setTimeout(task, delay); return () => clearTimeout(timer); });
  const now = options.now ?? Date.now, isVisible = options.isVisible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");
  const classify = options.classifyReadError ?? classifyRefineReadError, describe = options.describeError ?? (error => (error instanceof Error ? error.message : String(error)));
  const pollMs = options.pollMs ?? 4000, pollFactor = options.pollFactor ?? 1.5, pollMaxMs = options.pollMaxMs ?? 30_000, staleMs = options.staleMs ?? 15_000, errorRetryMs = options.errorRetryMs ?? 30_000;
  let entries = new Map<string, Entry>(), routeMissing = false;
  const entry = (id: string): Entry => {
    let value = entries.get(id);
    if (!value) { value = { state: { status: "idle" }, listeners: new Set(), loading: false, seq: 0, loadedAt: 0, retryAt: 0, signature: "", step: 0, cancel: null }; entries.set(id, value); }
    return value;
  };
  const publish = (value: Entry, state: ImageRefineReadState) => { value.state = state; for (const listener of [...value.listeners]) listener(); };
  const stop = (value: Entry) => { value.cancel?.(); value.cancel = null; };
  const active = (value: Entry): boolean => value.state.status === "ready" && hasActiveRefinement(value.state.view);
  /** While a refinement is in flight and someone is looking: read again after a growing pause. */
  function plan(id: string, value: Entry, delay?: number): void {
    stop(value);
    if (!active(value) || value.listeners.size === 0 || value.loading) return;
    const wait = delay ?? Math.min(pollMaxMs, pollMs * pollFactor ** value.step);
    value.cancel = schedule(() => {
      value.cancel = null;
      if (!isVisible()) { plan(id, value, pollMs); return; }
      void load(id);
    }, wait);
    if (delay === undefined) value.step += 1;
  }
  async function load(id: string): Promise<void> {
    const value = entry(id);
    stop(value);
    const mine = ++value.seq;
    value.loading = true;
    if (value.state.status === "idle" || value.state.status === "error") publish(value, { status: "loading" });
    let view: ImageRefineView;
    try { view = await fetchView(id); }
    catch (error) {
      if (mine !== value.seq) return;
      value.loading = false;
      const kind = classify(error);
      if (kind === "route_missing") { routeMissing = true; publish(value, { status: "hidden" }); return; }
      if (kind === "unavailable") { publish(value, { status: "hidden" }); return; }
      value.retryAt = now() + errorRetryMs;
      const message = describe(error);
      publish(value, value.state.status === "ready" ? { ...value.state, readError: message } : { status: "error", message });
      plan(id, value);
      return;
    }
    if (mine !== value.seq) return;
    value.loading = false;
    const signature = view.refinements.map(item => `${item.refinement_id}:${item.state}`).join("|");
    if (signature !== value.signature) { value.signature = signature; value.step = 0; }
    value.loadedAt = now();
    publish(value, { status: "ready", view, readError: null });
    plan(id, value);
  }
  return {
    get: id => entries.get(id)?.state ?? { status: "idle" },
    request(id) {
      const value = entry(id);
      if (routeMissing) { if (value.state.status !== "hidden") publish(value, { status: "hidden" }); return; }
      if (value.loading) return;
      const status = value.state.status;
      if (status === "idle") void load(id);
      else if (status === "error") { if (now() >= value.retryAt) void load(id); }
      else if (status === "ready") {
        if (now() - value.loadedAt > staleMs) void load(id);
        else if (!value.cancel) plan(id, value);
      }
    },
    refresh(id) { return routeMissing ? Promise.resolve() : load(id); },
    subscribe(id, listener) {
      const value = entry(id);
      value.listeners.add(listener);
      return () => { value.listeners.delete(listener); if (value.listeners.size === 0) stop(value); };
    },
    reset() { for (const value of entries.values()) { value.seq++; stop(value); } entries = new Map(); routeMissing = false; },
  };
}

export const imageRefineStore: ImageRefineStore = createImageRefineStore({ fetchView: async id => (await import("./api.ts")).sdk.getImageRefine(id), describeError: formatApiError });

/** The refine state of one material; asks the Runtime once per page view and follows a running refinement. Pass null for media that is not a Runtime material. */
export function useImageRefine(materialId: string | null | undefined, store: ImageRefineStore = imageRefineStore): { state: ImageRefineReadState; refresh: () => Promise<void> } {
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!materialId) return;
    const unsubscribe = store.subscribe(materialId, () => rerender(value => value + 1));
    store.request(materialId);
    // Re-render once for a state that arrived between render and subscribe.
    rerender(value => value + 1);
    return unsubscribe;
  }, [materialId, store]);
  return { state: materialId ? store.get(materialId) : { status: "idle" }, refresh: () => (materialId ? store.refresh(materialId) : Promise.resolve()) };
}

// ---- starting: one idempotency key per attempt -------------------------------------------------------------------------------------------------

export interface KeyStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
export interface AttemptKeys {
  /** The key of the attempt in progress for this image and action: the same one until the attempt is settled (or has expired), a fresh one after. */
  keyFor(materialId: string, action: ImageRefineAction): string;
  /** The attempt has an answer (started, or definitely refused): the next click is a new attempt. */
  settle(materialId: string, action: ImageRefineAction): void;
}

export interface AttemptKeysOptions { storage?: KeyStorage | null; now?: () => number; makeKey?: () => string; ttlMs?: number }

/**
 * Keys survive a page reload (browser storage, like the image workspace's held request) for an hour: an attempt whose answer was lost is retried with the
 * same key, which the Runtime answers with the same refinement instead of a second paid run.
 */
export function createAttemptKeys(options: AttemptKeysOptions = {}): AttemptKeys {
  const now = options.now ?? Date.now, ttlMs = options.ttlMs ?? 3_600_000;
  const makeKey = options.makeKey ?? (() => `refine-${crypto.randomUUID()}`);
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const memory = new Map<string, { key: string; at: number }>();
  const name = (materialId: string, action: ImageRefineAction) => `acp-image-refine:${materialId}:${action}`;
  const read = (slot: string): { key: string; at: number } | null => {
    let held = memory.get(slot) ?? null;
    if (!held && storage) {
      try {
        const parsed = JSON.parse(storage.getItem(slot) ?? "null") as { key?: unknown; at?: unknown } | null;
        if (parsed && typeof parsed.key === "string" && typeof parsed.at === "number") held = { key: parsed.key, at: parsed.at };
      } catch { /* limited or damaged browser storage: this tab keeps its own memory */ }
    }
    return held && now() - held.at < ttlMs ? held : null;
  };
  return {
    keyFor(materialId, action) {
      const slot = name(materialId, action), held = read(slot);
      if (held) { memory.set(slot, held); return held.key; }
      const fresh = { key: makeKey(), at: now() };
      memory.set(slot, fresh);
      try { storage?.setItem(slot, JSON.stringify(fresh)); } catch { /* memory still holds it for this tab */ }
      return fresh.key;
    },
    settle(materialId, action) {
      const slot = name(materialId, action);
      memory.delete(slot);
      try { storage?.removeItem(slot); } catch { /* nothing to clean */ }
    },
  };
}

function browserStorage(): KeyStorage | null { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } }

export type RefineFailureKind =
  /** The paid gate (PAID_*) stopped it: nothing was submitted, nothing was charged. The same attempt carries on with the same key. */
  | "paid_gate"
  /** An earlier refinement of this image and action has an unconfirmed result (it may already be charged): nothing was sent; the Runtime refuses a new start until it is checked. */
  | "result_unknown"
  /** The Runtime refused the request (a reason, a changed state, maintenance): nothing was submitted. */
  | "refused"
  /** No answer was received (network, timeout, a 5xx, an answer the page cannot read): the refinement may have been submitted. */
  | "unknown"
  | "other";

export interface RefineFailure {
  kind: RefineFailureKind;
  /** Why, in the sentence shown on the page. */
  text: string;
  /** The attempt key stays: asking again must be the same attempt, so it cannot be a second paid run. */
  keepKey: boolean;
}

const PAID_GATE_HEAD: Record<string, string> = {
  PAID_AUTHORIZATION_REQUIRED: "付费闸门没有放行：还没有可用的付费授权。这次没有提交，没有产生费用。",
  PAID_CAP_EXCEEDED: "付费闸门没有放行：已达到次数或额度上限。这次没有提交，没有产生费用。",
  PAID_SAFETY_STOP: "付费闸门安全停：有尚未核对的提交或连续失败。这次没有提交，没有产生费用；先核对再试。",
};

/** The Runtime's code for "an earlier refinement of this image and action has an unconfirmed result" (409; the reason is in error.details.reason_code). */
export const REFINE_RESULT_UNKNOWN = "REFINE_RESULT_UNKNOWN";
/** The sentence everywhere an unconfirmed result blocks a new start: it may already be charged, so check before starting again. */
export const UNKNOWN_RESULT_SENTENCE = "上一次结果未确认，可能已扣费，先核对";
const UNKNOWN_CHECK_TEXT = `${UNKNOWN_RESULT_SENTENCE}：点“核对结果”重新读取精修记录（只读，不会花钱）；确认上一次的结果后，再决定要不要重新提交。`;
const PAID_GATE_CONTINUES = "处理后再点同一个按钮，会接着这次尚未提交的精修，不会产生第二份。";

/** How a failed start reads, and whether the next click must reuse the attempt's key. */
export function describeRefineFailure(error: unknown): RefineFailure {
  const info = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; httpStatus?: unknown; fix?: unknown; message?: unknown; details?: unknown };
  const code = typeof info.code === "string" ? info.code : "", status = typeof info.httpStatus === "number" ? info.httpStatus : 0;
  const detail = formatApiError(error);
  const reasonCode = typeof info.details === "object" && info.details !== null ? (info.details as { reason_code?: unknown }).reason_code : undefined;
  if (code === REFINE_RESULT_UNKNOWN || reasonCode === REFINE_RESULT_UNKNOWN) {
    const message = typeof info.message === "string" && info.message.trim() ? `（Runtime 的说明：${info.message.trim()}）` : "";
    return { kind: "result_unknown", keepKey: true, text: `没有发送这次精修。${UNKNOWN_CHECK_TEXT}${message}` };
  }
  if (code.startsWith("PAID_")) {
    const fix = typeof info.fix === "string" && info.fix.trim() ? ` 处理建议：${info.fix.trim()}` : "";
    return { kind: "paid_gate", keepKey: true, text: `${PAID_GATE_HEAD[code] ?? "付费闸门没有放行。这次没有提交，没有产生费用。"}${typeof info.message === "string" && info.message.trim() ? `（${info.message.trim()}）` : ""}${fix} ${PAID_GATE_CONTINUES}` };
  }
  if (code === "RUNTIME_MAINTENANCE") return { kind: "refused", keepKey: true, text: "Runtime 正在维护，这次没有提交。稍后再点同一个按钮重试。" };
  if (status === 0 || status >= 500) return { kind: "unknown", keepKey: true, text: "没有收到 Runtime 的确认，这次精修可能已经提交。先看下面的精修记录；再点同一个按钮会沿用同一个提交编号，不会重复付费。" };
  if (status === 422 || status === 409 || status === 400 || status === 403 || status === 404) return { kind: "refused", keepKey: false, text: `Runtime 没有接受这次精修，没有提交：${detail}` };
  return { kind: "other", keepKey: false, text: detail };
}

export type StartOutcome = { ok: true; refinement: ImageRefinement } | { ok: false; failure: RefineFailure };

export interface RefineStarterOptions {
  client: { startImageRefine(materialId: string, input: { action: ImageRefineAction; idempotency_key: string }): Promise<ImageRefinement> };
  keys: AttemptKeys;
  /** Re-read after the start (a started refinement shows up in the list; an unknown result may already be in it). */
  store?: Pick<ImageRefineStore, "refresh">;
}

export interface RefineStarter {
  /** Starts one refinement. A second call for the same image and action while one is in flight returns the same promise: one request, one payment. */
  start(materialId: string, action: ImageRefineAction): Promise<StartOutcome>;
}

export function createRefineStarter(options: RefineStarterOptions): RefineStarter {
  const inflight = new Map<string, Promise<StartOutcome>>();
  return {
    start(materialId, action) {
      const slot = `${materialId}\n${action}`, held = inflight.get(slot);
      if (held) return held;
      const run = (async (): Promise<StartOutcome> => {
        try {
          const refinement = await options.client.startImageRefine(materialId, { action, idempotency_key: options.keys.keyFor(materialId, action) });
          options.keys.settle(materialId, action);
          void options.store?.refresh(materialId);
          return { ok: true, refinement };
        } catch (error) {
          const failure = describeRefineFailure(error);
          if (!failure.keepKey) options.keys.settle(materialId, action);
          // Whatever the answer, the Runtime's own list is the truth about what exists now (an unsubmitted refinement it carries on with, an unconfirmed one).
          void options.store?.refresh(materialId);
          return { ok: false, failure };
        }
      })().finally(() => { inflight.delete(slot); });
      inflight.set(slot, run);
      return run;
    },
  };
}

export const refineStarter: RefineStarter = createRefineStarter({
  client: { startImageRefine: async (id, input) => (await import("./api.ts")).sdk.startImageRefine(id, input) },
  keys: createAttemptKeys(), store: imageRefineStore,
});

// ---- sentences of the page --------------------------------------------------------------------------------------------------------------------

export const optionOf = (view: Pick<ImageRefineView, "options">, action: ImageRefineAction): ImageRefineOption | undefined => view.options.find(item => item.action === action);

/** The options in the page's fixed order, each once. */
export function orderedOptions(view: Pick<ImageRefineView, "options">): ImageRefineOption[] {
  return REFINE_ACTIONS.flatMap(action => { const option = optionOf(view, action); return option ? [option] : []; });
}

/** How many refinements of this image and action have a result nobody has confirmed (they may already be charged). */
export const unknownCount = (view: Pick<ImageRefineView, "refinements">, action: ImageRefineAction): number => view.refinements.filter(item => item.action === action && item.state === "unknown").length;

/** The line under an action: what it would produce when available, the Runtime's reason when not. */
export function optionNote(option: ImageRefineOption): string {
  if (!option.available) return option.reason?.trim() || "当前不可用";
  return [sizeText(option.output_size) ? `输出 ${sizeText(option.output_size)}` : null, option.model_label, estimateText(option.estimate_coins)].filter(Boolean).join(" · ");
}

export interface OptionStatus {
  /** The action may be started from this answer. */
  enabled: boolean;
  /** The line under the button: what it would produce, or why it cannot be started (always visible text). */
  note: string;
  /** What stops it: the Runtime's own `available: false`, or an earlier result nobody has confirmed. */
  blockedBy: "runtime" | "unknown" | null;
  /** Show the read-only "核对结果" next to the note. */
  offerCheck: boolean;
}

/**
 * What one action looks like in the block. The Runtime decides availability; the one thing the page adds is the unconfirmed result: while an earlier
 * refinement of the same image and action is in state `unknown` (it may already be charged) the start is not offered at all, the reason is shown and the
 * read-only check takes its place. The Runtime refuses such a start too (409 REFINE_RESULT_UNKNOWN); this keeps the click from ever being made.
 */
export function optionStatus(view: Pick<ImageRefineView, "refinements">, option: ImageRefineOption): OptionStatus {
  const unconfirmed = unknownCount(view, option.action) > 0 || String(option.reason_code) === REFINE_RESULT_UNKNOWN;
  if (!option.available) return { enabled: false, note: optionNote(option), blockedBy: "runtime", offerCheck: unconfirmed };
  if (unconfirmed) return { enabled: false, note: UNKNOWN_CHECK_TEXT, blockedBy: "unknown", offerCheck: true };
  return { enabled: true, note: optionNote(option), blockedBy: null, offerCheck: false };
}

/** The page shows nothing at all for something that is not an image (every option says so) and has no history. */
export function refineHidden(view: ImageRefineView): boolean {
  return view.refinements.length === 0 && view.options.length > 0 && view.options.every(option => !option.available && option.reason_code === "NOT_IMAGE");
}

export interface RefineConfirmCopy {
  title: string;
  confirmLabel: string;
  /** Label / value pairs: action, source size, output size, model, estimate. */
  facts: Array<[string, string]>;
  notes: string[];
  /** Why this cannot be confirmed (an unconfirmed result of the same kind): the dialog shows it and offers no confirm. Null when it can. */
  blocked: string | null;
}

/** The confirmation of one paid refinement: the action, the output size, the model and the estimated coins, with the notes that apply. */
export function refineConfirmCopy(view: Pick<ImageRefineView, "source_size" | "refinements">, option: ImageRefineOption): RefineConfirmCopy {
  const label = REFINE_ACTION_LABEL[option.action];
  const earlier = view.refinements.filter(item => item.action === option.action);
  const running = earlier.filter(isActiveRefinement).length, done = earlier.filter(item => item.state === "succeeded").length, unconfirmed = unknownCount(view, option.action);
  const notes = ["这是付费操作：确认后立即提交到云端，并经过付费闸门。结果作为新图保存，原图不变；可以关闭预览，进度会自动更新。"];
  if (unconfirmed) notes.unshift(`这张图有 ${unconfirmed} 个${REFINE_ACTION_SHORT[option.action]}的${UNKNOWN_RESULT_SENTENCE}，再提交可能再付一次费。`);
  if (running) notes.push(`这张图已有 ${running} 个同类精修在进行中，再提交会再付一次费。`);
  else if (done) notes.push(`这张图已经做过 ${done} 次${REFINE_ACTION_SHORT[option.action]}，再提交会得到另一张新图，再付一次费。`);
  return {
    title: `确认${option.action === "upscale" ? "超分" : "生成 2K"}`,
    confirmLabel: `确认${label}`,
    facts: [
      ["操作", option.action === "upscale" ? "用 VOSR2 把这张图固定放大 2 倍" : "用这张图原来的提示词和随机种子，重新生成一张 2K 图"],
      ...(sizeText(view.source_size) ? [["原图尺寸", sizeText(view.source_size)!] as [string, string]] : []),
      ["输出尺寸", sizeText(option.output_size) ?? "以实际结果为准"],
      ["模型", option.model_label ?? "由 Runtime 选定的方案"],
      ["估算费用", `${estimateText(option.estimate_coins)}（${ESTIMATE_DISCLAIMER}）`],
    ],
    notes,
    blocked: unconfirmed ? UNKNOWN_CHECK_TEXT : null,
  };
}

export const REFINEMENT_STATE_LABEL: Record<ImageRefineState, string> = { submitted: "进行中", running: "进行中", succeeded: "已完成", failed: "失败", unknown: "结果未确认" };
export const REFINEMENT_STATE_TONE: Record<ImageRefineState, "run" | "done" | "fail" | "stall"> = { submitted: "run", running: "run", succeeded: "done", failed: "fail", unknown: "stall" };

export interface RefineNotice { tone: "ok" | "warn" | "danger"; title: string; text: string }

/** What the page says after a start returned. */
export function startNotice(action: ImageRefineAction, outcome: StartOutcome): RefineNotice {
  if (!outcome.ok) {
    const { failure } = outcome;
    if (failure.kind === "paid_gate") return { tone: "danger", title: "付费闸门没有放行", text: failure.text };
    if (failure.kind === "result_unknown") return { tone: "warn", title: `${REFINE_ACTION_SHORT[action]}没有发送：上一次结果未确认`, text: failure.text };
    if (failure.kind === "unknown") return { tone: "warn", title: "没有收到 Runtime 的确认", text: failure.text };
    return { tone: "danger", title: `${REFINE_ACTION_SHORT[action]}没有开始`, text: failure.text };
  }
  const { refinement } = outcome;
  // A retry with the same key answers with the refinement that already exists, in whatever state it has reached: say that state, not "submitted".
  if (refinement.state === "unknown") return { tone: "warn", title: `${REFINE_ACTION_SHORT[action]}的结果未确认`, text: `这是同一次精修的记录：Runtime 还没有确认云端有没有收到、是否已扣费。${UNKNOWN_CHECK_TEXT}` };
  if (refinement.state === "failed") return { tone: "danger", title: `${REFINE_ACTION_SHORT[action]}没有成功`, text: refinement.error?.trim() || "云端没有给出原因。可以在下面的精修记录里查看。" };
  if (refinement.state === "succeeded") return { tone: "ok", title: `${REFINE_ACTION_SHORT[action]}已完成`, text: "结果是一张新图，可以在下面的精修记录里打开；原图不变。" };
  return { tone: "ok", title: `${REFINE_ACTION_SHORT[action]}已提交`, text: "结果会作为新图保存，原图不变。进度见下面的精修记录，会自动更新，可以先关闭预览。" };
}
