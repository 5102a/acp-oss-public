import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { canvasShortcut, ownsCanvasInput } from "./input-policy.ts";
import { dropCanvasResources, pasteCanvasResources, type CanvasResourceInputPorts } from "./resource-input.ts";

export interface CanvasInputPorts extends CanvasResourceInputPorts {
  hasSelection(): boolean;
  selectAll(): void;
  deleteSelected(): Promise<void>;
  copyNode(nodeId: string): void;
  copySelection(nodeIds: string[]): void;
}

/** Owns event subscription, text-editor exclusion and transfer feedback for one canvas. */
export function useCanvasInput(ports: CanvasInputPorts) {
  const latest = useRef(ports);
  latest.current = ports;
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!ownsCanvasInput(event.target)) return;
      const ports = latest.current;
      const action = canvasShortcut(event, ports.hasSelection());
      if (!action) return;
      if (action === "duplicate" && !ports.selectedNodeIds().length) return;
      event.preventDefault();
      if (action === "select-all") ports.selectAll();
      else if (action === "delete") void ports.deleteSelected();
      else {
        const ids = ports.selectedNodeIds();
        if (ids.length > 1) { ports.copySelection(ids); void ports.pasteSelection(); }
        else if (ids[0]) { ports.copyNode(ids[0]); void ports.pasteNode(); }
      }
    };
    const copy = (event: ClipboardEvent) => {
      if (!ownsCanvasInput(event.target)) return;
      const ports = latest.current;
      const ids = ports.selectedNodeIds();
      if (!ids.length) return;
      if (ids.length > 1) ports.copySelection(ids); else ports.copyNode(ids[0]!);
      const token = ports.clipboard().token;
      if (token && event.clipboardData) { event.clipboardData.setData("text/plain", token); event.preventDefault(); }
    };
    const paste = (event: ClipboardEvent) => {
      if (!ownsCanvasInput(event.target) || !event.clipboardData) return;
      const text = event.clipboardData.getData("text/plain");
      const files = Array.from(event.clipboardData.files);
      if (!text && !files.length) return;
      event.preventDefault();
      void pasteCanvasResources(text, files, latest.current).catch((error) => latest.current.message(String(error), "error"));
    };
    window.addEventListener("keydown", keydown);
    window.addEventListener("copy", copy);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("copy", copy);
      window.removeEventListener("paste", paste);
    };
  }, []);

  const onDragOver = useCallback((event: DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (event.dataTransfer.types.includes("Files")) setIsDraggingFile(true);
  }, []);
  const onDragLeave = useCallback((event: DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDraggingFile(false);
  }, []);
  const onDrop = useCallback(async (event: DragEvent) => {
    event.preventDefault();
    setIsDraggingFile(false);
    await dropCanvasResources(event.dataTransfer, { x: event.clientX, y: event.clientY }, latest.current);
  }, []);
  return { isDraggingFile, onDragOver, onDragLeave, onDrop };
}
