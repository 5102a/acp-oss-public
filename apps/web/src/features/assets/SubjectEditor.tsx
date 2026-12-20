import { AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, listGlobalMaterials, materialDownloadUrl, registerCanvasMaterial, type SubjectView, type UnifiedMaterialItem } from "../../api.ts";
import { NODE_CATALOG, templateToCanonicalNode } from "../../node-catalog.ts";
import { Inline, FormGrid, ActionBar, Alert, Button, Card, Dialog, Field, IconButton, Input, Pagination, Select, Tabs, Textarea, usePagedItems } from "../../design-system/index.ts";
import "./subject-editor.css";

type Kind = "person" | "animal" | "object";
type MediaField = "cover" | "reference" | "voice";
type Draft = { name: string; kind: Kind; description: string; cover_material_id: string | null; material_ids: string[]; traits: string; voice_material_id: string | null };
type Source = { id: string; label: string; mime: string };
const empty = (): Draft => ({ name: "", kind: "person", description: "", cover_material_id: null, material_ids: [], traits: "", voice_material_id: null });
const draftFrom = (subject: SubjectView): Draft => ({ name: subject.name, kind: subject.kind, description: subject.description, cover_material_id: subject.cover_material_id, material_ids: subject.material_ids, traits: subject.traits.join("、"), voice_material_id: subject.voice_material_id ?? null });
const accepted = (field: MediaField, mime: string): boolean => field === "cover" ? mime.startsWith("image/") : field === "voice" ? mime.startsWith("audio/") : mime.startsWith("image/") || mime.startsWith("video/");
const mimeOf = (item: UnifiedMaterialItem): string => String((item.raw as { mime_type?: string } | undefined)?.mime_type ?? "");
const kinds: Array<{ id: Kind; label: string }> = [{ id: "person", label: "人物" }, { id: "animal", label: "动物" }, { id: "object", label: "物品" }];

