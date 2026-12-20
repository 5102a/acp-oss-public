/// <reference types="vite/client" />

const SAFE_ID = /^[a-z0-9_-]{1,64}$/i;

/**
 * The public snapshot ships no third-party instrument photography or audio samples.
 * Return a small, deterministic, neutral artwork placeholder derived from the id.
 */
export function instrumentImage(id: string): string {
  if (!SAFE_ID.test(id)) throw new Error('Invalid instrument id');
  const label = encodeURIComponent(id.replace(/_/g, ' '));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 640" role="img" aria-label="${label}">` +
    `<rect width="640" height="640" rx="48" fill="#f1f3f5"/>` +
    `<circle cx="320" cy="280" r="150" fill="#dbe4ea"/>` +
    `<path d="M190 390c70-110 190-110 260 0" fill="none" stroke="#7a8d99" stroke-width="18" stroke-linecap="round"/>` +
    `<text x="320" y="560" text-anchor="middle" font-family="system-ui,sans-serif" font-size="30" fill="#42525c">${label}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** No audio samples are distributed in the public snapshot; callers surface this message in the audition UI. */
export function instrumentSampleUrl(_id: string, _pitch: number): string {
  throw new Error('The public snapshot does not distribute instrument audio samples.');
}

export const INSTRUMENT_CREDITS_URL =
  'data:text/plain;charset=utf-8,' +
  encodeURIComponent('The public snapshot uses neutral generated artwork. Third-party instrument images and audio samples are not distributed.');
