export type CanvasImport =
  | { kind: "workflow"; name: string; content: string }
  | { kind: "material"; name: string; mime: string; typeId: "structured-data" | "image" | "audio" | "video"; templateKey: "material.text" | "material.image" | "material.audio" | "material.video"; bytes: Blob | Uint8Array; text?: string };

const utf8 = new TextDecoder("utf-8", { fatal: true });

function starts(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, from: number, count: number): string {
  return String.fromCharCode(...bytes.slice(from, from + count));
}

/** File extension is only a hint; binary types are checked from their signatures. */
export function classifyCanvasBytes(name: string, bytes: Uint8Array, mimeHint = ""): CanvasImport {
  const extension = name.toLowerCase().split(".").at(-1) ?? "";
  const mime = mimeHint.toLowerCase();
  if (bytes.length === 0) throw new Error(`文件「${name}」为空`);
  const material = (typeId: "image" | "audio" | "video", templateKey: "material.image" | "material.audio" | "material.video", mediaMime: string): CanvasImport =>
    ({ kind: "material", name, bytes, typeId, templateKey, mime: mediaMime });

  if (starts(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) return material("image", "material.image", "image/png");
  if (starts(bytes, [255, 216, 255])) return material("image", "material.image", "image/jpeg");
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return material("image", "material.image", "image/webp");
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") return material("audio", "material.audio", "audio/wav");
  if (ascii(bytes, 0, 3) === "ID3" || (bytes.length > 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) return material("audio", "material.audio", "audio/mpeg");
  if (ascii(bytes, 4, 4) === "ftyp") return material("video", "material.video", "video/mp4");

  if (extension === "json" || mime === "application/json") {
    let content: string;
    let parsed: unknown;
    try {
      content = utf8.decode(bytes);
      parsed = JSON.parse(content);
    } catch {
      throw new Error(`文件「${name}」不是有效的 UTF-8 JSON`);
    }
    const doc = parsed && typeof parsed === "object" && "doc" in parsed ? (parsed as { doc: unknown }).doc : parsed;
    const valid = doc && typeof doc === "object" && !Array.isArray(doc) &&
      Array.isArray((doc as { nodes?: unknown }).nodes) &&
      (doc as { nodes: unknown[] }).nodes.length > 0 &&
      (doc as { nodes: unknown[] }).nodes.every((node) => node && typeof node === "object" && "id" in node && "type" in node) &&
      Array.isArray((doc as { links?: unknown }).links);
    if (!valid) throw new Error(`文件「${name}」不是可导入的 Comfy 工作流 JSON`);
    return { kind: "workflow", name, content: JSON.stringify(doc) };
  }
  if (extension === "txt" || extension === "md" || mime === "text/plain" || mime === "text/markdown") {
    try {
      const text = utf8.decode(bytes);
      if (text.includes("\0")) throw new Error("binary text");
      return { kind: "material", name, bytes, mime: "text/plain", typeId: "structured-data", templateKey: "material.text", text };
    } catch {
      throw new Error(`文件「${name}」不是有效的 UTF-8 文本`);
    }
  }
  throw new Error(`文件「${name}」格式不受支持；支持 TXT、MD、PNG、JPEG、WebP、MP3、WAV、MP4 和工作流 JSON`);
}

export async function classifyCanvasFile(file: File): Promise<CanvasImport> {
  const prefix = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  try {
    const detected = classifyCanvasBytes(file.name, prefix, file.type);
    if (detected.kind === "material" && detected.typeId !== "structured-data") return { ...detected, bytes: file };
  } catch {
    // Text and workflow JSON need complete UTF-8 input, checked below.
  }
  if (/\.(png|jpe?g|webp|mp3|wav|mp4)$/i.test(file.name) || /^(image|audio|video)\//.test(file.type)) {
    throw new Error(`文件「${file.name}」内容与媒体格式不匹配`);
  }
  return classifyCanvasBytes(file.name, new Uint8Array(await file.arrayBuffer()), file.type);
}
