import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { SUBTITLE_POSITION_DEFAULTS } from '@acp/contract/subtitle-styles';
import { Button, Field, Input } from '../../design-system/index.ts';

type Position = { position_x: number; position_y: number };
export function SubtitlePositionEditor({ aspect, position, fontSize, url, poster, disabled, onChange, onFontSizeChange, onPreviewError }: {
  aspect: '9:16' | '16:9'; position: Position; url: string; poster?: string;
  disabled?: boolean; fontSize: number; onChange: (position: Position) => void; onFontSizeChange: (size: number) => void;
  onPreviewError: (failed: boolean) => void;
}): JSX.Element {
  const [loaded, setLoaded] = useState(''), [failed, setFailed] = useState(false);
  const [sizeInput, setSizeInput] = useState(String(fontSize));
  useEffect(() => setSizeInput(String(fontSize)), [fontSize]);
  const drag = useRef<{ x: number; y: number; width: number; height: number; origin: Position } | null>(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false; const image = new Image(); image.src = url;
    void image.decode().then(() => { if (!cancelled) { setLoaded(url); setFailed(false); onPreviewError(false); } }, () => { if (!cancelled) { setFailed(true); onPreviewError(true); } });
    return () => { cancelled = true; };
  }, [url]);
  const move = (x: number, y: number) => {
    if (!disabled && Number.isFinite(x) && Number.isFinite(y)) onChange({ position_x: Math.round(Math.max(0, Math.min(100, x)) * 100) / 100, position_y: Math.round(Math.max(0, Math.min(100, y)) * 100) / 100 });
  };
  return <section className="subtitle-position-editor" aria-label="字幕位置调整">
    <h6>字幕位置预览</h6>
    <p>在视频参考画面上拖动字幕，或用方向键、按钮微调。选用后应用到整段视频，确认成片时锁定位置。</p>
    <div className="subtitle-position-stage" role="group" aria-label="拖动调整字幕位置" tabIndex={disabled ? -1 : 0} aria-disabled={disabled}
      style={{ '--subtitle-aspect': aspect === '9:16' ? 9 / 16 : 16 / 9 } as CSSProperties}
      onPointerDown={event => {
        if (disabled || event.button !== 0) return;
        const rect = event.currentTarget.getBoundingClientRect();
        drag.current = { x: event.clientX, y: event.clientY, width: rect.width, height: rect.height, origin: position };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => { const start = drag.current; if (start) move(start.origin.position_x + (event.clientX - start.x) / start.width * 100, start.origin.position_y + (event.clientY - start.y) / start.height * 100); }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={event => {
        const deltas: Record<string, [number, number]> = { ArrowLeft: [-.5, 0], ArrowRight: [.5, 0], ArrowUp: [0, -.5], ArrowDown: [0, .5] };
        const delta = deltas[event.key];
        if (delta && !disabled) { event.preventDefault(); move(position.position_x + delta[0]!, position.position_y + delta[1]!); }
      }}>
      {poster && <img src={poster} alt="视频参考画面" draggable={false} decoding="async" />}
      {loaded && <img className="subtitle-position-layer" src={loaded} alt="实际字幕字形与位置" draggable={false}
        style={{ transform: `translate(${position.position_x - 50}%, ${position.position_y - 50}%)` }} />}
    </div>
    {!poster && <p>暂无视频参考图，当前只展示字幕在画幅中的位置。</p>}
    {failed && <p role="alert">字幕位置预览暂不可用，可缩小字号或重新展开重试。</p>}
    <div className="subtitle-style-controls">
      <Field label="字体大小"><Input aria-label="字幕字体大小" type="number" min={12} max={200} step={1} value={sizeInput} disabled={disabled}
        onChange={event => { setSizeInput(event.target.value); const size = event.target.valueAsNumber; if (size >= 12 && size <= 200) onFontSizeChange(size); }}
        onBlur={() => setSizeInput(String(fontSize))} /></Field>
      <Field label="水平位置（%）"><Input aria-label="字幕水平位置" type="number" min={0} max={100} step={.5} value={Math.round(position.position_x * 100) / 100} disabled={disabled} onChange={event => move(event.target.valueAsNumber, position.position_y)} /></Field>
      <Field label="垂直位置（%）"><Input aria-label="字幕垂直位置" type="number" min={0} max={100} step={.5} value={Math.round(position.position_y * 100) / 100} disabled={disabled} onChange={event => move(position.position_x, event.target.valueAsNumber)} /></Field>
    </div>
    <div className="subtitle-position-actions" role="group" aria-label="字幕平移">
      <Button size="sm" disabled={disabled} onClick={() => move(position.position_x, position.position_y - .5)}>上移</Button>
      <Button size="sm" disabled={disabled} onClick={() => move(position.position_x, position.position_y + .5)}>下移</Button>
      <Button size="sm" disabled={disabled} onClick={() => move(position.position_x - .5, position.position_y)}>左移</Button>
      <Button size="sm" disabled={disabled} onClick={() => move(position.position_x + .5, position.position_y)}>右移</Button>
      <Button size="sm" variant="quiet" disabled={disabled} onClick={() => onChange(SUBTITLE_POSITION_DEFAULTS[aspect])}>恢复默认位置</Button>
    </div>
    <p>文字接近边缘时请留出空间，不同歌词的长度会有所不同。</p>
  </section>;
}
