import { CANVAS_LAYOUT_MODES, type CanvasLayoutMode } from '@acp/sdk/canvas-layout';
import { Button, Inline, Select } from '../../design-system/index.ts';

export function CanvasLayoutControls({ mode, busy, disabled, onLayout }: { mode: CanvasLayoutMode; busy: boolean; disabled: boolean; onLayout: (mode: CanvasLayoutMode) => void }): JSX.Element {
  return <Inline><Select aria-label="画布布局模式" value={mode} disabled={busy || disabled} onValueChange={value => onLayout(value as CanvasLayoutMode)}>
    {CANVAS_LAYOUT_MODES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
  </Select><Button size="sm" icon="layoutGrid" busy={busy} disabled={busy || disabled} onClick={() => onLayout(mode)}>自动优化布局</Button></Inline>;
}
