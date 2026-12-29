/**
 * The state of the storyboard step: the toggles and notes the user changed on the page and has not saved (the draft), the saved edits, and the two human-only buttons
 * (「保存修改，交给 Agent 重排」 and 「确认分镜」). The page calls this ONCE and hands the controller to MvStoryboardStep and to the footer, so the footer's 「还差：…」 and
 * the step body read the same blockers. The draft survives a reload of the page (sessionStorage, per storyboard); a new storyboard (the agent replanned) starts a clean draft.
 *
 * Both writes are page buttons only: the saves go through putMvStoryboardEdits and the confirmation through the existing MvClient.confirmStoryboard; agents never call them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AvsRenderMode, MvAspectView, MvStoryboardEdits, MvStoryboardView } from "@acp/contract/video";
import { aspectTagOf, storyboardConfirmGate } from "../../mv/mv-model.ts";
import { defaultMvClient, type MvClient } from "../../mv/mv-client.ts";
import { useAction } from "../../mv/MvDecisionCards.tsx";
import { getMvStoryboardEdits, putMvStoryboardEdits, type MvEditsTransport } from "./mv-edits-client.ts";
import { strategiesForMode, buildEditsInput, buildMvWizardModel, newestEdits, savedNote, savedNotes, type AvsShotTemplateDraft, type MvWizardModel } from "./mv-wizard-model.ts";

type Outcome = { tone: "ok" | "warn" | "danger"; text: string } | null;
interface DraftState { toggles: Record<string, boolean>; notes: Record<string, string>; note: string | undefined; templates: Record<string, AvsShotTemplateDraft> }
const EMPTY: DraftState = { toggles: {}, notes: {}, note: undefined, templates: {} };

export interface MvStoryboardController {
  model: MvWizardModel;
  /** The newest edits the page knows (the storyboard view's, the last read and the last save). */
  edits: MvStoryboardEdits | null;
  /** Lip-sync in effect per shot, and the notes in effect (saved ones with the draft over them). */
  toggles: Record<string, boolean>;
  notes: Record<string, string>;
  note: string;
  setLipSync: (shotId: string, lipSync: boolean) => void;
  turnOff: (shotId: string) => void;
  setNote: (shotId: string, text: string) => void;
  setOverallNote: (text: string) => void;
  templateDrafts: Record<string, AvsShotTemplateDraft>;
  setOfflineMode: (mode: AvsRenderMode) => void;
  setTemplateEdit: (shotId: string, patch: AvsShotTemplateDraft) => void;
  /** Puts a note on the shot asking the agent to add a person (it goes with the next save). */
  askAgent: (shotId: string) => void;
  /** Drop every unsaved change. */
  discard: () => void;
  save: () => Promise<boolean>;
  confirm: () => Promise<boolean>;
  busy: boolean;
  outcome: Outcome;
  clearOutcome: () => void;
  /** The estimate has no number: the user has to tick 「花费以实际为准」 first. */
  needsAck: boolean;
  ackText: string | null;
  ack: boolean;
  setAck: (value: boolean) => void;
  /** True when 「确认分镜」 can be pressed now (blockers empty and the ack given where one is needed). */
  canConfirm: boolean;
  preflightPreviewReady?: boolean;
  setPreflightPreviewReady?: (ready: boolean) => void;
  preflightReview?: import("@acp/contract/video").MvPreflightReview;
  setPreflightReview?: (review: import("@acp/contract/video").MvPreflightReview | undefined) => void;
}
export interface MvStoryboardControllerOptions {
  aspect: MvAspectView;
  storyboard: MvStoryboardView | null;
  songId: string;
  onChanged: () => void;
  client?: MvClient;
  /** Test seam for the edits routes. */
  editsTransport?: MvEditsTransport;
}

const storageKey = (songId: string, aspect: MvAspectView, storyboard: MvStoryboardView | null): string | null =>
  storyboard ? `acp.mvw.draft.${songId}.${aspectTagOf(aspect.aspect)}.${storyboard.storyboard_id}` : null;
function loadDraft(key: string | null): DraftState {
  if (!key || typeof sessionStorage === "undefined") return EMPTY;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return EMPTY;
    const value = JSON.parse(raw) as Partial<DraftState>;
    return { toggles: value.toggles && typeof value.toggles === "object" ? value.toggles : {}, notes: value.notes && typeof value.notes === "object" ? value.notes : {}, note: typeof value.note === "string" ? value.note : undefined, templates: value.templates && typeof value.templates === "object" ? value.templates : {} };
  } catch { return EMPTY; }
}
function storeDraft(key: string | null, draft: DraftState): void {
  if (!key || typeof sessionStorage === "undefined") return;
  try {
    if (!Object.keys(draft.toggles).length && !Object.keys(draft.notes).length && !Object.keys(draft.templates).length && draft.note === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(draft));
  } catch { /* a full or blocked storage only loses the draft across reloads */ }
}

