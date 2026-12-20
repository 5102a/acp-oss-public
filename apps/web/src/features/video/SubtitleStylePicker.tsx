import { useEffect, useState } from 'react';
import { LETTERING_SUBTITLE_STYLES, SUBTITLE_STYLES, SUBTITLE_POSITION_DEFAULTS, SUBTITLE_APPEARANCE_DEFAULTS, type SubtitleAppearance, type SubtitleStyleId } from '@acp/contract/subtitle-styles';
import { Button, Checkbox, Field, Input, Select, VideoPlayer } from '../../design-system/index.ts';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { SubtitlePositionEditor } from './SubtitlePositionEditor.tsx';
import './subtitle-styles.css';

const choices = [...LETTERING_SUBTITLE_STYLES, SUBTITLE_STYLES.find(style => style.id === 'slide')!];
export function SubtitleStylePicker({ value = 'clean', appearance, aspect, poster, previewText, disabled, busy, processing, onApply, previewUrl, positionPreviewUrl, animationPreviewUrl, loadFonts }: {
  value?: string; appearance?: SubtitleAppearance; disabled?: boolean; busy?: boolean; processing?: boolean;
  aspect: '9:16' | '16:9'; poster?: string; previewText: string;
  onApply: (id: SubtitleStyleId, appearance: SubtitleAppearance) => void;
  previewUrl: (id: string, appearance?: SubtitleAppearance) => string;
  positionPreviewUrl: (id: string, appearance?: SubtitleAppearance) => string;
  animationPreviewUrl: (id: string, appearance?: SubtitleAppearance) => string;
  loadFonts: () => Promise<{ fonts: Array<{ id: string; name: string }> }>;
}): JSX.Element {
  const [selected, setSelected] = useState<SubtitleStyleId>(SUBTITLE_STYLES.find(item => item.id === value)?.id ?? 'clean');
  const [font, setFont] = useState(appearance?.font_id ?? ''), [color, setColor] = useState(appearance?.color ?? ''), [accent, setAccent] = useState(appearance?.accent ?? '');
  const [x, setX] = useState(appearance?.position_x), [y, setY] = useState(appearance?.position_y), [positionUrl, setPositionUrl] = useState('');
  const [fontSize, setFontSize] = useState(appearance?.font_size);
  const [fontBold, setFontBold] = useState(appearance?.font_bold);
  const [positionError, setPositionError] = useState(false);
  const [animation, setAnimation] = useState(''), [animationLoading, setAnimationLoading] = useState(false);
  const [animationAttempt, setAnimationAttempt] = useState(0);
  const [animationSize, setAnimationSize] = useState<{ width: number; height: number } | null>(null);
  const [open, setOpen] = useState(false), [fonts, setFonts] = useState<Array<{ id: string; name: string }> | null>(null), [error, setError] = useState('');
  useEffect(() => { setAnimation(''); setAnimationLoading(false); setAnimationSize(null); }, [selected, font, color, accent, x, y, fontSize, fontBold, aspect, previewText, open]);
  useEffect(() => { setSelected(SUBTITLE_STYLES.find(item => item.id === value)?.id ?? 'clean'); setFont(appearance?.font_id ?? ''); setColor(appearance?.color ?? ''); setAccent(appearance?.accent ?? ''); setX(appearance?.position_x); setY(appearance?.position_y); setFontSize(appearance?.font_size); setFontBold(appearance?.font_bold); }, [value, appearance?.font_id, appearance?.color, appearance?.accent, appearance?.position_x, appearance?.position_y, appearance?.font_size, appearance?.font_bold]);
  useEffect(() => { if (!open || fonts) return; let cancelled = false; void loadFonts().then(result => { if (!cancelled) { setFonts(result.fonts); setError(''); } }, () => { if (!cancelled) setError('字体列表读取失败，请重新展开重试'); }); return () => { cancelled = true; }; }, [open]);
  const current = SUBTITLE_STYLES.find(style => style.id === selected)!;
  const effectiveSize = fontSize ?? SUBTITLE_APPEARANCE_DEFAULTS.font_size;
  const effectiveBold = fontBold ?? SUBTITLE_APPEARANCE_DEFAULTS.font_bold;
  const position = { position_x: x ?? SUBTITLE_POSITION_DEFAULTS[aspect].position_x, position_y: y ?? SUBTITLE_POSITION_DEFAULTS[aspect].position_y };
  const options = { ...(font ? { font_id: font } : {}), ...(color ? { color } : {}), ...(accent ? { accent } : {}), ...position, font_size: effectiveSize, font_bold: effectiveBold };
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => setPositionUrl(positionPreviewUrl(selected, options)), 180);
    return () => clearTimeout(timer);
  }, [open, selected, font, color, accent, fontSize, fontBold, aspect, previewText]);
  const unchanged = selected === value && font === (appearance?.font_id ?? '') && color === (appearance?.color ?? '') && accent === (appearance?.accent ?? '') && position.position_x === appearance?.position_x && position.position_y === appearance?.position_y && effectiveSize === appearance?.font_size && effectiveBold === appearance?.font_bold;
  const effectiveFont = font || ('font_id' in current ? current.font_id : 'yahei');
  return <details className="subtitle-style-picker" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>成片字幕 · {SUBTITLE_STYLES.find(item => item.id === value)?.name ?? '当前样式'}</summary>
    {open && <>
    <p>点击样式预览，调整后在下方点「选用此字幕」。选用后保存到当前 MV，后续成片使用这套字体、颜色和效果。</p>
    <div className="subtitle-style-options" role="group" aria-label="字幕风格备选">
      {choices.map(style => <Button key={style.id} variant="quiet" className="subtitle-style-option" aria-pressed={selected === style.id}
        disabled={busy} onClick={() => { setSelected(style.id); setFont(''); setColor(''); setAccent(''); setFontSize(undefined); setFontBold(undefined); }}>
        <img className="subtitle-art-image" src={previewUrl(style.id, SUBTITLE_APPEARANCE_DEFAULTS)} alt={`${style.name}实际字幕效果`} loading="lazy" decoding="async" />
        <strong>{style.name}{value === style.id ? ' · 已选用' : ''}</strong><span>{style.genres}</span><small>{style.description}</small>
      </Button>)}
    </div>
    <Button size="sm" variant="quiet" disabled={busy} onClick={() => { setSelected('clean'); setFont(''); setColor(''); setAccent(''); setFontSize(undefined); setFontBold(undefined); }}>使用简洁字幕</Button>
    <h6>{current.name} · 自定义效果</h6>
    {error && <p role="alert">{error}</p>}
    <div className="subtitle-style-controls">
      <Field label="字体"><Select value={font} onValueChange={setFont} aria-label="字幕字体" disabled={busy || !fonts}>
        <option value="">使用风格预设字体</option>{fonts?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Select></Field>
      <Field label="字重"><Checkbox label="加粗" aria-label="字幕加粗" checked={effectiveBold} disabled={disabled || busy} onCheckedChange={setFontBold} /></Field>
      <Field label="文字主色"><Input aria-label="字幕文字主色" type="color" value={color || current.color} onChange={event => setColor(event.target.value)} disabled={busy} /></Field>
      <Field label="切面／笔画强调色"><Input aria-label="字幕强调色" type="color" value={accent || ('accent' in current ? current.accent : '#ffffff')} onChange={event => setAccent(event.target.value)} disabled={busy || !('accent' in current)} /></Field>
    </div>
    <p>宽度参考：按分隔符切分后的最长片段「{previewText}」。下方按实际字号预览，放不下时展示真实换行，可自行调小字号。</p>
    <SubtitlePositionEditor aspect={aspect} position={position} fontSize={effectiveSize} onFontSizeChange={setFontSize} url={positionUrl} poster={poster} disabled={disabled || busy}
      onPreviewError={setPositionError} onChange={next => { setX(next.position_x); setY(next.position_y); }} />
    <Button size="sm" variant="quiet" disabled={busy || animationLoading} onClick={() => { setAnimationLoading(true); setAnimationAttempt(value => value + 1); setAnimation(animationPreviewUrl(selected, options)); }}>预览字幕动画</Button>
    <p role="status">{animationLoading ? '正在加载动态预览…' : '3 秒动画仅供查看进出场，按当前字体、字号和位置渲染；点击预览不会保存选择。'}</p>
    {animation && <>
      <VideoPlayer key={`${animationAttempt}:${animation}`} src={animation} muted autoPlay preload="auto" aria-label="字幕动态预览" onLoadedMetadata={event => { setAnimationLoading(false); setAnimationSize({ width: event.currentTarget.videoWidth, height: event.currentTarget.videoHeight }); }} onError={() => setAnimationLoading(false)} />
      <MediaInfoBadge url={animation} kind="video" browserSize={animationSize} />
    </>}
    <Button disabled={disabled || busy || unchanged || positionError || !fonts?.some(item => item.id === effectiveFont)} onClick={() => onApply(selected, options)}>{busy ? '正在保存…' : unchanged ? '已选用此字幕' : '选用此字幕'}</Button>
    <p>{processing ? '选择已保存，等待字幕合成完成；若处理失败，可在上方继续处理。' : disabled ? '样片生成完成后、成片确认前，可选用成片字幕。' : '成片及其短视频会使用已选字幕；样片已确认时，直接合成新的待确认成片。只做本地合成，不新增云端生成费用。'}</p>
    </>}
  </details>;
}
