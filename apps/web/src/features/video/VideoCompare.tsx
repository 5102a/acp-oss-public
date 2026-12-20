import React, { useState } from 'react';
import { Field, Select, VideoPlayer } from "../../design-system/index.ts";
import { materialDownloadUrl, materialPosterUrl } from '../../runtime-api.ts';
import { MaterialPreview } from '../../ImagePreview.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { MODE_LABEL, PROMPT_MODE_NOTE, videoComparePair, type ShotRow } from './video-request.ts';

export function VideoComparison({ shot }: { shot: ShotRow }): JSX.Element {
  const [chosen, setChosen] = useState<[string | null, string | null]>([null, null]);
  const pair = videoComparePair(shot, chosen);
  const images = shot.candidates.filter(candidate => candidate.source).map(candidate => ({ url: materialDownloadUrl(candidate.source!.material_id), kind: 'image' as const, caption: `候选 #${candidate.number} 的参考图片` })).filter((item, index, all) => all.findIndex(other => other.url === item.url) === index);
  return <div className="vw-comparison" aria-label={`${shot.shot_title} 版本比较`}>
    <div className="vw-compare-grid">{pair.map((candidate, side) => <div key={side}>
      <Field label={side === 0 ? '左侧候选' : '右侧候选'}><Select value={candidate?.node_run_id ?? ''} onValueChange={next => {
        setChosen(side === 0 ? [next, pair[1]?.node_run_id ?? null] : [pair[0]?.node_run_id ?? null, next]);
      }}>{shot.candidates.map(item => <option key={item.node_run_id} value={item.node_run_id} disabled={item.node_run_id === pair[side === 0 ? 1 : 0]?.node_run_id}>
        候选 #{item.number}{item.is_working ? ' · 当前工作版' : ''}
      </option>)}</Select></Field>
      {candidate ? <>
        <VideoPlayer key={candidate.node_run_id} muted poster={materialPosterUrl(candidate.material_id)} src={materialDownloadUrl(candidate.material_id)} aria-label={`${side === 0 ? '左侧' : '右侧'}候选 #${candidate.number}`} />
        <p>{candidate.is_working ? '当前工作版 · ' : ''}{candidate.parameters ? `${candidate.parameters.width}×${candidate.parameters.height} · ${candidate.parameters.duration_seconds} 秒` : '历史参数未登记'}</p>
        <MediaInfoBadge materialId={candidate.material_id} kind="video" />
        <dl className="ds-info-list vw-dl"><dt>输入方式</dt><dd>{candidate.input_mode ? MODE_LABEL[candidate.input_mode] : '未登记'}</dd>
          <dt>{candidate.input_mode === 'reference_video' ? '参考图片' : '首帧'}</dt><dd>{candidate.source ? <><img className="vw-thumb" src={materialDownloadUrl(candidate.source.material_id)} alt={`候选 #${candidate.number} 的参考图片`} /><MaterialPreview id={candidate.source.material_id} label="放大参考图片" gallery={images} /><br />{candidate.source.material_id}<br />{candidate.source.sha256}</> : candidate.input_mode === 'text' ? '无参考图（纯文本生成）' : '未登记'}</dd>
          {candidate.reference_video && <><dt>参考视频</dt><dd><MaterialPreview id={candidate.reference_video.material_id} label="查看原参考视频" /><br />{candidate.reference_video.material_id}<br />{candidate.reference_video.sha256}</dd></>}
          <dt>提示词</dt><dd className="vw-prompt">{candidate.prompt || '未提供文字提示词'}<p className="vw-hint">{PROMPT_MODE_NOTE[candidate.prompt_mode]}</p></dd>
          <dt>版本</dt><dd>{candidate.node_run_id}</dd><dt>素材</dt><dd>{candidate.material_id}</dd><dt>SHA-256</dt><dd>{candidate.sha256}</dd>
        </dl>
      </> : <p>没有可比较的候选。</p>}
    </div>)}</div>
    <p className="vw-note">两侧独立播放，默认静音，可在播放器开启原音；比较不会改变工作版，也不记录人工验收。</p>
  </div>;
}

export function VideoCompare({ shot }: { shot: ShotRow }): JSX.Element {
  const [open, setOpen] = useState(false);
  return <details className="ds-card vw-compare" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>并排比较本镜头版本</summary>
    {open && <VideoComparison key={shot.shot_id} shot={shot} />}
  </details>;
}
