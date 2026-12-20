import React from "react";
import { Card, EmptyState, Loading, Pagination, Section, StatusChip, Tabs, usePagedItems } from "../../design-system/index.ts";
import type { PipelineProduction, PipelineSong } from "./music-pipeline-client.ts";
import { songIsFinalized, songRowBadge } from "./production-model.ts";
import { StageBar } from "./StageBar.tsx";
import { ownerChipTone, STALL_LABEL, stageOwnerCaption } from "./release-view.ts";
import {
  currentStage,
  formatPipelineTime,
  matchesSongFilter,
  SONG_FILTERS,
  STAGE_STATE_LABEL,
  stageChipTone,
  type SongFilter,
} from "./stage-model.ts";

export interface SongListProps {
  songs: readonly PipelineSong[];
  filter: SongFilter;
  onFilter: (filter: SongFilter) => void;
  onOpen: (songId: string) => void;
  selectedSongId: string | null;
  loading: boolean;
  /** Production views read so far, by song id (the badge "k/3 · 匹配 xx%" of songs in production). Missing / null: no badge. */
  productions?: Readonly<Record<string, PipelineProduction | null | undefined>>;
  paged: ReturnType<typeof usePagedItems<PipelineSong>>;
}

const BADGE_TONE = { done: "done", waiting: "decide", running: "run" } as const;

export function SongList({ songs, filter, onFilter, onOpen, selectedSongId, loading, productions = {}, paged }: SongListProps): JSX.Element {
  const visible = songs.filter((song) => matchesSongFilter(song, filter));
  return (
    <Section title={<span id="mp-songs-title">歌曲</span>} aria-labelledby="mp-songs-title">
      <Tabs
        className="mp-filter"
        aria-label="筛选歌曲"
        value={filter}
        onChange={(value) => onFilter(value as SongFilter)}
        items={SONG_FILTERS.map(({ id, label }) => ({ value: id, label, count: songs.filter((song) => matchesSongFilter(song, id)).length }))}
      />

      {visible.length > 0 && (
        <ul className="mp-song-list">
          <li className="mp-song-head" aria-hidden="true"><span>歌名</span><span>阶段（悬停看详情）</span><span>最近更新</span></li>
          {paged.items.map(song => <SongRow key={song.song_id} song={song} production={productions[song.song_id]} selected={selectedSongId === song.song_id} onOpen={onOpen} />)}
        </ul>
      )}
      <Pagination {...paged} label="歌曲分页" />
      {visible.length === 0 && (loading
        ? <Loading block label="正在读取流水线…" />
        : <EmptyState
          title={songs.length === 0 ? "还没有歌曲进入流水线" : "这个筛选下没有歌曲"}
          hint={songs.length === 0 ? "创作 Agent 开始制作后，歌曲会自动出现在这里" : undefined}
        />)}
    </Section>
  );
}

const SongRow = React.memo(function SongRow({ song, production, selected, onOpen }: {
  song: PipelineSong; production?: PipelineProduction | null; selected: boolean; onOpen: (songId: string) => void;
}): JSX.Element {
  const now = currentStage(song), caption = stageOwnerCaption(now);
  const badge = songIsFinalized(song) ? null : songRowBadge(production);
  return (
    <li>
      <Card as="button" variant="row" className="mp-song-row" selected={selected} onClick={() => onOpen(song.song_id)}>
        <span className="mp-song-name">
          <strong className="mp-song-title ds-kai" title={song.title}>{song.title}</strong>
          <span className="mp-song-now">
            {song.needs_user && <StatusChip tone="decide">需要你操作</StatusChip>}
            {badge && <StatusChip tone={BADGE_TONE[badge.tone]} title={badge.title}>{badge.text}</StatusChip>}
            <span className="ds-hint">{now.label}</span>
            <StatusChip tone={stageChipTone(now.state)}>{STAGE_STATE_LABEL[now.state]}</StatusChip>
            {caption.owner && <StatusChip tone={ownerChipTone(now.owner)} title="这一步由谁做">{caption.owner}</StatusChip>}
            {caption.stalled && <StatusChip tone="stall" title="Agent 或系统超过 15 分钟没有新进展">{STALL_LABEL}</StatusChip>}
          </span>
        </span>
        <StageBar stages={song.stages} />
        <span className="mp-song-time ds-hint ds-num">{formatPipelineTime(song.updated_at)}</span>
      </Card>
    </li>
  );
});
