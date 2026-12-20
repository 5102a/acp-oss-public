import { AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import React, { useEffect, useRef, useState } from "react";
import type { SongVersion } from "@acp/contract/music";
import { Alert, Button, DrawerSection, Field, Select, StatusChip } from "../../design-system/index.ts";
import { materialDownloadUrl, sdk, formatApiError } from "../../api.ts";
import { formatClock } from "./listening-coverage.ts";
import { musicPipelineErrorMessage, type PipelineLyricsAlignmentReview } from "./music-pipeline-client.ts";
import {
  activeLine, audioChoices, COMPARE_NOTE, compareNotes, defaultPair, loadCompare, mediaErrorText, mediaToPause, readVersionAlignments, timedLines, versionLabel,
  type CompareData, type TimedLine,
} from "./song-version-compare.ts";
import { latestOnly, readWorking, workingControl, writeWorking, type WorkingControl, type WorkingState } from "./song-working-version.ts";

export interface SongVersionCompareProps {
  /** The exact song_id; versions are read by it, never matched by title. */
  songId: string;
  active?: boolean;
  /** Change it to re-read (e.g. after the drawer's detail refresh); the picked versions stay while they still exist. */
  refreshKey?: string | number;
}

/**
 * 历史版本对比试听（不选版、不定稿、不计入定稿试听进度；唯一的写入是独立的「设为工作版」）。调用示例：
 *   <SongVersionCompare songId={detail.song_id} refreshKey={detail.updated_at} />
 * 换歌时整块重建，旧请求的结果和旧播放器都不会留到新歌。
 */
export function SongVersionCompare({ songId, refreshKey, active = true }: SongVersionCompareProps): JSX.Element {
  return <CompareBody key={songId} songId={songId} refreshKey={refreshKey} active={active} />;
}

function CompareBody({ songId, refreshKey, active }: SongVersionCompareProps): JSX.Element {
  const [data, setData] = useState<CompareData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<[string | null, string | null]>([null, null]);
  const rootRef = useRef<HTMLDivElement>(null);
  const [working, setWorking] = useState<WorkingState>({ status: "loading" });
  const [projectActive, setProjectActive] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [alignments, setAlignments] = useState<Record<string, PipelineLyricsAlignmentReview | null>>({});
  const [alignmentError, setAlignmentError] = useState('');
  // This body is keyed by songId, so a response of another song arrives after unmount (alive) and an older response of this song after a newer one (gate).
  const alive = useRef(true), gate = useRef(latestOnly());
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    if (!active) return;
    const token = gate.current.begin();
    void readWorking(sdk.music, songId).then((state) => { if (alive.current && gate.current.isLatest(token)) setWorking(state); });
  }, [songId, refreshKey, active]);

  const projectId = data?.song.project_id ?? null;
  useEffect(() => {
    if (!active || !projectId) return;
    let current = true;
    setProjectActive(null);
    sdk.getProject(projectId).then((project) => { if (current) setProjectActive(project.status === "active"); }, () => { if (current) setProjectActive(null); });
    return () => { current = false; };
  }, [projectId, refreshKey, active]);

  const setAsWorking = (versionId: string) => {
    if (working.status !== "ready" || pending) return;
    const token = gate.current.begin();
    setPending(true); setNotice(null);
    void writeWorking(sdk.music, songId, versionId, working.working).then((result) => {
      if (!alive.current) return;
      setPending(false);
      if (!gate.current.isLatest(token)) return;
      setWorking(result.state); setNotice(result.notice);
    });
  };
  const workingId = working.status === "ready" ? working.working.version_id : null;
  const side = (index: 0 | 1) => ({ workingId, control: workingControl(working, picked[index], projectActive, pending), onSetWorking: setAsWorking, alignment: alignments[picked[index] ?? ''] ?? null });

  useEffect(() => {
    if (!active) return;
    setAlignments({}); setAlignmentError('');
    if (!data) return;
    const versions = [...new Set(picked)].flatMap(id => data.versions.filter(version => version.version_id === id));
    if (!versions.length) return;
    let current = true;
    void readVersionAlignments(sdk.music, data.song, versions).then(next => { if (current) setAlignments(next); }, failure => {
      if (current) setAlignmentError(`逐句时间读取失败：${formatApiError(failure)}。仍可试听，当前不显示歌词定位。`);
    });
    return () => { current = false; };
  }, [data, picked, active]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    setError(null);
    loadCompare(songId).then((next) => {
      if (!current || next.song.song_id !== songId) return;
      setData(next);
      const ids = new Set(next.versions.map((version) => version.version_id));
      setPicked((previous) => previous.every((id) => id !== null && ids.has(id)) ? previous : defaultPair(next));
    }, (reason: unknown) => { if (current) setError(musicPipelineErrorMessage(reason)); });
    return () => { current = false; };
  }, [songId, refreshKey, active]);

  // Only one player in the page sounds: starting a comparison player pauses every other one (including the drawer's candidate player, whose
  // own pause handler stops its listening coverage); any other player starting pauses the comparison players.
  useEffect(() => {
    const onPlay = (event: Event) => {
      const root = rootRef.current, started = event.target;
      if (!root || !(started instanceof HTMLMediaElement)) return;
      const scope = root.contains(started) ? document.querySelectorAll<HTMLMediaElement>("audio, video") : root.querySelectorAll<HTMLMediaElement>("audio, video");
      for (const media of mediaToPause(started, scope)) media.pause();
    };
    document.addEventListener("play", onPlay, true);
    return () => document.removeEventListener("play", onPlay, true);
  }, []);

  const pick = (index: 0 | 1, versionId: string) => setPicked((previous) => index === 0 ? [versionId, previous[1]] : [previous[0], versionId]);
  return (
    <DrawerSection aria-labelledby="mp-compare-title" title={<span id="mp-compare-title">历史版本对比</span>}>
      <div ref={rootRef} className="ds-stack mp-stack">
        {error && <Alert tone="danger" role="alert">{error}</Alert>}
        {!data && !error && <p className="ds-hint">正在读取这首歌的历史版本…</p>}
        {data && <>
          <p className="ds-hint">{COMPARE_NOTE}</p>
          {/* Always present, so a screen reader announces the result of 「设为工作版」 when the text appears. */}
          <div className="ds-hint" role="status">{notice ?? ""}</div>
          {compareNotes(data).map((note) => <Alert key={note} tone="warn" role="note">{note}</Alert>)}
          {alignmentError && <Alert tone="warn" role="alert">{alignmentError}</Alert>}
          {data.versions.length === 0 ? <p className="ds-hint">这首歌还没有版本</p> : <>
            {data.versions.length === 1 && <p className="ds-hint">只有一个版本，暂无另一版可对比</p>}
            <CompareSide side="A" data={data} versionId={picked[0]} onVersion={(id) => pick(0, id)} {...side(0)} />
            {data.versions.length > 1 && <CompareSide side="B" data={data} versionId={picked[1]} onVersion={(id) => pick(1, id)} {...side(1)} />}
          </>}
        </>}
      </div>
    </DrawerSection>
  );
}

