import { Card, ActionBar, CardGrid, Button, Checkbox, HumanOnly, StatusChip } from "../../../design-system/index.ts";

import React, { useState } from "react";

import { ImagePreview } from "../../../ImagePreview.tsx";
import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { materialDownloadUrl, materialPosterUrl } from "../../../api.ts";
import { defaultMvClient } from "../../mv/mv-client.ts";
import { OutcomeLine, useAction } from "../../mv/MvDecisionCards.tsx";
import type { MvStepProps } from "./MvStepShared.tsx";

export function MvCastReview({ storyboard, aspect, songId, onChanged, readOnly, client = defaultMvClient }: MvStepProps): JSX.Element | null {
  const [checked, setChecked] = useState(false), [preview, setPreview] = useState<number | null>(null);
  const action = useAction(onChanged);
  if (!storyboard) return null;
  const confirmed = Boolean(storyboard.cast_confirmation), locked = confirmed || Boolean(storyboard.confirmation) || readOnly;
  const pictures = storyboard.shots.filter(shot => shot.keyframe);
  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="确认本次人物与场景">
    <header className="ds-inline is-between mvw-card-head"><h4 className="mvw-title">本次人物与场景</h4>{confirmed && <StatusChip tone="done">已确认</StatusChip>}</header>
    <p className="mvw-hint">检查人物外观、服装、场景和画风。纯场景 MV 也需你确认场景；歌手库已有形象确认不能代替本次确认。</p>
    <CardGrid className="mvw-cast-grid">{storyboard.shots.map(shot => <Card as="div" variant="block" className="ds-stack mvw-card" key={shot.id}>
      <strong>{shot.id}</strong><p className="mvw-text">{shot.goal_text || "查看图片中的人物与场景"}</p>
      {shot.keyframe && <><Button className="is-media" aria-label={`查看 ${shot.id} 的人物与场景`} onClick={() => setPreview(pictures.indexOf(shot))}><img src={materialPosterUrl(shot.keyframe.material_id)} alt={`${shot.id} 的人物与场景`} loading="lazy" decoding="async" /></Button><MediaInfoBadge materialId={shot.keyframe.material_id} kind="image" /></>}
    </Card>)}</CardGrid>
    {!locked && <><Checkbox checked={checked} onCheckedChange={setChecked} label="我已查看本次人物与场景" />
      <ActionBar className="mv-actions"><HumanOnly /><Button variant="primary" busy={action.busy} disabled={!checked || action.busy} onClick={() => void action.run("人物与场景确认失败", "已确认人物与场景，可以进入分镜", () => client.confirmCast(songId, aspect.aspect, storyboard))}>确认人物与场景，进入分镜</Button></ActionBar></>}
    <OutcomeLine outcome={action.outcome} />
    {preview !== null && <ImagePreview index={preview} onClose={() => setPreview(null)} items={pictures.map(shot => ({ url: materialDownloadUrl(shot.keyframe!.material_id), kind: "image", caption: `${shot.id} · ${shot.goal_text}`, materialId: shot.keyframe!.material_id }))} />}
  </Card>;
}
