import { runTool } from '../features/video/media/mv-verify.ts';

/**
 * C05 — secure FFmpeg / ffprobe execution.
 *
 * Commands are built ONLY from a typed request turned into an argument array.
 * We use spawn with an argv array and NEVER shell:true; user text is passed as a
 * single argv element (no shell metacharacter expansion). ffprobe output is
 * parsed as JSON.
 */

/** Run ffmpeg; throws non-zero exit with the tail of stderr. */
export async function ffmpeg(args: string[], opts: { timeoutMs?: number } = {}): Promise<void> {
  await runTool('ffmpeg', ["-y", "-hide_banner", "-nostdin", ...args], opts);
}

export interface ProbeVideo {
  kind: "video" | "audio" | "other";
  duration_sec: number | null;
  playable: boolean;
  width: number | null;
  height: number | null;
  fps: number | null;
  sample_rate_hz: number | null;
  channels: number | null;
  codec: string | null;
}

export async function ffprobe(path: string, options: { timeoutMs?: number; lowPriority?: boolean } = {}): Promise<ProbeVideo> {
  const r = await runTool('ffprobe', ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], options);
  const data = JSON.parse(r.stdout) as {
    format?: { duration?: string; format_name?: string };
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; sample_rate?: string; channels?: number; avg_frame_rate?: string }[];
  };
  const duration = data.format?.duration ? Number(data.format.duration) : null;
  const v = data.streams?.find((s) => s.codec_type === "video");
  const a = data.streams?.find((s) => s.codec_type === "audio");
  const fps = v?.avg_frame_rate ? parseRate(v.avg_frame_rate) : null;
  return {
    kind: v ? "video" : a ? "audio" : "other",
    duration_sec: duration,
    playable: (duration != null && duration > 0 && (!!v || !!a)) || !!v,
    width: v?.width ?? null,
    height: v?.height ?? null,
    fps,
    sample_rate_hz: a?.sample_rate ? Number(a.sample_rate) : null,
    channels: a?.channels ?? null,
    codec: v?.codec_name ?? a?.codec_name ?? null,
  };
}

function parseRate(ratio: string): number | null {
  const parts = ratio.split("/").map(Number);
  const n = parts[0];
  const d = parts[1];
  if (n == null || !d) return null;
  return n / d;
}
