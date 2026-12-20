import { useCallback, useEffect, useRef, useState } from "react";
import { api, formatApiError, type ProjectGraphView } from "../../api.ts";
import { CanvasRequestScope } from "./request-scope.ts";

type Options = { projectId: string; onGraphChange?: (graph: ProjectGraphView) => void;
  showToast: (text: string, tone: "info" | "success" | "error") => void; onBusy: (busy: boolean) => void };
export function useCanvasDocument(options: Options) {
  const latest = useRef(options); latest.current = options;
  const scope = useRef(new CanvasRequestScope()); scope.current.update(options.projectId);
  const [graph, setGraph] = useState<ProjectGraphView | null>(null);
  const [revisions, setRevisions] = useState<{ revision: number; summary: string; created_at: string }[]>([]);
  const graphRef = useRef(graph); graphRef.current = graph;
  const revisionsRef = useRef(revisions); revisionsRef.current = revisions;
  useEffect(() => () => scope.current.invalidate(), []);
  const load = useCallback(async () => {
    const current = latest.current; const ticket = scope.current.begin("graph-read");
    try {
      const next = await api.getGraph(current.projectId);
      if (!scope.current.isCurrent(ticket) || latest.current.projectId !== current.projectId || graphRef.current?.project_id === next.project_id && graphRef.current.revision > next.revision) return;
      setGraph(next); graphRef.current = next; current.onGraphChange?.(next);
      const history = await api.listGraphRevisions(current.projectId).catch(() => []);
      if (!scope.current.isCurrent(ticket)) return;
      setRevisions(history); revisionsRef.current = history;
    } catch (cause) { if (scope.current.isCurrent(ticket)) current.showToast(formatApiError(cause), "error"); }
  }, []);
  useEffect(() => { setGraph(null); graphRef.current = null; setRevisions([]); revisionsRef.current = []; }, [options.projectId]);
  const patchOps = useCallback(async (note: string, ops: Record<string, unknown>[]): Promise<boolean> => {
    const current = latest.current; const previous = graphRef.current;
    if (!previous || previous.project_id !== current.projectId) return false;
    const ticket = scope.current.begin("graph-write"); scope.current.begin("graph-read");
    current.onBusy(true);
    try {
      const next = await api.patchGraph(current.projectId, { base_revision: previous.revision, note, ops });
      if (!scope.current.isCurrent(ticket)) return false;
      setGraph(next); graphRef.current = next; current.onGraphChange?.(next);
      const history = await api.listGraphRevisions(current.projectId).catch(() => revisionsRef.current);
      if (scope.current.isCurrent(ticket)) { setRevisions(history); revisionsRef.current = history; }
      return true;
    } catch (cause) { if (scope.current.isCurrent(ticket)) current.showToast(formatApiError(cause), "error"); return false; }
    finally { if (scope.current.isCurrent(ticket)) current.onBusy(false); }
  }, []);
  return { graph, graphRef, revisions, load, patchOps };
}
