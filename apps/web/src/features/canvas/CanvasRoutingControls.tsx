import { CANVAS_EDGE_STYLES, type CanvasRoutingPreferences } from '@acp/sdk/canvas-routing';
import { Inline, Select, Checkbox } from '../../design-system/index.ts';

export function CanvasRoutingControls({ value, busy, disabled, onChange }: { value: CanvasRoutingPreferences; busy: boolean; disabled: boolean; onChange: (value: CanvasRoutingPreferences) => void }): JSX.Element {
  return <Inline><Select aria-label="连线样式" value={value.edge_style} disabled={busy || disabled} onValueChange={style => onChange({ ...value, edge_style: style as CanvasRoutingPreferences['edge_style'] })}>
    {CANVAS_EDGE_STYLES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
  </Select><Checkbox label="避让节点" checked={value.avoid_nodes} disabled={busy || disabled} onCheckedChange={checked => onChange({ ...value, avoid_nodes: checked })} /></Inline>;
}
