import { useState } from 'react';
import type { AssetGenerationView, CandidatePreferenceInput } from '@acp/contract/assets';
import { ASSET_GENERATION_CONFIG } from '@acp/contract/assets';
import { Stack, Toolbar, Alert, Button, Card, Checkbox, DetailDisclosure, Dialog, Field, HumanOnly, MediaFrame, Section, StatusChip, Tabs, Textarea } from '../../design-system/index.ts';
import { ImagePreview, type PreviewItem } from '../../ImagePreview.tsx';
import { MediaInfoBadge } from '../../MediaInfoBadge.tsx';
import { ImageRefineActions } from '../../ImageRefineActions.tsx';
import { materialDownloadUrl, materialPosterUrl } from '../../api.ts';
import { GeneratedOutputButton } from './GeneratedOutputButton.tsx';

export function CandidateReview({ asset, busy, canContinue, error, onPick, onContinue }: {
  asset: AssetGenerationView; busy: boolean; canContinue: boolean; error: string | null;
  onPick: (id: string, label: string) => Promise<void>;
  /** `extra`: this round's added prompt text, on top of the 补充说明 already set. */
  onContinue: (input: CandidatePreferenceInput, extra: string) => Promise<void>;
}) {
  const [extra, setExtra] = useState('');
  const [refining, setRefining] = useState(false);
  const rows = (asset.candidate_set?.candidates ?? []).map(item => ({ ...item,
    tags: item.tags ?? asset.generation?.candidate_tags?.find(tags => tags.material_id === item.material_id)?.tags ?? [] }));
  const dimensions = [...new Set(rows.flatMap(row => row.tags.map(tag => tag.dimension)))];
  const [dimension, setDimension] = useState(dimensions[0] ?? ''), [filter, setFilter] = useState('');
  const grouping = dimensions.includes(dimension) ? dimension : dimensions[0] ?? '';
  const values = [...new Set(rows.flatMap(row => row.tags.filter(tag => tag.dimension === grouping).map(tag => tag.value)))];
  const visible = rows.filter(row => !filter || row.tags.some(tag => tag.dimension === grouping && tag.value === filter));
  const ordered = [...visible].sort((a, b) => values.indexOf(a.tags.find(tag => tag.dimension === grouping)?.value ?? '') - values.indexOf(b.tags.find(tag => tag.dimension === grouping)?.value ?? ''));
  const groups = [...new Set(ordered.map(row => row.tags.find(tag => tag.dimension === grouping)?.value ?? '未记录分类'))];
  const picked = rows.find(row => row.material_id === asset.picked_material_id);
  const [preview, setPreview] = useState<{ items: PreviewItem[]; index: number } | null>(null);
  const [liked, chooseImages] = useState<string[]>([]);
  const pickOpen = !asset.picked_material_id && !['preparing', 'running'].includes(asset.generation?.status ?? '');
  return <Section level={3} className="sg-section" aria-label="候选形象" title="候选形象" description={`（${rows.length} 张，${asset.candidate_set?.aspect}）`}>
    <Toolbar className="sg-review-toolbar">
      {dimensions.length > 0 && <div className="sg-review-classification">
        <Stack>
<Tabs aria-label="按方向分类" className="sg-review-tabs" value={grouping} onChange={value => { setDimension(value); setFilter(''); }} items={dimensions.map(value => ({ value, label: value }))} />
        <Tabs aria-label="分类取值" className="sg-review-tabs" value={filter} onChange={setFilter} items={[{ value: '', label: '全部分类', count: rows.length }, ...values.map(value => ({ value, label: value, count: rows.filter(row => row.tags.some(tag => tag.dimension === grouping && tag.value === value)).length }))]} />
</Stack>
      </div>}
      <GeneratedOutputButton materialIds={rows.map(row => row.material_id)} packId={asset.generation?.status === 'succeeded' && asset.generation.output_purpose !== 'debug' ? `batch:${asset.generation.generation_id}` : undefined} />
      {!asset.picked_material_id && <Button size="sm" disabled={busy} onClick={() => setRefining(true)}>沿喜欢的图片继续设计 · {liked.length} 张</Button>}
      {asset.candidate_set?.prompt_note && <DetailDisclosure label="本批生成说明" title="本批生成说明"><p>{asset.candidate_set.prompt_note}</p></DetailDisclosure>}
    </Toolbar>
    <div className="sg-candidate-browser" role="group" aria-label="分类候选图像">
      {groups.map(value => <section key={value} className="sg-candidate-group" aria-label={`${grouping || '候选'}：${value}`}>
        <h4>{value} <span className="ds-hint">· {ordered.filter(row => (row.tags.find(tag => tag.dimension === grouping)?.value ?? '未记录分类') === value).length} 张</span></h4>
        <ul className="sg-candidates">{ordered.filter(row => (row.tags.find(tag => tag.dimension === grouping)?.value ?? '未记录分类') === value).map(row => <li key={row.material_id}>
          <Card variant="block" selected={row.material_id === asset.picked_material_id || liked.includes(row.material_id)} className="sg-candidate">
            <button type="button" className="ds-btn is-quiet sg-preview-button" title="点开看大图" onClick={() => setPreview({ items: ordered.map(item => ({ url: materialDownloadUrl(item.material_id), kind: 'image', caption: item.label })), index: ordered.findIndex(item => item.material_id === row.material_id) })}>
              <MediaFrame variant="print" ratio={asset.candidate_set?.aspect === '16:9' ? 'wide' : asset.candidate_set?.aspect === '9:16' ? 'tall' : 'square'} className="sg-shot"><img src={materialPosterUrl(row.material_id)} alt={row.label} loading="lazy" decoding="async" /></MediaFrame>
            </button>
            <div className="sg-candidate-info"><span className="sg-candidate-foot"><strong title={row.label}>{row.label.split(' · ')[0]}</strong>{row.material_id === asset.picked_material_id && <StatusChip tone="done">已选这张</StatusChip>}</span>
            <MediaInfoBadge materialId={row.material_id} kind="image" />
            {!asset.picked_material_id && <Checkbox label={`喜欢这张 · ${row.label.split(' · ')[0]}`} checked={liked.includes(row.material_id)}
              disabled={busy || (!liked.includes(row.material_id) && liked.length >= 8)} onCheckedChange={checked => chooseImages(checked ? [...liked, row.material_id] : liked.filter(id => id !== row.material_id))} />}
            {row.tags.length > 0 && <DetailDisclosure label={`生成设定 · ${row.tags.length} 项`} title={`${row.label} · 生成设定`}><div className="sg-guide">{row.tags.map(tag => <span key={tag.dimension} className="ds-hint">{tag.dimension}：{tag.value}</span>)}</div></DetailDisclosure>}
            {pickOpen && <Button variant="primary" size="sm" busy={busy} icon="check" onClick={() => void onPick(row.material_id, row.label)}>确认{ASSET_GENERATION_CONFIG[asset.category].label}形象</Button>}</div>
          </Card>
        </li>)}</ul>
      </section>)}
    </div>
    {refining && <Dialog open size="wide" title="沿喜欢的图片继续设计" closeOnEscape={false} onClose={() => { if (!busy) setRefining(false); }}>
    {!asset.picked_material_id && <Card variant="block" className="sg-refinement" aria-label="沿喜欢的图片继续设计">
      <Toolbar className="sg-review-toolbar"><strong>喜欢的候选 · {liked.length} / 8 张</strong>
        <Button size="sm" disabled={busy || !rows.length} onClick={() => chooseImages([rows[Math.floor(Math.random() * rows.length)]!.material_id])}>随机挑一张</Button>
        <Button size="sm" disabled={busy || !liked.length} onClick={() => chooseImages([])}>清空选择</Button>
        <Button size="sm" variant="primary" disabled={busy || !canContinue || !liked.length} onClick={() => void onContinue({ set_id: asset.candidate_set!.set_id, material_ids: liked }, extra)}>沿所选方向再生成</Button>
      </Toolbar>
      <Field label="补充提示词（可选）" hint="只用于这一次继续生成，例如：发色换成冷棕色，换成街头穿搭。">
        <Textarea value={extra} maxLength={500} disabled={busy} onChange={event => setExtra(event.target.value)} />
      </Field>
      <p className="ds-hint">按所选图片的整体风格方向，用 Krea 2 文生图重新生成：每张换新的种子和不同的人物形象，不在原图上编辑。所选特征、补充说明和这里的补充提示词一起用于下一批。不选图时，可点上方“调整设置，再生成一批”。数量沿用上方设置，确认后才开始。</p>
    </Card>}
    </Dialog>}
    {picked && asset.category!=='person' && <ImageRefineActions materialId={picked.material_id} label={picked.label} onOpenResult={(id, caption) => setPreview({ items: [{ url: materialDownloadUrl(id), kind: 'image', caption, materialId: id }], index: 0 })} />}
    {pickOpen && <div className="sg-pick-note"><HumanOnly /><p className="ds-hint">勾选喜欢的图片用于继续设计；确认形象才会选入资产库。其余新候选保留 7 天，可保存为素材包。</p></div>}
    {error && <Alert tone="danger">{error}</Alert>}
    {preview && <ImagePreview items={preview.items} index={preview.index} onClose={() => setPreview(null)} />}
  </Section>;
}
