import React, { useRef, useState } from 'react';
import { DescriptionList, Button, Field, Pagination, Radio, RadioGroup, Select, ToggleTag, usePagedItems } from '../../design-system/index.ts';
import type { ImageWorkspaceView } from '@acp/contract/image';
import {
  candidateLabel, candidateNumber, comparePair, defaultPair, editSources, imageUrl, isWorking, referenceLabel, referenceOptions, REGION_LABEL, SOURCE_NOTE, sourceProblem,
  sourceText, syncedScroll, zoomLabel, zoomStyle, ZOOM_LEVELS, type ImageCandidate, type Zoom,
} from './image-compare.ts';
import { useMediaInfo, useMediaModelLabel } from '../../media-info.ts';
import { droppedReference, MAX_REFERENCE_BYTES, REFERENCE_MIME, type ReferenceList } from './image-reference.ts';

type Size = { width: number; height: number };

/** The model of a candidate in words ("Krea 2", "千问编辑"); the raw binding id until the Runtime has answered. */
function ModelName({ materialId, fallback }: { materialId: string; fallback: string }): JSX.Element {
  return <>{useMediaModelLabel(materialId) ?? fallback}</>;
}
/** The measured size first (what the Runtime read from the file); the size the browser decoded only while that is missing, and says so. */
function MeasuredSize({ materialId, browser }: { materialId: string; browser: Size | undefined }): JSX.Element {
  const state = useMediaInfo(materialId);
  const info = state.status === 'ready' && state.info.width !== null && state.info.height !== null ? state.info : null;
  if (info) return <>{`${info.width}×${info.height} 像素${info.aspect ? ` · ${info.aspect}` : ''}`}</>;
  return <>{browser ? `${browser.width}×${browser.height} 像素（浏览器读取）` : '图片加载后显示'}</>;
}

