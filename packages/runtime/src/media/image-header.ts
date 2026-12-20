import { open, type FileHandle } from 'node:fs/promises';

/**
 * Pixel size of a PNG, JPEG or WebP read from the file header alone: asynchronous, no child process, never the whole file (a few hundred bytes for PNG
 * and WebP; a JPEG walks its marker segments, so a large EXIF/ICC block costs a few small reads). Returns null for anything else (the caller decides
 * whether another probe may try). This is a display measurement: it does not validate the image.
 */
export type ImageSize = { width: number; height: number; format: 'png' | 'jpeg' | 'webp' };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Start-of-frame markers that carry the size (every SOFn except DHT 0xC4, JPG 0xC8 and DAC 0xCC). */
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const MAX_JPEG_SEGMENTS = 256;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
}

export function parsePngHeader(head: Buffer): ImageSize | null {
  if (head.length < 24 || !head.subarray(0, 8).equals(PNG_SIGNATURE) || head.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
  return positive(width) && positive(height) ? { width, height, format: 'png' } : null;
}

export function parseWebpHeader(head: Buffer): ImageSize | null {
  if (head.length < 30 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = head.toString('latin1', 12, 16);
  let width = 0, height = 0;
  if (chunk === 'VP8X') { width = 1 + head.readUIntLE(24, 3); height = 1 + head.readUIntLE(27, 3); }
  else if (chunk === 'VP8L') {
    if (head[20] !== 0x2f) return null;
    const bits = head.readUInt32LE(21);
    width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff);
  } else if (chunk === 'VP8 ') {
    if (head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return null;
    width = head.readUInt16LE(26) & 0x3fff; height = head.readUInt16LE(28) & 0x3fff;
  } else return null;
  return positive(width) && positive(height) ? { width, height, format: 'webp' } : null;
}

/** EXIF orientation 5..8 means the stored rows are the displayed columns: viewers show the image with width and height swapped. */
function exifOrientation(segment: Buffer): number | null {
  if (segment.length < 14 || segment.toString('latin1', 0, 4) !== 'Exif') return null;
  const tiff = segment.subarray(6), little = tiff.toString('latin1', 0, 2) === 'II';
  if (!little && tiff.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (at: number) => at + 2 <= tiff.length ? (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)) : null;
  const u32 = (at: number) => at + 4 <= tiff.length ? (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)) : null;
  const ifd = u32(4), count = ifd === null ? null : u16(ifd);
  if (ifd === null || count === null) return null;
  for (let index = 0; index < Math.min(count, 64); index++) {
    const entry = ifd + 2 + index * 12;
    if (u16(entry) === 0x0112) return u16(entry + 8);
  }
  return null;
}

async function parseJpeg(file: FileHandle, head: Buffer): Promise<ImageSize | null> {
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let position = 2, orientation: number | null = null;
  for (let segments = 0; segments < MAX_JPEG_SEGMENTS; segments++) {
    const marker = await readAt(file, position, 4);
    if (marker.length < 4 || marker[0] !== 0xff) return null;
    const code = marker[1]!;
    // Fill bytes (0xFF 0xFF ...) before a marker.
    if (code === 0xff) { position += 1; continue; }
    // Markers without a length: TEM, RSTn, SOI.
    if (code === 0x01 || (code >= 0xd0 && code <= 0xd8)) { position += 2; continue; }
    if (code === 0xd9 || code === 0xda) return null;
    const length = marker.readUInt16BE(2);
    if (length < 2) return null;
    if (SOF_MARKERS.has(code)) {
      const frame = await readAt(file, position + 4, 5);
      if (frame.length < 5) return null;
      const height = frame.readUInt16BE(1), width = frame.readUInt16BE(3);
      if (!positive(width) || !positive(height)) return null;
      return orientation !== null && orientation >= 5 && orientation <= 8 ? { width: height, height: width, format: 'jpeg' } : { width, height, format: 'jpeg' };
    }
    if (code === 0xe1 && orientation === null) orientation = exifOrientation(await readAt(file, position + 4, Math.min(length - 2, 4096)));
    position += 2 + length;
  }
  return null;
}

/** Reads only the header; resolves null when the file is not a PNG, JPEG or WebP whose size can be read. Rejects only on I/O errors (missing file, permissions). */
export async function readImageSize(path: string): Promise<ImageSize | null> {
  const file = await open(path, 'r');
  try {
    const head = await readAt(file, 0, 32);
    return parsePngHeader(head) ?? parseWebpHeader(head) ?? await parseJpeg(file, head);
  } finally { await file.close(); }
}
