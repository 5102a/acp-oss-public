import { useState, useRef, useCallback } from "react";

export type HistoryEntry = {
  label: string;
  undo: () => Promise<void> | void;
  redo: () => Promise<void> | void;
};

export function useHistory(limit: number = 50): {
  push: (entry: HistoryEntry) => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  canUndo: boolean;
  canRedo: boolean;
  lastLabel: string | null;
  clear: () => void;
  isExecuting: boolean;
} {
  const [past, setPast] = useState<HistoryEntry[]>([]);
  const [future, setFuture] = useState<HistoryEntry[]>([]);
  const [isExecuting, setIsExecuting] = useState(false);
  const isExecutingRef = useRef(false);

  const pastRef = useRef<HistoryEntry[]>(past);
  pastRef.current = past;
  const futureRef = useRef<HistoryEntry[]>(future);
  futureRef.current = future;

  const push = useCallback(
    (entry: HistoryEntry) => {
      if (isExecutingRef.current) return;
      setPast((prev) => {
        const next = [...prev, entry];
        if (next.length > limit) {
          return next.slice(next.length - limit);
        }
        return next;
      });
      setFuture([]);
    },
    [limit]
  );

  const undo = useCallback(async () => {
    if (isExecutingRef.current) return;
    const currentPast = pastRef.current;
    if (currentPast.length === 0) return;

    const entry = currentPast[currentPast.length - 1];
    isExecutingRef.current = true;
    setIsExecuting(true);
    try {
      await entry.undo();
      setPast((prev) => prev.slice(0, prev.length - 1));
      setFuture((prev) => [...prev, entry]);
    } catch (err) {
      console.error(`[useHistory] Undo failed for "${entry.label}":`, err);
    } finally {
      isExecutingRef.current = false;
      setIsExecuting(false);
    }
  }, []);

  const redo = useCallback(async () => {
    if (isExecutingRef.current) return;
    const currentFuture = futureRef.current;
    if (currentFuture.length === 0) return;

    const entry = currentFuture[currentFuture.length - 1];
    isExecutingRef.current = true;
    setIsExecuting(true);
    try {
      await entry.redo();
      setFuture((prev) => prev.slice(0, prev.length - 1));
      setPast((prev) => {
        const next = [...prev, entry];
        if (next.length > limit) {
          return next.slice(next.length - limit);
        }
        return next;
      });
    } catch (err) {
      console.error(`[useHistory] Redo failed for "${entry.label}":`, err);
    } finally {
      isExecutingRef.current = false;
      setIsExecuting(false);
    }
  }, [limit]);

  const clear = useCallback(() => {
    setPast([]);
    setFuture([]);
  }, []);

  const canUndo = past.length > 0 && !isExecuting;
  const canRedo = future.length > 0 && !isExecuting;
  const lastLabel = past.length > 0 ? past[past.length - 1].label : null;

  return {
    push,
    undo,
    redo,
    canUndo,
    canRedo,
    lastLabel,
    clear,
    isExecuting,
  };
}
