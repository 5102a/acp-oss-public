import { Card, Inline, CardGrid, Alert, Button, Checkbox, Dialog, Field, MediaFrame, Select } from "../../../design-system/index.ts";

import { useState } from "react";
import type { MvStoryboardShotEdit } from "@acp/contract/video";

import { ImagePreview, type PreviewItem } from "../../../ImagePreview.tsx";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { formatApiError, materialDownloadUrl, materialPosterUrl } from "../../../api.ts";
import { putMvStoryboardEdits } from "./mv-edits-client.ts";
import { shotSpan } from "./mv-wizard-model.ts";
import type { MvStepProps } from "./MvStepShared.tsx";

export function MvShotAssets({ storyboard, preparation, songId, aspect, onChanged, readOnly, dirty }: MvStepProps & { dirty: boolean }): JSX.Element | null {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]), [preview, setPreview] = useState<PreviewItem[] | null>(null);
  if (!storyboard?.preparation || !preparation) return null;
  const pending = storyboard.edits?.status === "pending" ? storyboard.edits : null;
  const disabled = Boolean(readOnly || busy || dirty || pending || !preparation.assets_confirmed);
  const assets = preparation.assets?.filter(asset => asset.current_version_id) ?? [];
  const send = async (changes: MvStoryboardShotEdit[]) => {
    setBusy(true); setError("");
    try {
      await putMvStoryboardEdits(songId, aspect.aspect, { storyboard_id: storyboard.storyboard_id, plan_digest: storyboard.plan_digest, shots: changes });
      setSelected([]); onChanged();
    } catch (failure) { setError(formatApiError(failure)); onChanged(); }
    finally { setBusy(false); }
  };
  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="逐镜人物场景与首帧">
    <h4 className="mvw-title">逐镜人物、场景与首帧</h4>
    <p className="mvw-hint">每镜一张图，同时用于分镜预览和视频首帧。同镜最多三人：主角负责本镜演唱，配角只反应。选择后保存并只重排该镜；无人物时不能对口型。</p>
    {dirty && <p className="mvw-hint">先保存或放弃下方未保存的口型与说明修改。</p>}
    {error && <Alert tone="danger" title="镜头修改未成功">{error}</Alert>}
    <Inline className="mvw-decide-row" justify="between"><Button disabled={disabled || !selected.length} onClick={() => void send(selected.map(shot_id => ({ shot_id, regenerate_frame: true })))}>重新生成选中首帧（{selected.length}）</Button></Inline>
    <CardGrid className="mvw-asset-grid">{storyboard.shots.map(shot => <Card as="article" variant="block" className="ds-stack mvw-card mvw-asset-card" key={shot.id}>
      <Inline className="mvw-decide-row" justify="between"><strong>{shot.id} · {shotSpan(shot)}</strong><Checkbox label={`选择镜头 ${shot.id}`} checked={selected.includes(shot.id)} disabled={disabled} onCheckedChange={checked => setSelected(ids => checked ? [...ids, shot.id] : ids.filter(id => id !== shot.id))} /></Inline>
      {shot.keyframe && <div className="mvw-shot-image"><Button variant="quiet" className="is-media" aria-label={`放大 ${shot.id} 分镜首帧`} onClick={() => setPreview([{ url: materialDownloadUrl(shot.keyframe!.material_id), materialId: shot.keyframe!.material_id, kind: "image", caption: `${shot.id} 分镜图 / 视频首帧` }])}>
        <MediaFrame variant="print" ratio={aspect.aspect === "9:16" ? "tall" : "wide"}><img src={materialPosterUrl(shot.keyframe.material_id)} alt={`${shot.id} 分镜图及视频首帧`} loading="lazy" decoding="async" /></MediaFrame>
      </Button><MediaInfoBadge materialId={shot.keyframe.material_id} kind="image" /></div>}
      <div className="mvw-asset-summary"><p className="mvw-text mvw-asset-description" title={shot.goal_text}>{shot.goal_text}</p><Button onClick={() => setEditing(shot.id)}>查看与修改 {shot.id}</Button></div>
      <Dialog open={editing === shot.id} onClose={() => setEditing(null)} title={`${shot.id} · 镜头设置与首帧版本`} size="wide" closeOnEscape={false}>{error && <Alert tone="danger" title="镜头修改未成功">{error}</Alert>}<p className="mvw-text">{shot.goal_text}</p>
      {shot.connection && <p className="mvw-hint">镜间关系：{({ opening: "建立", coverage: "覆盖镜头", time_change: "时间变化", space_change: "空间变化", continuation: "连续续接" })[shot.connection.mode]} · {shot.connection.reason}</p>}
      {shot.start_state && <p className="mvw-hint">起点：{shot.start_state}；终点：{shot.end_state}</p>}
      <div className="mvw-grid"><Field label={`${shot.id} 主角／演唱者`}><Select value={shot.assets?.person?.asset_id ?? ""} disabled={disabled} onValueChange={id => void send([{ shot_id: shot.id, person_asset_id: id || null, supporting_person_asset_ids: (shot.assets?.supporting_people ?? []).filter(person => id && person.asset_id !== id).map(person => person.asset_id), ...(id ? {} : { lip_sync: false }) }])}>
        <option value="">无人物</option>{assets.filter(asset => asset.kind === "person").map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.description}</option>)}
      </Select></Field><Field label={`${shot.id} 场景`}><Select value={shot.assets?.scene.asset_id ?? ""} disabled={disabled} onValueChange={id => void send([{ shot_id: shot.id, scene_asset_id: id }])}>
        {assets.filter(asset => asset.kind === "scene").map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.description}</option>)}
      </Select></Field></div>
      {shot.assets?.person && <div className="mvw-grid">{[0, 1].map(index => <Field key={index} label={`${shot.id} 配角 ${index + 1}`}><Select value={shot.assets?.supporting_people?.[index]?.asset_id ?? ""} disabled={disabled} onValueChange={id => {
        const ids = (shot.assets?.supporting_people ?? []).map(person => person.asset_id); ids[index] = id;
        void send([{ shot_id: shot.id, supporting_person_asset_ids: ids.filter(Boolean) }]);
      }}><option value="">无配角</option>{assets.filter(asset => asset.kind === "person" && asset.asset_id !== shot.assets?.person?.asset_id && !(shot.assets?.supporting_people ?? []).some((person, position) => position !== index && person.asset_id === asset.asset_id)).map(asset => <option key={asset.asset_id} value={asset.asset_id}>{asset.description}</option>)}</Select></Field>)}</div>}
      <Button disabled={disabled} onClick={() => void send([{ shot_id: shot.id, regenerate_frame: true }])}>重新生成 {shot.id} 首帧</Button>
      {Boolean(storyboard.keyframe_history?.some(item => item.shot_id === shot.id && item.material_id !== shot.keyframe?.material_id)) && <details><summary>{shot.id} 首帧历史版本</summary>{storyboard.keyframe_history!.filter(item => item.shot_id === shot.id && item.material_id !== shot.keyframe?.material_id).map(item => <div key={item.material_id}><Button variant="quiet" onClick={() => setPreview([{ url: materialDownloadUrl(item.material_id), materialId: item.material_id, kind: "image", caption: `${shot.id} 历史首帧 · ${item.created_at}` }])}>查看 {item.created_at}</Button><MediaInfoBadge materialId={item.material_id} kind="image" /></div>)}</details>}
      </Dialog>
    </Card>)}</CardGrid>
    {preview && <ImagePreview items={preview} onClose={() => setPreview(null)} />}
  </Card>;
}
