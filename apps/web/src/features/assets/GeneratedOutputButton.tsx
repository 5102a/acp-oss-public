import { lazy, useState } from 'react';
import { Button, Dialog, Loading } from '../../design-system/index.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';

const MaterialGrid = lazy(() => import('./AssetsLibrary.tsx').then(module => ({ default: module.MaterialGrid })));

/** Same preservation choices for candidate batches, graph tasks and direct generation. */
export function GeneratedOutputButton({ materialIds, packId }: { materialIds: string[]; packId?: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" icon="folderPlus" onClick={() => setOpen(true)}>保存生成产物</Button>
    {open && <Dialog open closeOnOverlay size="large" title="保存生成产物" description="新产物从生成完成起保留 7 天。保存为素材包，或挑选后选入资产库，即可长期保留。" onClose={() => setOpen(false)}>
      <LazySuspense fallback={<Loading block label="正在读取生成产物…" />}><MaterialGrid query={{ collection: 'materials', search: '', deleted: 'false', ...(packId ? { pack_id: packId } : { material_ids: materialIds }) }} onPackCreated={() => setOpen(false)} /></LazySuspense>
    </Dialog>}
  </>;
}
