import { CardFooter, CardGrid, Alert, Button, Card, Dialog, Field, HumanOnly, MediaFrame, Textarea } from "../../../design-system/index.ts";

import { MvPreflightForm } from "../mv/MvPreflightForm.tsx";
import type { MvPreflightReview } from "@acp/contract/video";
import { useState } from "react";
import type { AssetCatalogItem } from "@acp/contract/assets";
import type { AutopilotProductionView, MvPreparationDecision } from "@acp/contract/autopilot";
import { formatApiError, materialDownloadUrl, materialPosterUrl, sdk } from "../../../api.ts";
import { ImagePreview, type PreviewItem } from "../../../ImagePreview.tsx";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";

import type { AutopilotClient } from "./autopilot-client.ts";

type Asset = NonNullable<NonNullable<AutopilotProductionView["mv_preparation"]>["assets"]>[number];
type Action = MvPreparationDecision extends infer Item ? Item extends MvPreparationDecision ? Omit<Item, "expected_revision" | "version_id"> : never : never;
export function MvAssetsCard({ view, client, onChanged }: { view: AutopilotProductionView; client: AutopilotClient; onChanged: () => void }): JSX.Element | null {
  const [review, setReview] = useState<MvPreflightReview>();
  const [reviewDigest, setReviewDigest] = useState(view.mv_preparation?.assets_digest);
  if (reviewDigest !== view.mv_preparation?.assets_digest) { setReviewDigest(view.mv_preparation?.assets_digest); setReview(undefined); }
  const prep = view.mv_preparation, [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [names, setNames] = useState<Record<string, string>>({}), [newPerson, setNewPerson] = useState(""), [newScene, setNewScene] = useState("");
  const [library, setLibrary] = useState<{ asset: Asset; items: AssetCatalogItem[]; search: string; offset: number; total: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null), [adding, setAdding] = useState(false), [reviewing, setReviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewItem[] | null>(null);
  if (!prep?.confirmed || !prep.assets || ["completed", "failed"].includes(view.state)) return null;
  const disabled = busy || !["waiting_user", "delivered"].includes(view.state);
  // Why 确认人物与场景 is grey, said under the button like the outline card does: the Runtime gives no assets digest until there is a scene and every person and scene has a chosen picture
  // (a person that confirming the outline again brought back has none), and a preflight policy needs the evidence first.
  const unpicked = prep.assets.filter(asset => !asset.versions.some(version => version.asset_version_id === asset.current_version_id));
  const named = (asset: Asset) => `${asset.kind === "person" ? "人物" : "场景"}「${asset.description.length > 30 ? `${asset.description.slice(0, 30)}…` : asset.description}」`;
  const block = !prep.assets_digest
    ? !prep.assets.some(asset => asset.kind === "scene") ? "至少要有一个场景，先添加场景" : unpicked.length ? `${unpicked.map(named).join("、")}还没有选定图片，生成图片或从资产库选择` : "人物与场景还没准备好，稍后刷新"
    : prep.preflight_policy && !review ? "前置验收还没填完" : null;
  const send = async (action: Action) => {
    setBusy(true); setError("");
    try { await client.decideMvPreparation(view.production_id, { ...action, expected_revision: view.revision, version_id: prep.version_id } as MvPreparationDecision); onChanged(); }
    catch (failure) { setError(formatApiError(failure)); onChanged(); }
    finally { setBusy(false); }
  };
  const search = async (asset: Asset, text: string, offset = 0) => {
    setBusy(true); setError("");
    try { const page = await sdk.assets.listAssetCatalog({ category: asset.kind, kind: "image", search: text, offset, limit: 50 }); setLibrary({ asset, items: page.items, search: text, offset, total: page.total }); }
    catch (failure) { setError(formatApiError(failure)); }
    finally { setBusy(false); }
  };
  const selectLibrary = async (asset: Asset, item: AssetCatalogItem) => {
    if (!item.material_id) return;
    setBusy(true); setError("");
    try { const material = await sdk.getMaterialV2(item.material_id).catch(() => sdk.getMaterial(item.material_id!)); await send({ kind: "asset_select", asset_id: asset.asset_id, source: "library", source_id: item.asset_id, material_id: item.material_id, sha256: material.sha256 }); setLibrary(null); }
    catch (failure) { setError(formatApiError(failure)); }
    finally { setBusy(false); }
  };
  const image = (id: string, label: string, compact = false) => <div className="ap-asset-preview">
    <Button variant="quiet" className="is-media" onClick={() => setPreview([{ url: materialDownloadUrl(id), kind: "image", materialId: id, caption: label }])} aria-label={`放大查看${label}`}>
      <MediaFrame variant="print" ratio="wide"><img src={materialPosterUrl(id)} alt={label} loading="lazy" decoding="async" onError={event => { if (event.currentTarget.src.endsWith('/poster')) event.currentTarget.src = materialDownloadUrl(id); }} /></MediaFrame>
    </Button><MediaInfoBadge materialId={id} kind="image" variant={compact ? "compact" : "full"} />
  </div>;
  return <Card as="section" variant="block" className="ap-card" aria-label="人物与场景">
    <strong>人物与场景</strong><p>人物可无，至少一个场景。可选资产库图片或生成候选；生成使用开工时确认的图片额度，选现成图不占生成次数。</p>
    {prep.song_context?.style && <details><summary>核对原曲与演唱人物</summary><p>{prep.song_context.style}</p><p>演唱人物须匹配原曲演唱设定；叙事人物不受此限制。请核对实际图片后确认。</p></details>}
    <CardGrid className="ap-assets-grid">{prep.assets.map(asset => { const current = asset.versions.find(version => version.asset_version_id === asset.current_version_id); return <Card as="article" variant="block" className="ap-asset-card" key={asset.asset_id}>
      <strong>{asset.kind === "person" ? "人物" : "场景"}</strong>
      {current && <div>{image(current.material_id, `${asset.description}当前图片`, current.source === "library")}<p>已选择图片 · {current.sha256.slice(0, 12)}</p></div>}
      <div className="ap-asset-summary"><p className="ap-asset-description" title={asset.description}>{asset.description}</p><Button onClick={() => setEditing(asset.asset_id)}>查看与修改{asset.kind === "person" ? "人物" : "场景"}</Button></div>
      <Dialog open={editing === asset.asset_id} onClose={() => setEditing(null)} title={asset.kind === "person" ? "人物设置与候选" : "场景设置与候选"} size="wide" closeOnEscape={false}>
      {error && <Alert tone="danger">{error}</Alert>}
      <Field label={`修改${asset.kind === "person" ? "人物" : "场景"}描述`}><Textarea rows={2} value={names[asset.asset_id] ?? asset.description} onChange={event => setNames({ ...names, [asset.asset_id]: event.target.value })} /></Field>
      <CardFooter className="ap-card-actions"><Button disabled={disabled || !(names[asset.asset_id] ?? "").trim() || names[asset.asset_id] === asset.description} onClick={() => void send({ kind: "asset_change", asset_id: asset.asset_id, description: names[asset.asset_id]! })}>保存描述</Button>
        <Button disabled={disabled} onClick={() => void send({ kind: "asset_generate", asset_id: asset.asset_id })}>{asset.generation ? "重新生成图片" : "生成图片"}</Button>
        <Button disabled={disabled} onClick={() => void search(asset, "")}>从资产库选择</Button><Button disabled={disabled} onClick={() => void send({ kind: "asset_remove", asset_id: asset.asset_id })}>移除</Button></CardFooter>
      {Boolean(asset.candidates?.length) && <div><p>本次生成的候选：</p>{asset.candidates!.map(candidate => <div key={candidate.job_id}>{image(candidate.material_id, `${asset.description}候选图`)}
        <Button disabled={disabled} onClick={() => void send({ kind: "asset_select", asset_id: asset.asset_id, source: "generated", source_id: candidate.job_id, material_id: candidate.material_id, sha256: candidate.sha256 })}>选择这张</Button></div>)}</div>}
      {asset.versions.length > 0 && <details><summary>已选图片版本</summary>{asset.versions.map(version => <div key={version.asset_version_id}>{image(version.material_id, `${asset.description}历史版本`, version.source === "library")} {version.description} · {version.sha256.slice(0, 12)} <Button disabled={disabled || version.description !== asset.description} onClick={() => void send({ kind: "asset_select_version", asset_id: asset.asset_id, asset_version_id: version.asset_version_id })}>选择此版本</Button></div>)}</details>}
      </Dialog>
    </Card>; })}</CardGrid>
    {prep.outline?.structure && <p className="ds-hint">新加的人物或场景，只有被大纲段落引用时才会用到。</p>}
    <Button onClick={() => setAdding(true)}>补充人物或场景</Button>
    <Dialog open={adding} onClose={() => setAdding(false)} title="补充人物或场景" size="wide" closeOnEscape={false}>
      {error && <Alert tone="danger">{error}</Alert>}
    <Field label="补充人物（可选）"><Textarea rows={2} value={newPerson} onChange={event => setNewPerson(event.target.value)} /></Field><Button disabled={disabled || !newPerson.trim()} onClick={() => { void send({ kind: "asset_add", asset_kind: "person", description: newPerson }); setNewPerson(""); }}>添加人物</Button>
    <Field label="补充场景"><Textarea rows={2} value={newScene} onChange={event => setNewScene(event.target.value)} /></Field><Button disabled={disabled || !newScene.trim()} onClick={() => { void send({ kind: "asset_add", asset_kind: "scene", description: newScene }); setNewScene(""); }}>添加场景</Button>
    </Dialog>
    <Button onClick={() => setReviewing(true)}>查看验收与确认</Button>
    {/* the same reason on the card, so it shows before the dialog is opened */}
    {!disabled && block && <p className="ds-hint ap-assets-block" role="status">现在不能确认：{block}</p>}
    <Dialog open={reviewing} onClose={() => setReviewing(false)} title="人物与场景验收" size="wide" closeOnEscape={false}>
      {error && <Alert tone="danger">{error}</Alert>}
    {prep.preflight_policy && prep.assets_digest && <MvPreflightForm key={prep.assets_digest} stage="assets" items={prep.assets.map(a => ({ id: a.asset_id, label: a.description, person: a.kind === "person" }))} disabled={disabled} onChange={setReview} />}
    <CardFooter className="ap-card-actions"><Button variant="primary" disabled={disabled || !prep.assets_digest || Boolean(prep.preflight_policy && !review)} onClick={() => void send({ kind: "assets_confirm", assets_digest: prep.assets_digest!, ...(prep.preflight_policy ? { review } : {}) })}>{prep.assets_confirmed ? "重新确认人物与场景" : "确认人物与场景"}</Button><HumanOnly /></CardFooter>
    {!disabled && block && <p className="ds-hint ap-assets-block" role="status">现在不能确认：{block}</p>}
    </Dialog>
    {prep.assets_confirmed && <p>当前人物与场景图片已确认。</p>}
    {library && <Dialog open onClose={() => setLibrary(null)} title="选择资产库图片" size="wide">{error && <Alert tone="danger">{error}</Alert>}<strong>选择{library.asset.description}的图片</strong>
      <Field label="搜索资产"><Textarea rows={1} value={library.search} onChange={event => setLibrary({ ...library, search: event.target.value })} /></Field><Button disabled={busy} onClick={() => void search(library.asset, library.search)}>搜索</Button>
      {library.items.filter(item => item.material_id).map(item => <div key={item.asset_id}>{image(item.material_id!, item.label, true)} {item.label} <Button disabled={busy} onClick={() => void selectLibrary(library.asset, item)}>选择</Button></div>)}
      <Button disabled={busy || library.offset === 0} onClick={() => void search(library.asset, library.search, Math.max(0, library.offset - 50))}>上一页</Button><Button disabled={busy || library.offset + 50 >= library.total} onClick={() => void search(library.asset, library.search, library.offset + 50)}>下一页</Button><Button onClick={() => setLibrary(null)}>关闭</Button>
    </Dialog>}
    {error && <Alert tone="danger">{error}</Alert>}
    {preview && <ImagePreview items={preview} onClose={() => setPreview(null)} />}
  </Card>;
}
