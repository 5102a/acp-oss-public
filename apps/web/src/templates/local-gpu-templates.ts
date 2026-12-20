/**
 * Built-in gallery templates that import a ComfyUI workflow with local model files: they only run on the local GPU.
 * While the Runtime reports `local_gpu_enabled: false` the gallery hides them; the blank canvas and the catalog templates stay.
 * Kept apart from `index.ts` (which imports the workflow JSON files with `?raw`) so it loads anywhere, tests included.
 */
export const LOCAL_GPU_TEMPLATE_IDS: ReadonlySet<string> = new Set(["t2i-krea2", "krea2-consistent", "image-edit-qwen", "h3-video"]);

export function visibleTemplates<T extends { id: string }>(templates: T[], localGpuEnabled: boolean): T[] {
  return localGpuEnabled ? templates : templates.filter((template) => !LOCAL_GPU_TEMPLATE_IDS.has(template.id));
}