export function useMvStoryboardController({ aspect, storyboard, songId, onChanged, client = defaultMvClient, editsTransport }: MvStoryboardControllerOptions): MvStoryboardController {
  const key = storageKey(songId, aspect, storyboard);
  const [draftKey, setDraftKey] = useState(key);
  const [draft, setDraft] = useState<DraftState>(() => loadDraft(key));
  const [fetched, setFetched] = useState<MvStoryboardEdits | null>(null);
  const [preflightPreviewReady, setPreflightPreviewReady] = useState(false);
  const [preflightReview, setPreflightReview] = useState<import("@acp/contract/video").MvPreflightReview>();
  const [ack, setAck] = useState(false);
  const action = useAction(onChanged);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // A new storyboard (the agent replanned) starts a clean draft; the saved edits of the old one no longer count.
  if (draftKey !== key) { setDraftKey(key); setDraft(loadDraft(key)); setFetched(null); setAck(false); setPreflightReview(undefined); setPreflightPreviewReady(false); }
  useEffect(() => { storeDraft(key, draft); }, [key, draft]);
  // An older Runtime sends no `edits` on the storyboard view: read the edits route once (404 = none; an unreadable route is not an error here).
  const hasEditsField = storyboard?.edits !== undefined;
  useEffect(() => {
    if (!storyboard || hasEditsField) return;
    const abort = new AbortController();
    void getMvStoryboardEdits(songId, aspect.aspect, editsTransport ?? {}, abort.signal).then(result => { if (mounted.current) setFetched(result); }).catch(() => undefined);
    return () => abort.abort();
  }, [songId, aspect.aspect, storyboard?.storyboard_id, hasEditsField, editsTransport]);

  const edits = useMemo(() => newestEdits(storyboard, storyboard?.edits, fetched), [storyboard, fetched]);
  const model = useMemo(() => buildMvWizardModel({ aspect, storyboard, edits, draft: draft.toggles, draft_notes: draft.notes, draft_templates: draft.templates, preflight_reviewed: Boolean(preflightReview), preflight_preview_ready: preflightPreviewReady, ...(draft.note !== undefined ? { draft_note: draft.note } : {}) }),
    [aspect, storyboard, edits, draft, preflightReview, preflightPreviewReady]);
  const gate = storyboardConfirmGate(storyboard);
  const needsAck = gate.allowed && gate.needsAck;
  const canConfirm = model.can_confirm_storyboard && (!needsAck || ack);

  const setLipSync = useCallback((shotId: string, lipSync: boolean) => setDraft(current => ({ ...current, toggles: { ...current.toggles, [shotId]: lipSync } })), []);
  const setNote = useCallback((shotId: string, text: string) => setDraft(current => ({ ...current, notes: { ...current.notes, [shotId]: text } })), []);
  const setOverallNote = useCallback((text: string) => setDraft(current => ({ ...current, note: text })), []);
  const setTemplateEdit = useCallback((shotId: string, patch: AvsShotTemplateDraft) => setDraft(current => ({
    ...current,
    templates: { ...current.templates, [shotId]: { ...current.templates[shotId], ...patch } },
  })), []);
  const setOfflineMode = (mode: AvsRenderMode) => {
    if (!storyboard) return;
    const choices = strategiesForMode(storyboard.shots, mode);
    setDraft(current => ({ ...current, templates: Object.fromEntries(Object.entries(choices).map(([id, render_strategy]) =>
      [id, { ...current.templates[id], render_strategy }])) }));
  };
  const notes = useMemo(() => ({ ...savedNotes(storyboard, edits), ...draft.notes }), [storyboard, edits, draft.notes]);
  const note = draft.note ?? savedNote(storyboard, edits);

  const save = async (): Promise<boolean> => {
    if (!storyboard || !model.can_save) return false;
    const body = buildEditsInput({ storyboard, edits, draft: draft.toggles, notes: draft.notes, draft_templates: draft.templates, ...(draft.note !== undefined ? { note: draft.note } : {}) });
    return action.run("保存修改没有成功", "已保存，Agent 会按你的修改重排分镜；重排好之前不能确认分镜", async () => {
      const stored = await putMvStoryboardEdits(songId, aspect.aspect, body, editsTransport ?? {});
      if (mounted.current) { setFetched(stored); setDraft(EMPTY); }
    });
  };
  const confirm = async (): Promise<boolean> => {
    if (!storyboard || !canConfirm) return false;
    return action.run("确认分镜没有记录成功", "已确认分镜和费用估算，接下来由 Agent 生成镜头", () => client.confirmStoryboard(songId, aspect.aspect, storyboard, preflightReview));
  };
  const askAgent = (shotId: string): void => {
    const singer = storyboard?.singer?.name;
    setDraft(current => current.notes[shotId]?.trim() || notes[shotId]?.trim() ? current
      : { ...current, notes: { ...current.notes, [shotId]: `请给镜头 ${shotId} 加上人物${singer ? `（${singer}）` : ""}，嘴型对上这一镜的歌词` } });
  };

  return {
    model, edits, toggles: model.toggles, notes, note, setLipSync, turnOff: shotId => setLipSync(shotId, false), setNote, setOverallNote, templateDrafts: draft.templates, setTemplateEdit, setOfflineMode, askAgent, discard: () => setDraft(EMPTY),
    preflightPreviewReady, setPreflightPreviewReady, preflightReview, setPreflightReview, save, confirm, busy: action.busy, outcome: action.outcome, clearOutcome: action.clear, needsAck, ackText: needsAck ? gate.ackText : null, ack, setAck, canConfirm,
  };
}
