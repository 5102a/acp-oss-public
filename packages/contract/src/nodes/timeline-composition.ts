/** Output-frame layout shared by the editor and FFmpeg renderer; no browser or schema dependencies. */
export type VideoOverlay = { x: number; y: number; width: number; height: number };
export type VideoSpan = { id: string; frames: number; transition_frames?: number; at_seconds?: number; overlay?: VideoOverlay };
export function videoPlacements(spans: VideoSpan[], fps: number): Array<VideoSpan & { start: number; end: number }> {
  let end = 0;
  return spans.map(span => {
    const start = span.overlay ? Math.round((span.at_seconds ?? 0) * fps) : end - (span.transition_frames ?? 0);
    if (!span.overlay) end = start + span.frames;
    return { ...span, start, end: start + span.frames };
  });
}
export function compositionIssue(spans: VideoSpan[], fps: number): string | null {
  const base = spans.filter(span => !span.overlay), placements = videoPlacements(spans, fps);
  if (!base.length) return '时间线至少需要一段主画面，画中画不能单独成片';
  for (const [index, span] of base.entries()) {
    const overlap = span.transition_frames ?? 0, next = base[index + 1]?.transition_frames ?? 0;
    if ((overlap > 0 && (index === 0 || overlap >= base[index - 1]!.frames)) || (overlap + next > 0 && overlap + next >= span.frames))
      return '交叠叠化须短于相邻片段，且同一片段的两侧交叠不能相遇';
  }
  const end = Math.max(...placements.filter(span => !span.overlay).map(span => span.end));
  if (placements.some(span => span.overlay && (span.start >= end || span.end > end))) return '画中画须完整放在主画面时长内';
  return null;
}
/** yuv420p uses even pixels; CSS uses these same rounded output coordinates. */
export function overlayPixels(rect: VideoOverlay, width: number, height: number): VideoOverlay {
  const even = (value: number) => Math.round(value / 2) * 2;
  const w = Math.max(2, Math.min(width, even(rect.width * width))), h = Math.max(2, Math.min(height, even(rect.height * height)));
  return { x: Math.max(0, Math.min(width - w, even(rect.x * width))), y: Math.max(0, Math.min(height - h, even(rect.y * height))), width: w, height: h };
}
export function dissolveOpacity(start: number, frames: number, frame: number): number {
  return frames ? Math.max(0, Math.min(1, (frame - start) / frames)) : 1;
}

export function parseTimelineSrt(value: string): Array<{ start: number; end: number; text: string }> {
  const matches = [...value.replace(/^\uFEFF/, '').replace(/\r\n?/g, "\n").matchAll(/(?:^|\n)(?:\d+\n)?(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})\n([\s\S]*?)(?=\n\n|$)/g)];
  const seconds = (raw: string) => {
    const [h, m, rest] = raw.split(":");
    return Number(h) * 3600 + Number(m) * 60 + Number(rest?.replace(",", "."));
  };
  return matches.map((match) => ({ start: seconds(match[1]!), end: seconds(match[2]!), text: match[3]!.trim() })).filter((cue) => cue.end > cue.start && cue.text);
}
