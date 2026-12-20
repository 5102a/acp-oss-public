import { ImagePreview, MaterialPreview, type PreviewItem } from "../../ImagePreview.tsx";
import { VideoPlayer, AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import React, { useCallback, useEffect, useState } from "react";
import { api, materialPosterUrl, formatApiError, type MaterialDescriptor, type Project, type ProjectGraphView } from "../../api.ts";
import { Stack, CardGrid, Alert, Button, Card, DetailDisclosure, Disc, Loading, MediaFrame, Page, PageHeader, Pagination, Section, StatusChip, usePagedItems } from "../../design-system/index.ts";

export function ArchivedProjectSnapshot({ graph, materials }: {
  graph: ProjectGraphView | null;
  materials: MaterialDescriptor[] | null;
}): JSX.Element {
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const nodes = usePagedItems(graph?.nodes ?? [], graph?.project_id ?? ''), edges = usePagedItems(graph?.edges ?? [], graph?.project_id ?? '');
  const materialPage = usePagedItems(materials ?? [], graph?.project_id ?? '');
  const images: PreviewItem[] = (materials ?? []).filter(item => item.mime_type.startsWith('image/')).map(item => ({ url: api.materialDownloadUrl(item.material_id), kind: 'image', caption: String(item.metadata_json.name ?? item.metadata_json.original_filename ?? item.material_id) }));
  const previewIndex = images.findIndex(item => item.url === preview?.url);
  return <>
    <Section title={<span id="archive-nodes-title">画布记录</span>} aria-labelledby="archive-nodes-title">
      {graph && <>
        <p className="archived-project-count">{graph.nodes.length} 个节点 · {graph.edges.length} 条连线 · {graph.context_links?.length ?? 0} 条上下文关联 · 版本 {graph.revision}</p>
        {graph.nodes.length === 0 && <p className="ds-hint">归档画布中没有节点。</p>}
        <CardGrid className="archived-node-list">{nodes.items.map((node) => <Card as="article" variant="block" key={node.id} className="archived-node-card">
          <h3 className="ds-section-title is-h4">{node.title || node.id}</h3>
          <p className="ds-hint">{node.type_id ?? node.kind}</p>
          <DetailDisclosure label="查看冻结参数" title={`${node.title || node.id} · 冻结参数`}><pre className="ds-mono archived-node-params">{JSON.stringify(node.config ?? node.params, null, 2)}</pre></DetailDisclosure>
          {node.material_id && (() => {
            const material = materials?.find(item => item.material_id === node.material_id);
            const kind = material?.mime_type.split("/")[0];
            const url = api.materialDownloadUrl(node.material_id);
            return kind === "image" || kind === "video" || kind === "audio" ? <Button size="sm" onClick={() => setPreview({ url, kind, caption: node.title || node.id })}>查看节点素材</Button> : <MaterialPreview id={node.material_id!} label="查看节点素材" />;
          })()}
        </Card>)}</CardGrid>
        <Pagination page={nodes.page} pages={nodes.pages} setPage={nodes.setPage} total={graph.nodes.length} label="归档节点分页" />
        {graph.edges.length > 0 && <details className="archived-project-edges"><summary>查看连线</summary><ul>{edges.items.map((edge) => <li key={edge.id}>{graph.nodes.find((node) => node.id === edge.from_node)?.title || edge.from_node}（{edge.from_port}） → {graph.nodes.find((node) => node.id === edge.to_node)?.title || edge.to_node}（{edge.to_port}）</li>)}</ul><Pagination page={edges.page} pages={edges.pages} setPage={edges.setPage} total={graph.edges.length} label="归档连线分页" /></details>}
      </>}
    </Section>
    <Section title={<span id="archive-materials-title">项目素材{materials && ` · ${materials.length}`}</span>} aria-labelledby="archive-materials-title">
      {materials?.length === 0 && <p className="ds-hint">此项目没有素材记录。</p>}
      <CardGrid className="archived-material-grid">{materialPage.items.map((material) => {
        const label = [material.metadata_json.name, material.metadata_json.original_filename, material.metadata_json.filename].find((value) => typeof value === "string" && value.trim()) as string | undefined;
        const title = label ?? material.material_id;
        const url = api.materialDownloadUrl(material.material_id);
        return <Card as="article" variant="block" key={material.material_id} className="archived-material-card">
          {material.mime_type.startsWith("image/") ? <MediaFrame variant="print"><img src={materialPosterUrl(material.material_id)} alt={title} loading="lazy" decoding="async" /></MediaFrame>
            : material.mime_type.startsWith("video/") ? <MediaFrame variant="film"><VideoPlayer src={url} poster={materialPosterUrl(material.material_id)} aria-label={title} /></MediaFrame>
            : material.mime_type.startsWith("audio/") ? <div className="archived-audio"><Disc size="sm" /><AudioPlayer src={url} aria-label={title} /></div> : null}
          <h3 className="ds-section-title is-h4">{title}</h3><p className="ds-hint">{material.type_id} · {material.mime_type}</p>
          {material.mime_type.startsWith("image/") || material.mime_type.startsWith("video/") || material.mime_type.startsWith("audio/") ? <Button size="sm" onClick={() => setPreview({ url, kind: material.mime_type.split("/")[0] as "image" | "video" | "audio", caption: title })}>查看素材</Button> : <a href={url} target="_blank" rel="noopener noreferrer">查看或下载素材</a>}
          <a href={url} download>下载素材</a>
        </Card>;
      })}</CardGrid>
      <Pagination page={materialPage.page} pages={materialPage.pages} setPage={materialPage.setPage} total={materials?.length ?? 0} label="归档素材分页" />
    </Section>
    {preview && <ImagePreview items={previewIndex < 0 ? [preview] : images.map((item, index) => index === previewIndex ? preview : item)} index={Math.max(0, previewIndex)} onClose={() => setPreview(null)} />}
  </>;
}

export function ArchivedProjectView({ project, onBack, onRestored }: {
  project: Project;
  onBack: () => void;
  onRestored: () => void | Promise<void>;
}): JSX.Element {
  const [graph, setGraph] = useState<ProjectGraphView | null>(null);
  const [materials, setMaterials] = useState<MaterialDescriptor[] | null>(null);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setGraph(null);
    setMaterials(null);
    setLoadErrors([]);
    void Promise.allSettled([api.getGraph(project.project_id), api.listMaterialsV2(project.project_id)]).then(([graphResult, materialsResult]) => {
      if (!current) return;
      const errors: string[] = [];
      if (graphResult.status === "fulfilled") setGraph(graphResult.value);
      else errors.push(`画布记录读取失败：${formatApiError(graphResult.reason)}`);
      if (materialsResult.status === "fulfilled") setMaterials(materialsResult.value);
      else errors.push(`项目素材读取失败：${formatApiError(materialsResult.reason)}`);
      setLoadErrors(errors);
      setLoading(false);
    });
    return () => { current = false; };
  }, [project.project_id, refresh]);

  const restore = useCallback(async () => {
    if (restoring) return;
    setRestoring(true);
    setError("");
    try {
      await api.projects.restoreProject(project.project_id);
      await onRestored();
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setRestoring(false);
    }
  }, [project.project_id, onRestored, restoring]);

  return <main className="archived-project-view">
    <Page><Stack>
      <PageHeader title={project.name} actions={<>
        <Button onClick={onBack}>返回工作看板</Button>
        <Button variant="primary" busy={restoring} onClick={() => void restore()}>{restoring ? "恢复中…" : "恢复归档项目"}</Button>
      </>}>
        <div className="archived-project-note"><StatusChip>已归档 · 只读查看</StatusChip><p className="ds-hint">节点参数、连线和素材均保留。恢复项目后才能继续编辑和创作。</p></div>
      </PageHeader>
      {error && <Alert tone="danger" className="archived-project-alert">{error}</Alert>}
      {loading && <Loading block label="正在读取归档内容…" />}
      {loadErrors.length > 0 && <Alert tone="danger" className="archived-project-alert">{loadErrors.map((message) => <p key={message}>{message}</p>)}<Button size="sm" onClick={() => setRefresh((value) => value + 1)}>重新读取</Button></Alert>}
      <ArchivedProjectSnapshot graph={graph} materials={materials} />
    </Stack></Page>
  </main>;
}
