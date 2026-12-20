/** Accept only messages from the mounted same-origin music document. */
export function isMusicFrameMessage(event: Pick<MessageEvent, 'origin' | 'source' | 'data'>, source: Window | null | undefined, origin: string, type: string): boolean {
  return source != null && event.origin === origin && event.source === source && event.data?.type === type;
}
