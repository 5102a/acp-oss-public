import { EditingTimeline } from "./features/timeline/EditingTimeline.tsx";
import type { TimelineClip as Clip, TimelineTrack as Track } from "@acp/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, listGlobalMaterials, listUnifiedMaterials, materialDownloadUrl, registerCanvasMaterial, type UnifiedMaterialItem } from "./api.ts";
import { Field, Inline, Stack, Alert, Button, Dialog, Input, Tabs, SkinMenu } from "./design-system/index.ts";
import "./timeline-editor.css";

type Kind = "video" | "audio" | "subtitle";
type Port = Kind;
type CanvasSource = { id: string; label: string; materialId: string; kind: Kind };
type Result = { video?: string; timeline?: string };

function kindOf(item: UnifiedMaterialItem): Kind | null {
  const raw = item.raw as { mime_type?: string; type_id?: string } | undefined;
  const mime = String(raw?.mime_type ?? "").toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime.includes("subrip") || mime.includes("srt")) return "subtitle";
  return null;
}

function nameOf(kind: string): string { return ({ video: "视频", audio: "音频", subtitle: "字幕" } as Record<string, string>)[kind] ?? kind; }
export function TimelineEditor({ projectId, nodeId, params, onEditParam, onRunNode }: {
  projectId: string;
  nodeId: string;
  params: Record<string, unknown>;
  onEditParam: (nodeId: string, key: string, value: unknown) => void | Promise<void>;
  onRunNode?: () => void | Promise<void>;
}): JSX.Element {
  const [tracks, setTracks] = useState<Track[]>(() => Array.isArray(params.tracks) ? params.tracks as Track[] : []);
  const [title, setTitle] = useState('剪辑工作台');
  const [assets, setAssets] = useState<UnifiedMaterialItem[]>([]);
  const [canvasSources, setCanvasSources] = useState<CanvasSource[]>([]);
  const [inputSources, setInputSources] = useState<Record<string, string>>({});
  const [connectedPorts, setConnectedPorts] = useState<Set<Kind>>(new Set());
  const [fullscreen, setFullscreen] = useState(false);
  const [pick, setPick] = useState<{ trackId: string; clipId: string } | null>(null);
  const [sourceTab, setSourceTab] = useState<"local" | "assets" | "canvas" | "connected">("assets");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "failed">("saved");
  const [result, setResult] = useState<Result>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const tracksRef = useRef(tracks);
  const resultAllowed = useRef(true);
  const editVersion = useRef(0);
  const queuedVersion = useRef(0);
  const savedVersion = useRef(0);
  const saveTimer = useRef<number | null>(null);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const editParamRef = useRef(onEditParam);
  editParamRef.current = onEditParam;

  const saveTracks = (): Promise<void> => {
    if (saveTimer.current !== null) { window.clearTimeout(saveTimer.current); saveTimer.current = null; }
    const version = editVersion.current;
    if (version <= queuedVersion.current) return saveQueue.current;
    const snapshot = tracksRef.current;
    queuedVersion.current = version;
    saveQueue.current = saveQueue.current.catch(() => undefined).then(async () => {
      await editParamRef.current(nodeId, "tracks", snapshot);
      const persisted = (await api.getGraph(projectId)).nodes.find((entry) => entry.id === nodeId)?.params.tracks;
      if (JSON.stringify(persisted) !== JSON.stringify(snapshot)) throw new Error("时间线轨道保存失败，请重试。");
      savedVersion.current = version;
      if (editVersion.current === version) setSaveState("saved");
    });
    saveQueue.current = saveQueue.current.catch(cause => { queuedVersion.current = savedVersion.current; setSaveState("failed"); throw cause; });
    return saveQueue.current;
  };
  const saveSetting = (key: "width" | "height" | "fps", value: number): Promise<void> => {
    if (params[key] === value) return Promise.resolve();
    resultAllowed.current = false;
    setResult({});
    saveQueue.current = saveQueue.current.catch(() => undefined).then(async () => {
      await editParamRef.current(nodeId, key, value);
      const persisted = (await api.getGraph(projectId)).nodes.find((entry) => entry.id === nodeId)?.params[key];
      if (Number(persisted) !== value) throw new Error(`输出${key}保存失败，请重试。`);
    });
    return saveQueue.current;
  };

  useEffect(() => {
    resultAllowed.current = true;
    setResult({});
    const current = Array.isArray(params.tracks) ? params.tracks as Track[] : [];
    tracksRef.current = current;
    setTracks(current);
    editVersion.current = 0;
    queuedVersion.current = 0;
    savedVersion.current = 0;
    return () => { if (saveTimer.current !== null) void saveTracks().catch(() => undefined); };
  }, [nodeId]);
  useEffect(() => {
    if (editVersion.current !== savedVersion.current) return;
    const current = Array.isArray(params.tracks) ? params.tracks as Track[] : [];
    tracksRef.current = current;
    setTracks(current);
  }, [nodeId, params.tracks]);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const [items, graph, latest] = await Promise.all([Promise.all([listGlobalMaterials(),listUnifiedMaterials(projectId)]).then(groups=>[...new Map(groups.flat().map(item=>[item.material_id,item])).values()]), api.getGraph(projectId), api.getLatestNodeRun(projectId, nodeId)]);
        if (!active) return;
        setAssets(items);
        setTitle(graph.nodes.find(entry=>entry.id===nodeId)?.title || "剪辑工作台");
        setResult(resultAllowed.current && latest && !latest.stale ? latest.outputs : {});
        const connected = new Set<Kind>();
        const candidates: CanvasSource[] = [];
        const outputsByNode = new Map<string, Record<string, string>>();
        for (const edge of graph.edges) if (edge.to_node === nodeId && ["video", "audio", "subtitle"].includes(edge.to_port)) connected.add(edge.to_port as Kind);
        for (const entry of graph.nodes) {
          if (entry.id === nodeId) continue;
          const kind: Kind | null = entry.ports.some((port) => port.direction === "out" && port.kind === "material.video") ? "video" : entry.ports.some((port) => port.direction === "out" && port.kind === "material.audio") ? "audio" : entry.ports.some((port) => port.direction === "out" && (port.kind === "material.subtitle" || port.kind === "scalar.text")) ? "subtitle" : null;
          if (!kind) continue;
          const directId = String(entry.material_id ?? entry.params?.material_id ?? "");
          const nodeRun = directId ? null : await api.getLatestNodeRun(projectId, entry.id).catch(() => null);
          outputsByNode.set(entry.id, directId ? Object.fromEntries(entry.ports.filter(port => port.direction === "out").map(port => [port.name, directId])) : nodeRun && !nodeRun.stale ? nodeRun.outputs : {});
          const materialId = directId || (nodeRun && !nodeRun.stale ? nodeRun.outputs[kind] ?? nodeRun.outputs.text ?? "" : "");
          if (materialId) candidates.push({ id: entry.id, label: `${entry.title} · ${nameOf(kind)}`, materialId, kind });
        }
        if (active) { setConnectedPorts(connected); setCanvasSources(candidates); setInputSources(Object.fromEntries(graph.edges.filter(edge => edge.to_node === nodeId).flatMap(edge => { const materialId = outputsByNode.get(edge.from_node)?.[edge.from_port]; return materialId ? [[edge.to_port, materialId]] : []; }))); }
      } catch (cause) { if (active) setError(String(cause)); }
    };
    void refresh();
    const timer = window.setInterval(() => { if (active) void api.getLatestNodeRun(projectId, nodeId).then((latest) => { if (active) setResult(resultAllowed.current && latest && !latest.stale ? latest.outputs : {}); }).then(async () => { const graph = await api.getGraph(projectId); const next = graph.nodes.find(entry=>entry.id===nodeId)?.params.tracks as Track[] | undefined; if (active && next && editVersion.current===savedVersion.current && JSON.stringify(next)!==JSON.stringify(tracksRef.current)) { tracksRef.current=next; setTracks(next); resultAllowed.current=false; setResult({}); } }).catch(() => undefined); }, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, [projectId, nodeId]);

  const chosen = useMemo(() => pick ? tracks.flatMap((track) => track.clips.map((clip) => ({ track, clip }))).find(({ track, clip }) => track.id === pick.trackId && clip.id === pick.clipId) : undefined, [pick, tracks]);
  const commit = (next: Track[]) => {
    resultAllowed.current = false;
    tracksRef.current = next;
    editVersion.current += 1;
    setSaveState("saving");
    setTracks(next);
    setResult({});
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => { void saveTracks().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause))); }, 180);
  };
  const editTrack = (trackId: string, transform: (track: Track) => Track) => commit(tracksRef.current.map((track) => track.id === trackId ? transform(track) : track));
  const editClip = (trackId: string, clipId: string, patch: Partial<Clip>) => editTrack(trackId, (track) => ({ ...track, clips: track.clips.map((clip) => clip.id === clipId ? { ...clip, ...patch } : clip) }));
  const setSource = (materialId?: string, port?: Port) => {
    if (!chosen) return;
    editClip(chosen.track.id, chosen.clip.id, { material_id: materialId, source_port: port });
    setPick(null);
  };
  const localUpload = async (file?: File) => {
    if (!file) return;
    setBusy(true); setError("");
    try {
      const kind = chosen?.track.kind ?? (file.type.startsWith("audio/") ? "audio" : /\.(srt|txt)$/i.test(file.name) ? "subtitle" : "video");
      const mime = kind === "subtitle" ? "application/x-subrip" : file.type || (kind === "video" ? "video/mp4" : "audio/wav");
      const registered = await registerCanvasMaterial({ projectId, name: file.name, typeId: kind === "subtitle" ? "structured-data" : kind, mime, bytes: file });
      setAssets(await listUnifiedMaterials(projectId));
      if (chosen) setSource(registered.material_id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); if (fileInput.current) fileInput.current.value = ""; }
  };
  const run = async () => {
    if (!onRunNode || busy) return;
    setBusy(true); setError("");
    try { await saveTracks(); await saveQueue.current; await onRunNode(); resultAllowed.current = true; const latest = await api.getLatestNodeRun(projectId, nodeId); setResult(resultAllowed.current && latest && !latest.stale ? latest.outputs : {}); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const hasVideoSource = connectedPorts.has("video") || tracks.some((track) => track.kind === "video" && track.clips.some((clip) => Boolean(clip.material_id || clip.source_port === "video")));
  const locked = params.audio_mode === "original_song" || params.workbench_video_timeline === true;
  const clipCount = tracks.reduce((count, track) => count + track.clips.length, 0);
  const library = [...new Map([...assets.filter(item=>kindOf(item)).map((item,index)=>({id:item.material_id,name:item.material_id===result.video?"最近导出成片":item.label.startsWith("matv2_")?nameOf(kindOf(item)!)+"素材 "+(index+1):item.label,kind:kindOf(item)!})),...canvasSources.map(item=>({id:item.materialId,name:item.label,kind:item.kind}))].map(item=>[item.id,item])).values()];
  const workbenchHead = <header className="edit-workbench-head"><div className="edit-workbench-title"><strong title={title}>{title}</strong><span>{tracks.length} 轨 · {clipCount} 段</span></div><span className="edit-save-state" role="status">{saveState==='saving'?'正在保存…':saveState==='failed'?'保存失败':'已保存'}</span>{saveState==='failed' && <Button size="sm" onClick={()=>{setSaveState('saving');void saveTracks().catch(cause=>setError(String(cause)));}}>重试保存</Button>}<SkinMenu />{!fullscreen && <Button size="sm" variant="quiet" icon="maximize" onClick={()=>setFullscreen(true)}>展开工作台</Button>}{result.video && <a className="ds-btn is-sm" href={materialDownloadUrl(result.video)} download>下载 MP4</a>}<Button variant="primary" size="sm" icon="download" busy={busy} disabled={!onRunNode || !hasVideoSource} onClick={()=>void run()}>{busy?'导出中…':'导出成片'}</Button></header>;
  const content = <div className={`timeline-editor${fullscreen ? " is-fullscreen" : ""}`} aria-label="时间线编辑器">
    <input ref={fileInput} type="file" hidden aria-label="导入剪辑素材" accept="video/*,audio/*,.srt,.txt" onChange={event => void localUpload(event.target.files?.[0])}/>
    <EditingTimeline key={nodeId} tracks={tracks} fps={Number(params.fps)||24} ports={inputSources} width={Number(params.width)||undefined} height={Number(params.height)||undefined} locked={locked} renderedMaterialId={result.video} onChange={!locked && !busy ? commit : undefined} assets={library} onImport={()=>fileInput.current?.click()} onSelect={(trackId,clipId)=>{setPick({trackId,clipId});setSourceTab('assets');}}

      settings={<fieldset disabled={locked||busy} className="timeline-parameter-fields"><details><summary>输出设置</summary>    <Inline className="timeline-output-settings"><Field label="宽"><Input className="timeline-num" key={`width-${params.width}`} aria-label="输出宽度" type="number" min="64" step="2" placeholder="随首片" defaultValue={Number(params.width) || ""} onBlur={(event) => { if (!event.target.value) { event.currentTarget.value = String(params.width ?? ""); return; } void saveSetting("width", Number(event.target.value)).catch((cause) => setError(String(cause))); }} /></Field><Field label="高"><Input className="timeline-num" key={`height-${params.height}`} aria-label="输出高度" type="number" min="64" step="2" placeholder="随首片" defaultValue={Number(params.height) || ""} onBlur={(event) => { if (!event.target.value) { event.currentTarget.value = String(params.height ?? ""); return; } void saveSetting("height", Number(event.target.value)).catch((cause) => setError(String(cause))); }} /></Field><Field label="帧率"><Input className="timeline-num" key={`fps-${params.fps}`} aria-label="输出帧率" type="number" min="1" max="60" defaultValue={Number(params.fps) || 24} onBlur={(event) => { void saveSetting("fps", Number(event.target.value)).catch((cause) => setError(String(cause))); }} /></Field></Inline>
</details></fieldset>}
    />
    {pick && chosen && <Dialog open closeOnOverlay title="选择片段素材" description={`选择${nameOf(chosen.track.kind)}素材`} onClose={() => setPick(null)} footer={<Button onClick={() => setPick(null)}>关闭</Button>}>
      <Stack className="timeline-picker">
        <Tabs aria-label="素材来源" value={sourceTab} onChange={(value) => setSourceTab(value as typeof sourceTab)} items={[{ value: "local", label: "本地" }, { value: "assets", label: "资产库" }, { value: "canvas", label: "画布" }, { value: "connected", label: "连线" }]} />
        {sourceTab === "local" && <Stack className="timeline-picker-pane"><Button size="sm" icon="upload" onClick={()=>fileInput.current?.click()}>选择本地文件</Button><p className="ds-hint">文件会保存到当前项目资产库。</p></Stack>}
        {sourceTab === "assets" && <Stack className="timeline-source-list">{assets.filter((item) => kindOf(item) === chosen.track.kind).map((item) => <Button size="sm" key={item.material_id} onClick={() => setSource(item.material_id)}>{item.label}</Button>)}</Stack>}
        {sourceTab === "canvas" && <Stack className="timeline-source-list">{canvasSources.filter((item) => item.kind === chosen.track.kind).map((item) => <Button size="sm" key={item.id} onClick={() => setSource(item.materialId)}>{item.label}</Button>)}</Stack>}
        {sourceTab === "connected" && <Stack className="timeline-source-list"><Button size="sm" disabled={!connectedPorts.has(chosen.track.kind)} onClick={() => setSource(undefined, chosen.track.kind)}>{connectedPorts.has(chosen.track.kind) ? `使用 ${nameOf(chosen.track.kind)}输入端连线` : `请先连接 ${nameOf(chosen.track.kind)}输入端`}</Button></Stack>}
      </Stack>
    </Dialog>}
    {error && <Alert tone="danger">{error}</Alert>}
  </div>;
  return <>{fullscreen ? <Dialog open size="wide" className="timeline-fs" title="剪辑工作台" head={workbenchHead} onClose={()=>setFullscreen(false)}>{content}</Dialog> : <Inline><strong>剪辑时间轴</strong><span className="ds-hint">{tracks.length} 轨 · {clipCount} 段</span><Button size="sm" icon="maximize" onClick={()=>setFullscreen(true)}>展开工作台</Button></Inline>}</>;
}
