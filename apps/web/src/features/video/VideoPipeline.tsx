import React from 'react';
import type { VideoWorkspaceView } from '@acp/contract/video';
import { PipelineView } from '../../design-system/PipelineView.tsx';
import { materialDownloadUrl } from '../../runtime-api.ts';
import { MaterialPreview } from '../../ImagePreview.tsx';

/** Uses Runtime evidence only; the approval link opens the existing two-step user control. */
export function VideoPipeline({ workspace }: { workspace: VideoWorkspaceView }): JSX.Element {
  return <section aria-label="视频镜头流水线"><h3>视频镜头流水线</h3>
    {workspace.pipeline?.length ? <PipelineView stages={workspace.pipeline}
      nextStep="展开镜头查看真实检查、原任务与认可记录；未执行的检查保持排队。" evidenceHref={item => materialDownloadUrl(item.material_id)} renderEvidence={item => <MaterialPreview id={item.material_id} label={item.label} />}
      renderAction={job => job.action?.kind === 'open' && job.action.where && !/[\\\u0000-\u0020]/.test(job.action.where) && (job.action.where.startsWith('#') || job.action.where.startsWith('/') && !job.action.where.startsWith('//'))
        ? <a href={job.action.where} onClick={() => { if (job.action!.where!.startsWith('#')) document.getElementById(job.action!.where!.slice(1))?.focus(); }}>{job.action.label}</a> : null} />
      : <p>尚未保存分项执行记录；准备方案后在此查看，不推断历史检查已通过。</p>}
  </section>;
}
