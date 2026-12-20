import { classifyCanvasBytes, classifyCanvasFile, type CanvasImport } from "../../canvas-import.ts";
import { DND_MIME, NODE_CATALOG, type NodeTemplate } from "../../node-catalog.ts";
import { fileDropPositions, type CanvasPoint } from "./input-policy.ts";

export interface CanvasResourceInputPorts {
  screenToFlow(point: CanvasPoint): CanvasPoint;
  viewport(): { width: number; height: number };
  selectedNodeIds(): string[];
  nodeKind(nodeId: string): string | undefined;
  clipboard(): { token: string | null; hasNode: boolean; hasSelection: boolean };
  pasteNode(point?: CanvasPoint): Promise<void>;
  pasteSelection(point?: CanvasPoint): Promise<void>;
  importWorkflow?: (content: string, point?: CanvasPoint, replaceNodeId?: string) => void | Promise<void>;
  insertMaterial(imported: Exclude<CanvasImport, { kind: "workflow" }>, point?: CanvasPoint, replaceNodeId?: string): Promise<void>;
  addNode(template: NodeTemplate, point: CanvasPoint): Promise<void>;
  createSubject?: (subjectId: string, name: string, point: CanvasPoint) => void;
  message(text: string, type: "info" | "error"): void;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Consumes imported bytes through the same material/workflow ports for paste and drop. */
async function consume(imported: CanvasImport, ports: CanvasResourceInputPorts, point?: CanvasPoint, replaceNodeId?: string): Promise<void> {
  if (imported.kind === "workflow") {
    if (replaceNodeId && ports.nodeKind(replaceNodeId) !== "workflow") throw new Error("选中节点不是工作流类型，未替换内容");
    if (!ports.importWorkflow) throw new Error("当前画布暂不支持导入工作流");
    await ports.importWorkflow(imported.content, point, replaceNodeId);
  } else {
    await ports.insertMaterial(imported, point, replaceNodeId);
  }
}

export async function pasteCanvasResources(text: string, files: File[], ports: CanvasResourceInputPorts): Promise<void> {
  const viewport = ports.viewport();
  const point = ports.screenToFlow({ x: viewport.width / 2, y: viewport.height / 2 });
  const clipboard = ports.clipboard();
  if (text && text === clipboard.token && (clipboard.hasNode || clipboard.hasSelection)) {
    if (clipboard.hasSelection) await ports.pasteSelection(point);
    else await ports.pasteNode(point);
    return;
  }
  const selected = ports.selectedNodeIds();
  const replaceNodeId = selected.length === 1 ? selected[0] : undefined;
  for (let index = 0; index < (files.length || 1); index++) {
    try {
      const imported = files.length ? await classifyCanvasFile(files[index]!)
        : classifyCanvasBytes(text.trim().startsWith("{") ? "clipboard.json" : "clipboard.txt", new TextEncoder().encode(text));
      const next = { x: point.x + index * 250, y: point.y };
      await consume(imported, ports, replaceNodeId || imported.kind === "workflow" ? next : undefined, replaceNodeId);
    } catch (error) { ports.message(message(error), "error"); }
  }
}

export async function dropCanvasResources(data: Pick<DataTransfer, "getData" | "files">, screenPoint: CanvasPoint, ports: CanvasResourceInputPorts): Promise<void> {
  const point = ports.screenToFlow(screenPoint);
  const subjectRaw = data.getData("application/acp-subject");
  if (subjectRaw) {
    try {
      const subject = JSON.parse(subjectRaw) as { subject_id?: string; name?: string };
      if (subject.subject_id && subject.name) { ports.createSubject?.(subject.subject_id, subject.name, point); return; }
    } catch { /* Try other advertised representations. */ }
  }
  const materialRaw = data.getData("application/acp-material");
  if (materialRaw) {
    try {
      const material = JSON.parse(materialRaw) as { material_id?: string; name?: string; mime?: string };
      if (material.material_id) {
        const name = material.name || "素材节点";
        const mime = (material.mime || "").toLowerCase();
        const key = mime.startsWith("video") ? "material.video" : mime.startsWith("audio") ? "material.audio"
          : mime.startsWith("text") || mime.includes("json") ? "material.text" : "material.image";
        const base = NODE_CATALOG.find((category) => category.key === "material")?.items.find((template) => template.key === key);
        if (!base) throw new Error(`当前节点库不支持 ${key}`);
        await ports.addNode({ ...base, title: name, defaultParams: { ...base.defaultParams, material_id: material.material_id, label: name, mime: material.mime } }, point);
        return;
      }
    } catch (error) { ports.message(message(error), "error"); return; }
  }
  const files = Array.from(data.files ?? []);
  if (files.length) {
    const positions = fileDropPositions(files.length, screenPoint, ports.viewport());
    for (let index = 0; index < files.length; index++) {
      try { await consume(await classifyCanvasFile(files[index]!), ports, ports.screenToFlow(positions[index]!)); }
      catch (error) { ports.message(message(error), "error"); }
    }
    return;
  }
  const rawText = data.getData("application/json") || data.getData("text/plain");
  if (rawText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText) as { nodes?: unknown; version?: unknown };
      if (parsed && (Array.isArray(parsed.nodes) || parsed.version)) {
        await consume(classifyCanvasBytes("dropped.json", new TextEncoder().encode(rawText)), ports, point);
        return;
      }
    } catch (error) {
      if (!data.getData(DND_MIME)) { ports.message(message(error), "error"); return; }
    }
  }
  const templateRaw = data.getData(DND_MIME);
  if (templateRaw) {
    try { await ports.addNode(JSON.parse(templateRaw) as NodeTemplate, point); }
    catch (error) { ports.message(message(error), "error"); }
    return;
  }
  ports.message("未识别的拖入内容，请拖拽主体卡片、素材、工作流文件或节点模板", "info");
}
