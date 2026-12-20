import { useEffect, useState } from "react";
import { materialDownloadUrl } from "../../api.ts";

/** Text documents above this size are not read into the page (a link to the file is shown instead). */
export const MATERIAL_TEXT_LIMIT = 256 * 1024;

export type MaterialTextState = { status: "idle" } | { status: "loading" } | { status: "ready"; text: string; truncated: boolean } | { status: "error"; message: string };

/** Reads one text/JSON material (the script, the segments table, the baseline) once per id. Immutable by sha256, so there is no refresh. */
export function useMaterialText(materialId: string | null | undefined): MaterialTextState {
  const [state, setState] = useState<{ id: string | null; value: MaterialTextState }>({ id: null, value: { status: "idle" } });
  useEffect(() => {
    if (!materialId) { setState({ id: null, value: { status: "idle" } }); return; }
    const controller = new AbortController();
    setState({ id: materialId, value: { status: "loading" } });
    void (async () => {
      try {
        const response = await fetch(materialDownloadUrl(materialId), { signal: controller.signal });
        if (!response.ok) throw new Error(`素材内容读取失败（${response.status}）`);
        const text = await response.text();
        if (!controller.signal.aborted) setState({ id: materialId, value: { status: "ready", text: text.slice(0, MATERIAL_TEXT_LIMIT), truncated: text.length > MATERIAL_TEXT_LIMIT } });
      } catch (failure) {
        if (!controller.signal.aborted) setState({ id: materialId, value: { status: "error", message: failure instanceof Error ? failure.message : "素材内容读取失败" } });
      }
    })();
    return () => controller.abort();
  }, [materialId]);
  return state.id === (materialId ?? null) ? state.value : materialId ? { status: "loading" } : { status: "idle" };
}
