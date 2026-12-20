import React, { useCallback, useEffect, useRef, useState } from "react";
import { Slider } from "@base-ui/react/slider";
import { Pause, Play, Volume2, VolumeX, Maximize2 } from "lucide-react";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";

type MediaProps<T extends HTMLMediaElement> = Omit<React.MediaHTMLAttributes<T>, "controls"> & { wrapperClassName?: string };
export type AudioPlayerProps = MediaProps<HTMLAudioElement>;
export type VideoPlayerProps = Omit<React.VideoHTMLAttributes<HTMLVideoElement>, "controls"> & { wrapperClassName?: string };
export function mediaTime(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function usePlayer<T extends HTMLMediaElement>(props: MediaProps<T>, forwarded: React.ForwardedRef<T>) {
  const element = useRef<T | null>(null);
  const [playing, setPlaying] = useState(false), [position, setPosition] = useState(0), [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1), [muted, setMuted] = useState(Boolean(props.muted)), [error, setError] = useState<string | null>(null);
  const ref = useCallback((node: T | null) => {
    if (!node) element.current?.pause();
    element.current = node;
    if (typeof forwarded === "function") forwarded(node); else if (forwarded) forwarded.current = node;
  }, [forwarded]);
  useEffect(() => { setPosition(0); setDuration(0); setPlaying(false); setError(null); }, [props.src]);
  const sync = () => {
    const media = element.current;
    if (!media) return;
    setPosition(media.currentTime || 0); setDuration(Number.isFinite(media.duration) ? media.duration : 0);
    setPlaying(!media.paused && !media.ended); setVolume(media.volume); setMuted(media.muted);
  };
  const events = {
    onLoadedMetadata: (event: React.SyntheticEvent<T>) => { sync(); props.onLoadedMetadata?.(event); },
    onDurationChange: (event: React.SyntheticEvent<T>) => { sync(); props.onDurationChange?.(event); },
    onTimeUpdate: (event: React.SyntheticEvent<T>) => { sync(); props.onTimeUpdate?.(event); },
    onPlay: (event: React.SyntheticEvent<T>) => { sync(); setError(null); props.onPlay?.(event); },
    onPause: (event: React.SyntheticEvent<T>) => { sync(); props.onPause?.(event); },
    onEnded: (event: React.SyntheticEvent<T>) => { sync(); props.onEnded?.(event); },
    onVolumeChange: (event: React.SyntheticEvent<T>) => { sync(); props.onVolumeChange?.(event); },
    onError: (event: React.SyntheticEvent<T>) => { setError("媒体加载失败，请重试或检查素材。"); props.onError?.(event); },
  };
  const toggle = async () => {
    const media = element.current;
    if (!media) return;
    if (!media.paused) { media.pause(); return; }
    for (const other of document.querySelectorAll<HTMLMediaElement>("audio,video")) if (other !== media) other.pause();
    try { await media.play(); } catch (cause) { setError(`无法播放：${cause instanceof Error ? cause.message : String(cause)}`); }
  };
  // Seek and volume also update the shown value at once: media events arrive later, and a key pressed before them would start from the stale value and be dropped.
  return { element, ref, events, playing, position, duration, volume, muted, error, toggle,
    seek: (value: number) => { if (element.current && duration > 0) { const next = Math.min(duration, Math.max(0, value)); element.current.currentTime = next; setPosition(next); } },
    changeVolume: (value: number) => { if (element.current) { element.current.volume = value; element.current.muted = value === 0; setVolume(value); setMuted(value === 0); } },
    toggleMute: () => { if (element.current) element.current.muted = !element.current.muted; },
    fullscreen: async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await element.current?.parentElement?.requestFullscreen(); } catch { setError("浏览器未允许全屏，请在当前页播放。"); } },
  };
}

type PlayerState = Pick<ReturnType<typeof usePlayer>, "element" | "playing" | "position" | "duration" | "volume" | "muted" | "error" | "toggle" | "seek" | "changeVolume" | "toggleMute" | "fullscreen">;
function PlayerControls({ player, video }: { player: PlayerState; video?: boolean }): JSX.Element {
  return <>
    <div className="ds-player-controls">
      <Button variant="ivory" size="sm" aria-label={player.playing ? "暂停" : "播放"} onClick={() => void player.toggle()}>{player.playing ? <Pause size={16} /> : <Play size={16} />}{player.playing ? "暂停" : "播放"}</Button>
      <span className="ds-player-time">{mediaTime(player.position)} / {mediaTime(player.duration)}</span>
      <Slider.Root className="ds-player-seek" value={Math.min(player.position, player.duration || 0)} min={0} max={player.duration || 1} step={0.1} disabled={!player.duration} onValueChange={player.seek}>
        <Slider.Control className="ds-slider-control"><Slider.Track className="ds-slider-track"><Slider.Indicator className="ds-slider-fill" /><Slider.Thumb aria-label="播放进度" aria-valuetext={`${mediaTime(player.position)}，共 ${mediaTime(player.duration)}`} className="ds-slider-thumb" /></Slider.Track></Slider.Control>
      </Slider.Root>
      <Button variant="quiet" size="sm" aria-label={player.muted ? "取消静音" : "静音"} aria-pressed={player.muted} onClick={player.toggleMute}>{player.muted ? <VolumeX size={16} /> : <Volume2 size={16} />}</Button>
      <Slider.Root className="ds-player-volume" value={player.muted ? 0 : player.volume} min={0} max={1} step={0.05} onValueChange={player.changeVolume}>
        <Slider.Control className="ds-slider-control"><Slider.Track className="ds-slider-track"><Slider.Indicator className="ds-slider-fill" /><Slider.Thumb aria-label="音量" className="ds-slider-thumb" /></Slider.Track></Slider.Control>
      </Slider.Root>
      {video && <Button variant="quiet" size="sm" aria-label="全屏播放" onClick={() => void player.fullscreen()}><Maximize2 size={16} /></Button>}
    </div>
    {player.error && <p role="alert" className="ds-player-error">{player.error}</p>}
  </>;
}

/** The forwarded ref and callbacks always belong to the real audio element, including listening evidence events. */
export const AudioPlayer = React.forwardRef<HTMLAudioElement, AudioPlayerProps>(function AudioPlayer({ wrapperClassName, preload = "none", ...props }, ref) {
  const player = usePlayer(props, ref);
  return <div className={cx("ds-media-player nodrag nopan", "is-audio", wrapperClassName)} role="group" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} aria-label={props["aria-label"] ?? "音频播放器"}>
    <audio {...props} {...player.events} ref={player.ref} preload={preload} controls={false} hidden />
    <PlayerControls player={player} />
  </div>;
});

export const VideoPlayer = React.forwardRef<HTMLVideoElement, VideoPlayerProps>(function VideoPlayer({ wrapperClassName, preload = "none", className, ...props }, ref) {
  const player = usePlayer(props, ref);
  return <div className={cx("ds-media-player nodrag nopan", "is-video", wrapperClassName)} role="group" onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} aria-label={props["aria-label"] ?? "视频播放器"}>
    <video {...props} {...player.events} ref={player.ref} className={cx("ds-player-video", className)} preload={preload} controls={false} playsInline />
    <PlayerControls player={player} video />
  </div>;
});