export function SubjectEditor({ projectId, nodeId, params, onEditParam, onGraphUpdated }: {
  projectId: string;
  nodeId: string;
  params: Record<string, unknown>;
  onEditParam: (id: string, param: string, value: unknown) => void | Promise<void>;
  onGraphUpdated?: () => void;
}): JSX.Element {
  const [subjects, setSubjects] = useState<SubjectView[]>([]);
  const [assets, setAssets] = useState<UnifiedMaterialItem[]>([]);
  const [canvasSources, setCanvasSources] = useState<Source[]>([]);
  const [draft, setDraft] = useState<Draft>(empty);
  const [subject, setSubject] = useState<SubjectView | null>(null);
  const [versions, setVersions] = useState<Array<{ version: number; created_at: string }>>([]);
  const [resultId, setResultId] = useState("");
  const [pick, setPick] = useState<MediaField | null>(null);
  const [sourceTab, setSourceTab] = useState<"local" | "assets" | "canvas">("assets");
  const [sourceSearch, setSourceSearch] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const boundId = String(params.subject_id ?? "");
  const pinnedVersion = Number(params.subject_version ?? 0);

  const refresh = async () => {
    const [listed, materials, graph, run] = await Promise.all([api.assets.listSubjects(), listGlobalMaterials(), api.getGraph(projectId), api.getLatestNodeRun(projectId, nodeId)]);
    setSubjects(listed.subjects); setAssets(materials);
    setResultId(run && !run.stale ? run.outputs.subject ?? "" : "");
    const sources: Source[] = [];
    for (const entry of graph.nodes) {
      if (entry.id === nodeId || entry.kind !== "material") continue;
      const directCandidate = String(entry.material_id ?? entry.params?.material_id ?? "");
      const direct = directCandidate === "mat_pending" ? "" : directCandidate;
      const recent = direct ? null : await api.getLatestNodeRun(projectId, entry.id).catch(() => null);
      const id = direct || (recent && !recent.stale ? Object.values(recent.outputs)[0] ?? "" : "");
      const item = materials.find((candidate) => candidate.material_id === id);
      if (id && item) sources.push({ id, label: entry.title, mime: mimeOf(item) });
    }
    setCanvasSources(sources);
  };
  useEffect(() => { let live = true; void refresh().catch((cause) => { if (live) setError(String(cause)); }); return () => { live = false; }; }, [projectId, nodeId]);
  useEffect(() => {
    const target = subjects.find((item) => item.subject_id === boundId) ?? null;
    setSubject(target);
    if (target) setDraft(draftFrom(target));
    else if (!boundId) setDraft(empty());
    if (target) void api.assets.listSubjectVersions(target.subject_id).then((value) => setVersions(value.versions)).catch(() => setVersions([]));
    else setVersions([]);
  }, [boundId, subjects]);
  const selected = useMemo(() => {
    const query = sourceSearch.trim().toLocaleLowerCase();
    return assets.filter((item) => accepted(pick ?? "reference", mimeOf(item)) && (!query || item.label.toLocaleLowerCase().includes(query)));
  }, [assets, pick, sourceSearch]);
  const sourcePage = usePagedItems(selected, `${pick}:${sourceSearch}`);
  const assetLabel = (id: string | null) => id ? assets.find((item) => item.material_id === id)?.label ?? id.slice(0, 20) : "未选择";
  const modify = (patch: Partial<Draft>) => setDraft((previous) => ({ ...previous, ...patch }));
  const assign = (field: MediaField, id: string) => {
    if (field === "cover") modify({ cover_material_id: id });
    else if (field === "voice") modify({ voice_material_id: id });
    else modify({ material_ids: [...new Set([...draft.material_ids, id])] });
    setPick(null);
  };
  const upload = async (file?: File) => {
    if (!file || !pick) return;
    setBusy(true); setError("");
    try {
      const mime = file.type || (/\.(png|jpe?g|webp)$/i.test(file.name) ? "image/png" : /\.(mp4|mov)$/i.test(file.name) ? "video/mp4" : /\.(wav|mp3)$/i.test(file.name) ? "audio/wav" : "application/octet-stream");
      if (!accepted(pick, mime)) throw new Error(`此位置不接受 ${mime}。`);
      const typeId = mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : "audio";
      const item = await registerCanvasMaterial({ projectId, name: file.name, typeId, mime, bytes: file });
      setAssets(await listGlobalMaterials());
      assign(pick, item.material_id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); if (fileInput.current) fileInput.current.value = ""; }
  };
  const bind = async (value: SubjectView) => {
    await onEditParam(nodeId, "subject_id", value.subject_id);
    await onEditParam(nodeId, "subject_kind", value.kind);
    await onEditParam(nodeId, "subject_version", value.version);
    const graph = await api.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (node?.params.subject_id !== value.subject_id || Number(node.params.subject_version) !== value.version) throw new Error("主体绑定或版本保存失败。");
    setSubject(value); setDraft(draftFrom(value)); setVersions((await api.assets.listSubjectVersions(value.subject_id)).versions); setResultId("");
  };
  const save = async () => {
    if (busy) return;
    if (!draft.name.trim()) { setError("请填写主体名称。"); return; }
    setBusy(true); setError("");
    try {
      const input = { name: draft.name.trim(), kind: draft.kind, description: draft.description.trim(), cover_material_id: draft.cover_material_id, material_ids: draft.material_ids, traits: draft.traits.split(/[、,，\n]/).map((item) => item.trim()).filter(Boolean), voice_material_id: draft.voice_material_id };
      const updated = subject ? await api.assets.updateSubject(subject.subject_id, input) : await api.assets.createSubject(input);
      await refresh();
      if (!subject) await bind(updated);
      else { setSubject(updated); setVersions((await api.assets.listSubjectVersions(updated.subject_id)).versions); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const upgrade = async (version: number) => {
    if (!subject || busy) return;
    setBusy(true); setError("");
    try { await onEditParam(nodeId, "subject_version", version); const actual = (await api.getGraph(projectId)).nodes.find((entry) => entry.id === nodeId); if (Number(actual?.params.subject_version) !== version) throw new Error("版本未绑定成功。"); setResultId(""); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const run = async () => {
    if (!subject || busy) return;
    setBusy(true); setError("");
    try { const run = await api.runGraphNode(projectId, nodeId); if (run.status !== "succeeded" || !run.outputs?.subject) throw new Error("主体快照没有真实产物。"); setResultId(run.outputs.subject); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const createStylist = async () => {
    if (!subject || busy) return;
    setBusy(true); setError("");
    try {
      const template = NODE_CATALOG.flatMap((category) => category.items).find((item) => item.key === "agent.stylist");
      if (!template) throw new Error("造型总监节点未注册。");
      const graph = await api.getGraph(projectId);
      const id = `stylist-${crypto.randomUUID()}`;
      const candidate = templateToCanonicalNode(template, id) as { params: Record<string, unknown>; config: Record<string, unknown>; title: string };
      candidate.title = `${subject.name} · 造型总监`;
      candidate.config = { ...candidate.config, subject_id: subject.subject_id, subject_version: subject.version };
      candidate.params = { ...candidate.params, subject_id: subject.subject_id, subject_version: subject.version };
      await api.patchGraph(projectId, { base_revision: graph.revision, note: `从主体 ${subject.name} 创建造型总监`, ops: [{ op: "add_node", node: candidate as any }] });
      const canvas = await api.getCanvasDoc(projectId);
      const origin = canvas.doc.positions?.[nodeId] ?? { x: 240, y: 180 };
      await api.saveCanvasPositions(projectId, { [id]: { x: origin.x + 380, y: origin.y } });
      onGraphUpdated?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const content = <div className={`subject-editor${fullscreen ? " is-fullscreen" : ""}`} aria-label="主体节点编辑器">
    <Inline className="subject-editor-head"><strong>主体设定</strong><span className="ds-hint">{subject ? `v${subject.version} · ${subject.subject_id.slice(0, 13)}` : "新主体"}</span><Button size="sm" onClick={() => setFullscreen(!fullscreen)}>{fullscreen ? "退出全屏" : "全屏编辑"}</Button></Inline>
    <Field label="资产档案"><Select aria-label="选择资产档案条目" value={boundId} onValueChange={(event) => { const chosen = subjects.find((item) => item.subject_id === event); if (chosen) void bind(chosen).catch((cause) => setError(String(cause))); else { setSubject(null); setDraft(empty()); } }}><option value="">新建主体</option>{subjects.map((item) => <option key={item.subject_id} value={item.subject_id}>{item.name} · {kinds.find((kind) => kind.id === item.kind)?.label} · v{item.version}</option>)}</Select></Field>
    <FormGrid className="subject-editor-fields"><Field label="类型"><Select aria-label="主体类型" value={draft.kind} onValueChange={(event) => modify({ kind: event as Kind })}>{kinds.map((kind) => <option key={kind.id} value={kind.id}>{kind.label}</option>)}</Select></Field><Field label="名称"><Input aria-label="主体名称" value={draft.name} onChange={(event) => modify({ name: event.target.value })} placeholder="例如：主角或蓝色陶瓷杯" /></Field></FormGrid>
    <Field label="描述"><Textarea aria-label="主体描述" rows={3} value={draft.description} onChange={(event) => modify({ description: event.target.value })} placeholder="外观、身份、情绪或道具特征" /></Field>
    <Field label="特征"><Input aria-label="主体特征" value={draft.traits} onChange={(event) => modify({ traits: event.target.value })} placeholder="用顿号分隔，例如：短发、冷静" /></Field>
    <div className="subject-editor-media"><Card variant="block"><strong>主参考图</strong><Button size="sm" onClick={() => { setPick("cover"); setSourceTab("assets"); }}>选择素材</Button>{draft.cover_material_id && <img src={materialDownloadUrl(draft.cover_material_id)} alt="主体主参考" />}<span>{assetLabel(draft.cover_material_id)}</span></Card><Card variant="block"><strong>辅助参考</strong><Button size="sm" onClick={() => { setPick("reference"); setSourceTab("assets"); }}>添加图片/视频</Button>{draft.material_ids.map((id) => <span key={id}>{assetLabel(id)} <IconButton size="sm" variant="quiet" icon="x" onClick={() => modify({ material_ids: draft.material_ids.filter((entry) => entry !== id) })} aria-label={`移除 ${assetLabel(id)}`} /></span>)}</Card><Card variant="block"><strong>可选声音</strong><Button size="sm" onClick={() => { setPick("voice"); setSourceTab("assets"); }}>选择音频</Button><span>{assetLabel(draft.voice_material_id)}</span>{draft.voice_material_id && <AudioPlayer  src={materialDownloadUrl(draft.voice_material_id)} aria-label="主体声音试听" />}</Card></div>
    {subject && <Inline className="subject-editor-version"><strong>节点固定版本</strong><Select aria-label="主体版本" wrapperClassName="subject-editor-version-select" value={pinnedVersion || subject.version} onValueChange={(event) => void upgrade(Number(event))}>{versions.map((item) => <option key={item.version} value={item.version}>v{item.version} · {new Date(item.created_at).toLocaleString()}</option>)}</Select>{subject.version > pinnedVersion && <Button size="sm" onClick={() => void upgrade(subject.version)}>升级到 v{subject.version}</Button>}</Inline>}
    {error && <Alert tone="danger">{error}</Alert>}
    <ActionBar className="subject-editor-actions"><Button variant="primary" busy={busy} onClick={() => void save()}>{busy ? "处理中…" : subject ? "保存为新版本" : "创建并绑定主体"}</Button><Button disabled={busy || !subject} onClick={() => void run()}>生成主体快照</Button><Button disabled={busy || !subject} onClick={() => void createStylist()}>造型打样</Button>{resultId && <a className="ds-btn is-quiet" href={materialDownloadUrl(resultId)} download>下载主体 JSON</a>}</ActionBar>
  </div>;
  const picker = pick && <Dialog open closeOnOverlay onClose={() => setPick(null)} title={pick === "cover" ? "选择主参考图" : pick === "voice" ? "选择声音" : "添加辅助参考"} footer={<Button onClick={() => setPick(null)}>关闭</Button>}>
    <div className="subject-source-picker">
      <Tabs aria-label="素材来源" value={sourceTab} onChange={(tab) => { setSourceTab(tab as typeof sourceTab); setSourceSearch(""); }} items={[{ value: "local", label: "本地" }, { value: "assets", label: "资产库" }, { value: "canvas", label: "画布" }]} />
      {sourceTab === "local" && <Input ref={fileInput} type="file" aria-label="上传主体素材" accept={pick === "cover" ? "image/*" : pick === "voice" ? "audio/*" : "image/*,video/*"} onChange={(event) => void upload(event.target.files?.[0])} />}
      {sourceTab === "assets" && <><Input type="search" aria-label="搜索主体素材" placeholder="搜索素材名称" value={sourceSearch} onChange={(event) => setSourceSearch(event.target.value)} /><span className="ds-hint">{selected.length} 个可用素材</span><div className="subject-source-list">{sourcePage.items.map((item) => <Card as="button" variant="block" key={item.material_id} onClick={() => assign(pick, item.material_id)}>{item.label}</Card>)}</div><Pagination page={sourcePage.page} pages={sourcePage.pages} setPage={sourcePage.setPage} total={selected.length} label="主体素材分页" /></>}
      {sourceTab === "canvas" && <div className="subject-source-list">{canvasSources.filter((item) => accepted(pick, item.mime)).map((item) => <Card as="button" variant="block" key={item.id} onClick={() => assign(pick, item.id)}>{item.label}</Card>)}</div>}
    </div>
  </Dialog>;
  return <>{fullscreen ? <Dialog open size="wide" onClose={() => setFullscreen(false)} title="全屏主体编辑器">{content}</Dialog> : content}{picker}</>;
}