type Playback = { key: string; text: string; ok: boolean; time: number };

export interface CompareSideProps {
  side: "A" | "B"; data: CompareData; versionId: string | null; onVersion: (versionId: string) => void;
  /** The Song's working version and this side's 「设为工作版」 control; without them (older Runtime) the side only compares. */
  workingId?: string | null; control?: WorkingControl; onSetWorking?: (versionId: string) => void;
  alignment?: PipelineLyricsAlignmentReview | null;
}
export function CompareSide({ side, data, versionId, onVersion, workingId = null, control = { show: false }, onSetWorking, alignment = null }: CompareSideProps): JSX.Element {
  const version = data.versions.find((item) => item.version_id === versionId) ?? null;
  const choices = version ? audioChoices(version) : [];
  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const audio = choices.find((choice) => choice.key === choiceKey) ?? choices[0] ?? null;
  // The player is keyed by the exact version and bytes: switching either mounts a new element, so the old source never keeps playing.
  const mediaKey = version && audio ? `${version.version_id}\u0000${audio.material_id}\u0000${audio.sha256}` : "";
  const [playback, setPlayback] = useState<Playback | null>(null);
  const live = playback?.key === mediaKey ? playback : null;
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const element = audioRef.current;
    return () => element?.pause();
  }, [mediaKey]);
  const timed = version && audio && alignment?.run_key === `align:${data.song.song_id}:${version.version_id}` ? timedLines(alignment, audio, version.lyrics) : new Map<string, TimedLine>();
  const seek = (seconds: number) => {
    const element = audioRef.current;
    if (!element) return;
    element.currentTime = seconds;
    void element.play().catch(() => undefined);
  };

  return (
    <div className="mp-compare-side" role="group" aria-label={`对比版本 ${side}`}>
      <Field label={`版本 ${side}`}>
        <Select value={versionId ?? ""} onValueChange={(event) => onVersion(event)}>
          {versionId === null && <option value="">请选择版本</option>}
          {data.versions.map((item) => <option key={item.version_id} value={item.version_id}>{versionLabel(item, data, workingId)}</option>)}
        </Select>
      </Field>
      {version && control.show && (
        <div className="mp-inline">
          {control.current
            ? <StatusChip tone="done">当前工作版</StatusChip>
            : <Button size="sm" disabled={control.disabled} aria-label={`把 v${version.version} 设为工作版`}
              aria-describedby={control.hint ? `mp-working-hint-${side}` : undefined} onClick={() => onSetWorking?.(version.version_id)}>设为工作版</Button>}
          {control.hint && <span id={`mp-working-hint-${side}`} className="ds-hint">{control.hint}</span>}
        </div>
      )}
      {version && (choices.length === 0
        ? <Alert tone="warn" role="note">这个版本没有登记原音、生成音或母带素材，不能试听</Alert>
        : <>
          {choices.length > 1 ? (
            <Field label="音频">
              <Select value={audio!.key} onValueChange={(event) => setChoiceKey(event)}>
                {choices.map((choice) => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
              </Select>
            </Field>
          ) : <div className="ds-hint">{audio!.label}</div>}
          <AudioPlayer
            key={mediaKey}
            ref={audioRef}
            className="mp-audio"
            preload="metadata"
            aria-label={`版本 ${side} 试听：v${version.version} ${audio!.label}`}
            src={materialDownloadUrl(audio!.material_id)}
            onLoadedMetadata={(event) => {
              const duration = event.currentTarget.duration;
              setPlayback({ key: mediaKey, ok: true, time: event.currentTarget.currentTime, text: Number.isFinite(duration) && duration > 0 ? `可播放，时长 ${formatClock(duration)}` : "可播放，时长未知" });
            }}
            onError={(event) => setPlayback({ key: mediaKey, ok: false, time: 0, text: `不可播放：${mediaErrorText(event.currentTarget.error?.code)}` })}
            onTimeUpdate={(event) => { const time = event.currentTarget.currentTime; setPlayback((previous) => previous?.key === mediaKey ? { ...previous, time } : previous); }}
          />
          <div className="mp-inline ds-hint" role="status">
            <span>{live ? live.text : "正在加载，尚未确认可播放"}</span>
            <span className="ds-mono" title={audio!.sha256}>SHA {audio!.sha256.slice(0, 12)}</span>
            {live?.ok && <a href={materialDownloadUrl(audio!.material_id)} download>下载这个音频</a>}
          </div>
        </>)}
      {version && <VersionLyrics version={version} timed={timed} active={live?.ok ? activeLine(timed, live.time) : null} onSeek={seek} />}
    </div>
  );
}

function VersionLyrics({ version, timed, active, onSeek }: { version: SongVersion; timed: Map<string, TimedLine>; active: string | null; onSeek: (seconds: number) => void }): JSX.Element {
  const lyrics = version.lyrics;
  if (!lyrics) return <p className="ds-hint">{version.brief.kind === "instrumental" ? "纯音乐，没有歌词" : "这个版本没有登记歌词文档"}</p>;
  const lines = lyrics.sections.reduce((sum, section) => sum + section.lines.length, 0);
  return (
    <details className="mp-fold">
      <summary>v{version.version} 歌词（{lines} 行）</summary>
      <p className="ds-hint">{timed.size ? `${timed.size} 句有这段音频的自动时间轴时间，点时间跳到该句；其余句没有时间信息` : "这段音频没有逐句时间信息，歌词不随播放定位"}</p>
      {lyrics.sections.map((section) => (
        <div key={section.section_id}>
          <div className="ds-label">{section.label}</div>
          <ul className="mp-lines">
            {section.lines.map((line) => {
              const window = timed.get(line.line_id), on = active === line.line_id;
              return (
                <li key={line.line_id} aria-current={on ? "true" : undefined}>
                  {window ? <span className="mp-inline">{[window, ...(window.occurrences ?? [])].map((at, index) => <Button key={index} size="sm" className="mp-time-link" aria-label={`跳到 ${formatClock(at.start)} 播放这一句`} onClick={() => onSeek(at.start)}>{formatClock(at.start)}</Button>)}</span> : <span aria-hidden="true" />}
                  <span>{line.text}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </details>
  );
}