/** Two candidates of one work side by side under one zoom. Viewing only: it never selects, edits or submits. */
export function ImageCompare({ view, references = null }: { view: ImageWorkspaceView; references?: ReferenceList | null }): JSX.Element {
  const [chosen, setChosen] = useState<[string | null, string | null]>(() => defaultPair(view));
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const left = useRef<HTMLDivElement>(null), right = useRef<HTMLDivElement>(null);
  const pair = comparePair(view, chosen);
  const choose = (side: 0 | 1, id: string) => setChosen(current => side === 0 ? [id, current[1]] : [current[0], id]);
  // Both viewers keep showing the same relative spot; the echo from the other viewer stops because it is already there.
  const follow = (side: 0 | 1) => {
    const from = (side === 0 ? left : right).current, to = (side === 0 ? right : left).current;
    const next = from && to ? syncedScroll(from, to) : null;
    if (to && next) { to.scrollLeft = next.left; to.scrollTop = next.top; }
  };
  const side = (index: 0 | 1, candidate: ImageCandidate | null) => {
    if (!candidate) return <figure key={index} className="iw-compare-side"><div className="iw-compare-view is-fit"><p>没有可比较的候选</p></div></figure>;
    const label = `候选 #${candidateNumber(view, candidate.node_run_id)}`, size = sizes[candidate.material_id];
    return <figure key={index} className={`iw-compare-side${isWorking(view, candidate) ? ' is-working' : ''}`}>
      <div ref={index === 0 ? left : right} className={`iw-compare-view${zoom === 'fit' ? ' is-fit' : ''}`} tabIndex={0} role="region"
        aria-label={`${label} 预览，${zoomLabel(zoom)}，可用方向键滚动`} onScroll={() => follow(index)}>
        <img src={imageUrl(candidate.material_id)} alt={`${label}：${candidate.prompt}`} style={zoomStyle(zoom, size)}
          onLoad={event => { const { naturalWidth: width, naturalHeight: height } = event.currentTarget; setSizes(all => ({ ...all, [candidate.material_id]: { width, height } })); }} />
      </div>
      <figcaption><strong>{label}</strong>{isWorking(view, candidate) && <span className="iw-badge">当前工作版</span>}
        <DescriptionList rows={[
          ["来源", <>{sourceText(view, candidate, references)}</>],
          ["方案", <div title={`方案 ID：${candidate.binding_id}`}><ModelName materialId={candidate.material_id} fallback={candidate.binding_id} /> · {REGION_LABEL[candidate.region] ?? candidate.region}</div>],
          ["尺寸", <><MeasuredSize materialId={candidate.material_id} browser={size} /></>],
          ["生成时间", <>{candidate.created_at}</>],
          ["提示词", <div className="iw-compare-prompt">{candidate.prompt}</div>],
          ["素材", <>{candidate.material_id}</>],
          ["SHA-256", <>{candidate.sha256}</>]
        ]} />
      </figcaption>
    </figure>;
  };
  return <section className="ds-card is-block iw-compare" aria-labelledby="iw-compare-title">
    <div className="iw-compare-head"><h3 className="ds-section-title is-h3" id="iw-compare-title">并排比较</h3>
      <div className="iw-zoom" role="group" aria-label="统一缩放">{ZOOM_LEVELS.map(level =>
        <ToggleTag key={String(level)} pressed={zoom === level} onClick={() => setZoom(level)}>{zoomLabel(level)}</ToggleTag>)}</div></div>
    <div className="iw-compare-pickers">{([0, 1] as const).map(index => {
      const other = pair[index === 0 ? 1 : 0];
      return <Field key={index} label={index === 0 ? '左侧' : '右侧'}><Select value={pair[index]?.node_run_id ?? ''} onValueChange={value => choose(index, value)}>
        {view.candidates.map(candidate => <option key={candidate.node_run_id} value={candidate.node_run_id} disabled={candidate === other}>{candidateLabel(view, candidate)}</option>)}
      </Select></Field>;
    })}</div>
    <div className="iw-compare-grid">{side(0, pair[0])}{side(1, pair[1])}</div>
    <p className="iw-compare-note" role="note">比较只是查看，不等于认可，也不会改变当前工作版；要设为工作版，请在候选卡片上明确操作。两侧按各自原始像素统一缩放。</p>
  </section>;
}

export type UploadControl = { busy: boolean; error: string; onFile: (file: File) => void };
export type ImageSourcePurpose = 'source' | 'upscale' | 'base' | 'mask' | 'replacement_1' | 'replacement_2';
const purposeLabels: Record<ImageSourcePurpose, string> = { source: '编辑源图', upscale: '待放大的源图', base: '区域编辑底图（PNG）', mask: '区域蒙版（PNG）', replacement_1: '替换参考 1', replacement_2: '替换参考 2' };

