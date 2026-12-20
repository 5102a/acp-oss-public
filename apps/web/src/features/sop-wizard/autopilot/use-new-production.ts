/**
 * The two calls behind the 新建制作 dialog: the estimate that follows the brief (read only; asked again 400 ms after the last change, and never for a brief that is not complete), and
 * 「确认费用并开工」 (create the draft with a stable idempotency key, then the user's own start confirmation with the digest the user saw). A click that fails halfway is safe to repeat: the
 * same key with the same brief returns the same draft, and the same digest returns the same grant.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AutopilotBriefInput, AutopilotEstimate, AutopilotProductionView } from "@acp/contract/autopilot";
import { formatApiError } from "../../../api.ts";
import { briefKey } from "../new-production-model.ts";
import { ESTIMATE_CHANGED_CODE, REVISION_CONFLICT_CODE, defaultAutopilotClient, type AutopilotClient } from "./autopilot-client.ts";

export const ESTIMATE_DEBOUNCE_MS = 400;

export interface EstimateState { status: "idle" | "loading" | "ready" | "error"; estimate: AutopilotEstimate | null; error: string | null; refresh: () => void }

/** The estimate of the brief the user has filled in (null while the brief is incomplete). The last good estimate stays while the next one is being read, but is not offered to confirm. */
export function useEstimate(brief: AutopilotBriefInput | null, client: AutopilotClient = defaultAutopilotClient): EstimateState {
  const key = brief ? briefKey(brief) : null, briefRef = useRef(brief);
  briefRef.current = brief;
  const [state, setState] = useState<{ key: string | null; status: EstimateState["status"]; estimate: AutopilotEstimate | null; error: string | null }>({ key: null, status: "idle", estimate: null, error: null });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (key === null || !briefRef.current) { setState({ key: null, status: "idle", estimate: null, error: null }); return; }
    const controller = new AbortController(), current = briefRef.current;
    setState(previous => ({ key, status: "loading", estimate: previous.key === key ? previous.estimate : null, error: null }));
    const timer = setTimeout(() => {
      client.estimate(current, controller.signal).then(
        estimate => { if (!controller.signal.aborted) setState({ key, status: "ready", estimate, error: null }); },
        failure => { if (!controller.signal.aborted) setState({ key, status: "error", estimate: null, error: formatApiError(failure) }); });
    }, ESTIMATE_DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, nonce, client]);
  const refresh = useCallback(() => setNonce(value => value + 1), []);
  const live = state.key === key;
  return { status: key === null ? "idle" : live ? state.status : "loading", estimate: live ? state.estimate : null, error: live ? state.error : null, refresh };
}

export interface StartNotice { tone: "warn" | "danger"; text: string }
export interface StartState { busy: boolean; notice: StartNotice | null; start: (brief: AutopilotBriefInput, estimate: AutopilotEstimate) => Promise<AutopilotProductionView | null>; createDraft: (brief: AutopilotBriefInput) => Promise<AutopilotProductionView | null> }

const newKey = (): string => `page-${globalThis.crypto.randomUUID()}`;

/**
 * 确认费用并开工. The idempotency key lives as long as the brief it was made for: the same brief clicked twice (or retried after a failure) is one production, a changed brief is a new one.
 * A changed estimate (409) asks the dialog for a fresh one instead of failing; the production is the dialog's to open when this returns it.
 */
export function useStartProduction(client: AutopilotClient = defaultAutopilotClient, onStale: () => void = () => undefined): StartState {
  const made = useRef<{ brief: string; key: string; production: AutopilotProductionView | null } | null>(null);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<StartNotice | null>(null);
  const start = useCallback(async (brief: AutopilotBriefInput, estimate: AutopilotEstimate): Promise<AutopilotProductionView | null> => {
    const text = briefKey(brief);
    if (!made.current || made.current.brief !== text) made.current = { brief: text, key: newKey(), production: null };
    const mine = made.current;
    setBusy(true); setNotice(null);
    try {
      const draft = mine.production ?? (await client.create(brief, mine.key)).production;
      mine.production = draft;
      const confirmed = await client.confirmStart(draft.production_id, estimate.digest, draft.revision);
      return confirmed.production;
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      if (code === ESTIMATE_CHANGED_CODE) { setNotice({ tone: "warn", text: "费用估算刚刚变了（例如费率更新），已刷新，请看过新的估算后再点一次。" }); onStale(); }
      else if (code === REVISION_CONFLICT_CODE) { mine.production = null; setNotice({ tone: "warn", text: "这次制作刚刚有变化，请再点一次「确认费用并开工」。" }); }
      else setNotice({ tone: "danger", text: formatApiError(failure) });
      return null;
    } finally { setBusy(false); }
  }, [client, onStale]);
  const createDraft = useCallback(async (brief: AutopilotBriefInput): Promise<AutopilotProductionView | null> => {
    const text = briefKey(brief);
    if (!made.current || made.current.brief !== text) made.current = { brief: text, key: newKey(), production: null };
    setBusy(true); setNotice(null);
    try { return made.current.production ??= (await client.create(brief, made.current.key)).production; }
    catch (failure) { setNotice({ tone: "danger", text: formatApiError(failure) }); return null; }
    finally { setBusy(false); }
  }, [client]);
  return { busy, notice, start, createDraft };
}
