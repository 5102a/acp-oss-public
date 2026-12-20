import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { WorkBoard as Board } from '@acp/contract/tasks';
import { materialPosterUrl, formatApiError } from '../../runtime-api.ts';
import { workbenchApi } from '../../workbench-api.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { CardGrid, ContentCard, Inline, Alert, Button, DescriptionList, EmptyState, Loading, MediaFrame, PageHeader, Pagination, Section, StatusChip, Tally, TallyRow, usePagedItems } from '../../design-system/index.ts';

const sources = { songs: '歌曲', releases: '发行', mv: 'MV', singers: '歌手', assets: '资产', license: '模型许可', videos: '视频', images: '图片', plans: '制作计划', tasks: '任务' };
const actions: Record<Board['decisions'][number]['kind'], string> = {
  listen_finalize: '试听定稿', authorize_release: '授权发行', release_steps: '发行准备', platform_submit: '提交平台',
  confirm_storyboard: '确认分镜', confirm_sample: '确认样片', confirm_mv: '确认 MV', select_clips: '选择短视频',
  pick_singer: '选择歌手形象', pick_asset: '选择资产候选', confirm_license: '确认许可',
  approve_video_sample: '批准视频样片', review_plan: '审核制作方案', task_paused: '处理暂停任务',
};

export function boardHref(href: string): string { return href.startsWith('/') && !href.startsWith('//') && !/[\\\u0000-\u0020]/.test(href) ? href : '/'; }

export function WorkBoardView({ board, search = '' }: { board: Board; search?: string }): JSX.Element {
  const sectionId = useId();
  const term = search.trim().toLocaleLowerCase();
  const decisions = board.decisions.filter(item => item.title.toLocaleLowerCase().includes(term));
  const paged = usePagedItems(decisions, term);
  return <div className="work-board">
    {board.sources.some(source => !source.ok) && <Alert tone="warn" className="wb-notice">部分待办暂未读取：{board.sources.filter(source => !source.ok).map(source => sources[source.source]).join('、')}。当前列表可能不完整。</Alert>}
    <Section title={<span id={sectionId}>需要你处理</span>} description="完成一项，这里就会少一项" aria-labelledby={sectionId}>
      {decisions.length === 0 ? <EmptyState className="wb-empty" title={term ? '没有匹配的待办。' : '暂时没有需要你处理的事项。'} /> : <CardGrid>{paged.items.map(item => <ContentCard tone="decide" key={item.key}
        title={item.title}
        badges={<StatusChip tone="decide">{actions[item.kind]}</StatusChip>}
        media={<MediaFrame variant={item.subject.type === 'singer' ? 'print' : item.subject.type === 'mv' || item.subject.type === 'video' ? 'film' : 'record'} peek="side" className="wb-cover">
          {item.cover_material_id ? <img src={materialPosterUrl(item.cover_material_id)} alt="" loading="lazy" decoding="async" /> : <span className="wb-cover-letter" aria-hidden="true">{item.title.slice(0, 1)}</span>}
        </MediaFrame>}
        summary={<p className="wb-ask" title={item.ask}>{item.ask}</p>}
        actions={<Inline justify="between"><span><time dateTime={item.since}>{new Date(item.since).toLocaleDateString('zh-CN')}</time>起等待</span><a className="ds-btn is-primary" href={boardHref(item.href)}>去处理</a></Inline>}
      >{item.facts.length > 0 && <DescriptionList className="wb-facts" rows={item.facts.map(fact => [fact.label, fact.value])} />}</ContentCard>)}</CardGrid>}
      <Pagination {...paged} label="待办分页" />
    </Section>
  </div>;
}

export function WorkBoard({ search }: { search: string }): JSX.Element {
  const [board, setBoard] = useState<Board | null>(null), [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try { const next = await workbenchApi.getWorkBoard(); if (request === generation.current) { setBoard(next); setError(''); } }
    catch (failure) { if (request === generation.current) setError(formatApiError(failure)); }
  }, []);
  useEffect(() => { const dispose = subscribeRuntimeRefresh(refresh, { initialRead: true, focusTarget: window }); return () => { generation.current++; dispose(); }; }, [refresh]);
  return <section aria-label="总览看板">
    <PageHeader title="总览看板" actions={<Button icon="rotateCw" onClick={() => void refresh()}>刷新</Button>}>
      <p className="wb-tagline">只列出需要你本人操作的事项。</p>
      {board && <TallyRow aria-label="待办概况"><Tally tone="decide" count={board.decisions.length} label="项待处理" /></TallyRow>}
    </PageHeader>
    {error && <Alert tone="danger" className="wb-notice">读取待办失败：{error}。{board && '当前展示上次读到的记录。'}</Alert>}
    {board ? <WorkBoardView board={board} search={search} /> : !error && <Loading block label="正在读取待办…" />}
  </section>;
}