/** The edit source: text generation, a candidate of this work, or a registered image of this project or public one; local images are uploaded to this project first. */
export function ImageSourcePicker({ view, value, onChange, disabled = false, references = null, referenceError = '', upload, purpose = 'source' }: {
  view: ImageWorkspaceView; value: string | null; onChange: (materialId: string | null) => void; disabled?: boolean;
  references?: ReferenceList | null; referenceError?: string; upload?: UploadControl; purpose?: ImageSourcePurpose;
}): JSX.Element {
  const [dropError, setDropError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const candidates = editSources(view), options = referenceOptions(view, references), name = `iw-source-${view.project_id}${purpose === 'source' ? '' : '-' + purpose}`, pngOnly = purpose === 'base' || purpose === 'mask';
  const projectPage = usePagedItems(options.project.filter(image => !pngOnly || image.mime_type === 'image/png'), name);
  const publicPage = usePagedItems(options.public.filter(image => !pngOnly || image.mime_type === 'image/png'), name);
  const receiveFile = (file: File) => {
    const error = pngOnly && file.type !== 'image/png' ? '区域底图和蒙版只接受 PNG；不会自动转换图片。' : '';
    setDropError(error); if (!error) upload?.onFile(file);
  };
  const loaded = references?.project_id === view.project_id;
  const problem = value && loaded ? sourceProblem(view, view.project_id, value, references) : null;
  const option = (id: string, label: string, alt: string) => <Radio key={id} value={id} disabled={disabled} label={<><img src={imageUrl(id)} alt={alt} loading="lazy" decoding="async" /><span>{label}</span></>} />;
  const group = (key: string, title: string, empty: string, items: JSX.Element[], pagination?: React.ReactNode) => <div key={key} className="iw-source-group">
    <span id={`${name}-${key}`}>{title}</span>
    {items.length ? <div className="iw-source-options" role="group" aria-labelledby={`${name}-${key}`}>{items}</div> : <small>{empty}</small>}
    {items.length > 0 && pagination}
  </div>;
  return <fieldset className="iw-source-picker" disabled={disabled}>
    <legend>{purposeLabels[purpose]}</legend>
    <RadioGroup name={name} value={value ?? ''} onValueChange={id => onChange(id || null)}>
    <Radio value="" disabled={disabled} label={purpose === 'source' ? '不使用源图（文生图）' : '尚未选择'} />
    {group('candidates', '本作品候选', '还没有候选。', candidates.map(candidate => {
      const label = candidateLabel(view, candidate);
      return option(candidate.material_id, label, `${label}：${candidate.prompt}`);
    }))}
    {!loaded ? (referenceError ? <p role="alert" className="iw-source-stale">{`本项目和资产库图片读取失败：${referenceError}`}</p> : <small role="status">正在读取本项目和资产库图片…</small>) : <>
      {group('project', '本项目图片', '本项目还没有符合类型的已登记图片。', projectPage.items.map(image => option(image.material_id, referenceLabel(image), referenceLabel(image))), <Pagination {...projectPage} label="本项目参考图分页" />)}
      {group('public', '资产库图片', '没有符合类型的资产库图片。', publicPage.items.map(image => option(image.material_id, referenceLabel(image), referenceLabel(image))), <Pagination {...publicPage} label="公共参考图分页" />)}
    </>}
    </RadioGroup>
    {upload && <div className="iw-source-upload" role="group" aria-label="拖入或选择本地参考图片"
      onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = disabled || upload.busy ? 'none' : 'copy'; }}
      onDrop={event => {
        event.preventDefault();
        if (disabled || upload.busy) return;
        const result = droppedReference(event.dataTransfer.files);
        setDropError(result.error ?? '');
        if (result.file) receiveFile(result.file);
      }}>
      <p>将一张本地图片拖到这里，或选择文件。</p>
      <Button type="button" disabled={disabled || upload.busy} onClick={() => fileInput.current?.click()}>{`上传本地图片到本项目（${pngOnly ? 'PNG' : 'PNG、JPEG 或 WebP'}，不超过 ${MAX_REFERENCE_BYTES / 1024 / 1024} MB）`}</Button>
      <input ref={fileInput} hidden type="file" accept={pngOnly ? 'image/png' : REFERENCE_MIME.join(',')} disabled={disabled || upload.busy} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; setDropError(''); if (file) receiveFile(file); }} />
      {upload.busy && <small role="status">正在上传并核对 SHA-256…</small>}
      {dropError && <p role="alert" className="iw-source-stale">{dropError}</p>}
      {upload.error && <p role="alert" className="iw-source-stale">{upload.error}</p>}
    </div>}
    {problem && <p role="alert" className="iw-source-stale">{problem}</p>}
    {purpose === 'mask' && <p className="iw-compare-note">蒙版必须与底图同尺寸、不透明且只有黑白两色；白色为编辑区域。准备时由 Runtime 核对真实 PNG 字节，不会替你绘制或修改图片。</p>}
    {purpose.startsWith('replacement_') && <p className="iw-compare-note">请明确选择替换内容的参考图片；不会自动使用底图代替参考。</p>}
    <details className="iw-source-note"><summary>来源与校验说明</summary><small>{SOURCE_NOTE}</small></details>
  </fieldset>;
}
