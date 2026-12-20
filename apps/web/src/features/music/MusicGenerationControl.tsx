import { musicSummary } from "./music-settings.ts";

/** The music mode of a material-audio node: a historical YuE2 song or MuLaCover remix, shown read-only (both routes are deleted). */
export function MusicGenerationControl({ values }: { values: Record<string, unknown> }): JSX.Element {
  return <p className="nop-music-notice">{musicSummary(values)}：保留原参数与结果，不能再编辑或运行；新歌曲请前往<a href="/music">音乐工作区</a>。</p>;
}
