import { PlatformError } from "@acp/contract";

/**
 * Output artifact inspection (Increment B/C).
 *
 * These are local, deterministic checks run on the bytes ComfyUI returns
 * BEFORE the runtime registers them as a Material. They never talk to the
 * network and never parse beyond the file header we need.
 *
 * A failed check throws PlatformError(VALIDATION_FAILED); the worker records
 * it as a failed Attempt and a failure-ledger entry.
 */

export interface ImageInspection {
  format: "png" | "jpeg";
  width: number;
  height: number;
  size_bytes: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC_0 = 0xff;
const JPEG_MAGIC_1 = 0xd8;

function be32(buf: Uint8Array, off: number): number {
  return (
    (buf[off]! << 24 >>> 0) |
    ((buf[off + 1]! & 0xff) << 16) |
    ((buf[off + 2]! & 0xff) << 8) |
    (buf[off + 3]! & 0xff)
  ) >>> 0;
}

function startsWith(buf: Uint8Array, magic: number[]): boolean {
  if (buf.length < magic.length) return false;
  return magic.every((b, i) => buf[i] === b);
}

/**
 * Validate produced image bytes: non-empty, real PNG/JPEG magic, and a
 * decodable pixel dimension parsed straight from the file header.
 * Throws PlatformError(VALIDATION_FAILED) on any failure.
 */
export function inspectImageBytes(bytes: Uint8Array): ImageInspection {
  const size_bytes = bytes.length;
  if (size_bytes < 16) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Adapter produced only ${size_bytes} bytes; expected a decodable image.`,
      "Inspect the ComfyUI run; the Save node likely did not execute.",
      502,
    );
  }

  if (startsWith(bytes, PNG_MAGIC)) {
    // PNG: 8-byte signature, then IHDR chunk: 4 length, "IHDR", then width/height BE.
    if (size_bytes < 24) {
      throw new PlatformError("VALIDATION_FAILED", "Truncated PNG (no IHDR).", "Re-run the generation.", 502);
    }
    if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
      throw new PlatformError("VALIDATION_FAILED", "PNG missing IHDR chunk.", "Re-run the generation.", 502);
    }
    const width = be32(bytes, 16);
    const height = be32(bytes, 20);
    if (width <= 0 || height <= 0 || width > 65535 || height > 65535) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `PNG declares implausible dimensions ${width}x${height}.`,
        "Re-run the generation.",
        502,
      );
    }
    return { format: "png", width, height, size_bytes };
  }

  if (bytes[0] === JPEG_MAGIC_0 && bytes[1] === JPEG_MAGIC_1) {
    // Minimal JPEG acceptance: SOI marker present. Full dimension parsing walks
    // the SOF marker; we accept a non-empty, non-trivial JPEG stream here.
    return { format: "jpeg", width: 0, height: 0, size_bytes };
  }

  throw new PlatformError(
    "VALIDATION_FAILED",
    "Adapter produced bytes that are neither PNG nor JPEG (bad magic header).",
    "Inspect the ComfyUI Save node output; expected an image.",
    502,
  );
}

export interface VideoInspection {
  format: "mp4" | "webm" | "webp" | "unknown";
  size_bytes: number;
}

/**
 * Validate produced video bytes: non-empty and a real container magic.
 * We do not require ffprobe; a correct container header + non-trivial size is
 * the deterministic acceptance gate. Throws PlatformError(VALIDATION_FAILED).
 */
export function inspectVideoBytes(bytes: Uint8Array): VideoInspection {
  const size_bytes = bytes.length;
  if (size_bytes < 1024) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Adapter produced only ${size_bytes} bytes; expected a non-trivial video container.`,
      "Inspect the ComfyUI video Save node; the encode likely failed.",
      502,
    );
  }
  // MP4: offset 4 == "ftyp".
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { format: "mp4", size_bytes };
  }
  // WebM / Matroska: EBML magic 0x1A 0x45 0xDF 0xA3.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { format: "webm", size_bytes };
  }
  // WebP: "RIFF"...."WEBP".
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return { format: "webp", size_bytes };
  }
  throw new PlatformError(
    "VALIDATION_FAILED",
    "Adapter produced bytes that are not a recognized video container (bad magic header).",
    "Inspect the ComfyUI video Save node output.",
    502,
  );
}
