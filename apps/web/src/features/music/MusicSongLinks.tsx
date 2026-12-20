import React from "react";

export type MusicShowcaseStatus = 'loading' | 'found' | 'missing' | 'error';

export function MusicSongLinks({ songId, status }: { songId: string; status: MusicShowcaseStatus }): JSX.Element {
  return <div className="mp-links">
    <a className="ds-btn is-sm" href={`/music?view=library&song=${encodeURIComponent(songId)}`}>在创作曲库查看</a>
    {status === 'found' ? <a className="ds-btn is-sm" href={`/music?view=library&song=${encodeURIComponent(songId)}`}>在曲库播放 ↗</a> :
      <span className="ds-hint">{status === 'loading' ? '正在查询展示歌单…' : status === 'error' ? '展示服务暂不可用，可先在曲库试听' : '尚未收录展示歌单'}</span>}
  </div>;
}
