import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { api, materialDownloadUrl } from "./api.ts";
import { Alert, Button, Dialog, IconButton } from "./design-system/index.ts";
import "./canvas-text-editor.css";

type TextFormat = "plain" | "markdown";

export function CanvasTextEditing({ nodeId, projectId, title, initialText, initialFormat, materialId, anchorRef, startFullscreen = false, onSave, onClose }: {
  nodeId: string;
  projectId: string;
  title: string;
  initialText: string;
  initialFormat: TextFormat;
  materialId?: string;
  anchorRef: React.RefObject<HTMLDivElement>;
  startFullscreen?: boolean;
  onSave: (text: string, format: TextFormat) => void | Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [text, setText] = useState(initialText);
  const format: TextFormat = "markdown";
  const [fullscreen, setFullscreen] = useState(startFullscreen);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toolbarPosition, setToolbarPosition] = useState({ left: 20, top: 60, width: 420 });
  const importRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const savingRef = useRef(false);
  const editor = useEditor({
    extensions: [StarterKit.configure({ codeBlock: false, blockquote: false, horizontalRule: false }), Markdown.configure({ markedOptions: { gfm: true } })],
    content: initialText,
    contentType: "markdown",
    immediatelyRender: false,
    editorProps: {
      attributes: { class: "comfy-inline-text-editor nodrag nowheel", "aria-label": "Markdown 文本正文", spellcheck: "false" },
      handleDOMEvents: {
        pointerdown: (_view, event) => { event.stopPropagation(); return false; },
        dblclick: (_view, event) => { event.stopPropagation(); return false; },
      },
    },
    onUpdate: ({ editor: updated }) => setText(updated.getMarkdown()),
  }, [nodeId]);

  useEffect(() => { editor?.commands.focus("end"); }, [editor, fullscreen]);

  useEffect(() => {
    if (fullscreen) return;
    let frame = 0;
    const update = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (rect) {
        const width = Math.min(420, window.innerWidth - 24);
        const left = Math.max(12, Math.min(window.innerWidth - width - 12, (rect.left + rect.right - width) / 2));
        const top = rect.top >= 112 ? rect.top - 58 : rect.bottom + 10;
        setToolbarPosition((current) =>
          Math.abs(current.left - left) < 0.5 && Math.abs(current.top - top) < 0.5 && current.width === width
            ? current : { left, top, width }
        );
      }
      frame = window.requestAnimationFrame(update);
    };
    frame = window.requestAnimationFrame(update);
    return () => window.cancelAnimationFrame(frame);
  }, [anchorRef, fullscreen]);

  const saveAndClose = async () => {
    if (savingRef.current || !editor) return;
    const markdown = editor.getMarkdown();
    if (markdown === initialText && initialFormat === "markdown") { onClose(); return; }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await onSave(markdown, "markdown");
      const graph = await api.getGraph(projectId);
      const saved = graph.nodes.find((entry) => entry.id === nodeId);
      if (!saved || saved.params.text !== markdown || saved.params.text_format !== "markdown") {
        throw new Error("文本还没有保存到画布，请重试。");
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  useEffect(() => {
    if (fullscreen) return;
    const finishOnOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (anchorRef.current?.contains(target) || toolbarRef.current?.contains(target)) return;
      void saveAndClose();
    };
    document.addEventListener("pointerdown", finishOnOutside, true);
    return () => document.removeEventListener("pointerdown", finishOnOutside, true);
  });

  const importFile = async (file?: File) => {
    if (!file) return;
    const extension = file.name.toLowerCase().split(".").pop();
    if (!["txt", "md", "markdown"].includes(extension ?? "")) { setError("只支持 TXT 和 MD 文本文件。"); return; }
    if (file.size > 5 * 1024 * 1024) { setError("单个文本文件不得超过 5 MB。"); return; }
    try {
      const next = await file.text();
      if (next.includes("\u0000")) throw new Error("文件不是可读的 UTF-8 文本。");
      const normalized = next.replace(/\r\n?/g, "\n");
      const markdown = extension === "txt" ? normalized.replace(/([\\`*_{}\[\]()#+\-.!>|~])/g, "\\$1") : normalized;
      editor?.commands.setContent(markdown, { contentType: "markdown" });
      setText(editor?.getMarkdown() ?? markdown);
      setError("");
      editor?.commands.focus("end");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (importRef.current) importRef.current.value = ""; }
  };

  const tools = <div ref={toolbarRef} className="canvas-text-toolbar" role="toolbar" aria-label="文本格式工具" style={fullscreen ? undefined : toolbarPosition} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.preventDefault()}>
    <IconButton variant="quiet" size="sm" aria-label="标题" title="标题" icon="type" onClick={() => editor?.chain().focus().toggleHeading({ level: 1 }).run()} />
    <span className="canvas-text-divider" />
    <IconButton variant="quiet" size="sm" aria-label="项目符号列表" title="项目符号列表" icon="list" onClick={() => editor?.chain().focus().toggleBulletList().run()} />
    <IconButton variant="quiet" size="sm" aria-label="编号列表" title="编号列表" icon="listOrdered" onClick={() => editor?.chain().focus().toggleOrderedList().run()} />
    <span className="canvas-text-divider" />
    <IconButton variant="quiet" size="sm" aria-label="加粗" title="加粗" icon="bold" onClick={() => editor?.chain().focus().toggleBold().run()} />
    <IconButton variant="quiet" size="sm" aria-label="删除线" title="删除线" icon="strikethrough" onClick={() => editor?.chain().focus().toggleStrike().run()} />
    <IconButton variant="quiet" size="sm" aria-label="斜体" title="斜体" icon="italic" onClick={() => editor?.chain().focus().toggleItalic().run()} />
    <span className="canvas-text-divider" />
    <IconButton variant="quiet" size="sm" aria-label={fullscreen ? "退出全屏" : "全屏编辑"} title={fullscreen ? "退出全屏" : "全屏编辑"} icon={fullscreen ? "minimize" : "maximize"} onClick={() => setFullscreen((value) => !value)} />
  </div>;

  const surface = <EditorContent editor={editor} className="canvas-markdown-editor nodrag nowheel" onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (fullscreen) setFullscreen(false); else onClose(); }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void saveAndClose(); }
  }} />;

  return <>
    {fullscreen ? <div className="canvas-text-inline-placeholder">正在全屏编辑文本…</div> : surface}
    {!fullscreen && createPortal(tools, document.body)}
    {fullscreen && <Dialog open size="wide" className="canvas-text-dialog" title={title} description={`${text.length} 字`} onClose={() => setFullscreen(false)}
      footer={<>
        <span className="canvas-text-format">{format === "markdown" ? "Markdown" : "纯文本"}</span>
        <Button onClick={() => importRef.current?.click()}>导入 TXT/MD</Button>
        {materialId && materialId !== "mat_pending" && <a className="ds-btn" href={materialDownloadUrl(materialId)} download>下载当前文本</a>}
        <Button onClick={() => setFullscreen(false)}>收起</Button>
        <Button onClick={onClose}>取消</Button>
        <Button variant="primary" busy={saving} onClick={() => void saveAndClose()}>{saving ? "保存中…" : "保存并退出"}</Button>
      </>}>
      <div className="canvas-text-fs-body">
        {tools}
        {surface}
        {error && <Alert tone="danger">{error}</Alert>}
        <input ref={importRef} type="file" hidden accept=".txt,.md,.markdown,text/plain,text/markdown" onChange={(event) => void importFile(event.target.files?.[0])} />
      </div>
    </Dialog>}
    {!fullscreen && error && createPortal(<div className="canvas-text-error is-inline" style={{ left: toolbarPosition.left, top: toolbarPosition.top + 52 }}><Alert tone="danger">{error}</Alert></div>, document.body)}
  </>;
}
