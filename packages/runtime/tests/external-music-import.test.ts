import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ExternalLyricParseError,
  ExternalMusicImportInput,
  MVAnySourceLock,
  MVExternalSourceLock,
  MVSourceLock,
  checkExternalMusicLipSyncCompatibility,
  exportJsonSchema,
  formatCuesToSrt,
  parseExternalSrtCues,
  parseLrcCues,
  validateExternalLyricContent,
} from "@acp/contract";
import { parseSrt } from "../src/features/video/media/mv-subtitles.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

test("external finished-song import accepts single-track audio with ambient/none lip-sync and exports JSON schema", () => {
  const parsed = ExternalMusicImportInput.parse({
    title: "Night Rain Demo",
    artist: "Open Creator",
    audio: {
      local_path: "inputs/night-rain.wav",
      sha256: SHA_A,
      format: "wav",
      sample_rate_hz: 48000,
      channels: 2,
      duration_ms: 180000,
      samples: 180000 * 48,
    },
    lyrics: { format: "none" },
    aspect_ratio: "9:16",
    lip_sync_mode: "ambient",
  });
  assert.equal(parsed.schema, "mv-external-music-import-v1");
  assert.equal(parsed.audio.stems_mode, "single_master");
  assert.equal(parsed.lip_sync_mode, "ambient");
  assert.deepEqual(checkExternalMusicLipSyncCompatibility({ lip_sync_mode: "none" }), { ok: true });
  assert.deepEqual(checkExternalMusicLipSyncCompatibility({ lip_sync_mode: "ambient" }), { ok: true });
  assert.equal(checkExternalMusicLipSyncCompatibility({ lip_sync_mode: "sing", has_vocal_stem: false }).ok, false);
  assert.deepEqual(checkExternalMusicLipSyncCompatibility({ lip_sync_mode: "sing", has_vocal_stem: true }), { ok: true });

  const importSchema = exportJsonSchema(ExternalMusicImportInput, { name: "ExternalMusicImportInput" });
  assert.equal(importSchema.$ref, "#/definitions/ExternalMusicImportInput");
  const lockSchema = exportJsonSchema(MVExternalSourceLock, { name: "MVExternalSourceLock" });
  assert.equal(lockSchema.$ref, "#/definitions/MVExternalSourceLock");
});

test("external music import rejects inconsistent audio samples, mismatched lyric SHA, and cue overflow", () => {
  assert.throws(() =>
    ExternalMusicImportInput.parse({
      title: "Bad Samples",
      audio: { local_path: "song.wav", sha256: SHA_A, format: "wav", sample_rate_hz: 48000, channels: 2, duration_ms: 10000, samples: 12345 },
    }),
  );

  assert.throws(() =>
    ExternalMusicImportInput.parse({
      title: "Bad Hash",
      audio: { material_id: "mat_1", sha256: SHA_A, format: "mp3", sample_rate_hz: 44100, channels: 2, duration_ms: 60000 },
      lyrics: { format: "lrc", content: "[00:01.00]hello", aligned_audio_sha256: SHA_B },
    }),
  );

  assert.throws(() =>
    ExternalMusicImportInput.parse({
      title: "Cue Overflow",
      audio: { material_id: "mat_1", sha256: SHA_A, format: "mp3", sample_rate_hz: 48000, channels: 2, duration_ms: 5000 },
      lyrics: { format: "timeline_json", cues: [{ index: 1, start_ms: 1000, end_ms: 6000, text: "too long" }] },
    }),
  );

  assert.throws(() =>
    ExternalMusicImportInput.parse({
      title: "Missing Location",
      audio: { sha256: SHA_A, format: "wav", sample_rate_hz: 48000, channels: 2, duration_ms: 5000 },
    }),
  );
});

test("MVExternalSourceLock coexists with legacy 3-stem MVSourceLock via MVAnySourceLock", () => {
  const legacy = {
    schema: "mv-source-lock-v1",
    locked_at: "2026-12-29T12:00:00Z",
    song_id: "song_internal",
    slug: "demo-song",
    title: "Internal Song",
    version_id: "ver_1",
    selected_version_id: "ver_1",
    human_finalized: true,
    master: { material_id: "m1", sha256: SHA_A, samples: 480000 },
    vocal: { material_id: "v1", sha256: SHA_B, samples: 480000 },
    instrumental: { material_id: "i1", sha256: SHA_C, samples: 480000 },
    srt: { sha256: SHA_A, aligned_master_sha256: SHA_A },
    release_manifest_sha256: null,
  };
  assert.equal(MVSourceLock.parse(legacy).schema, "mv-source-lock-v1");
  assert.equal(MVAnySourceLock.parse(legacy).schema, "mv-source-lock-v1");

  const external = {
    schema: "mv-external-source-lock-v1",
    source_kind: "external_finished_song",
    locked_at: "2026-12-29T12:00:00Z",
    song_id: "ext_001",
    title: "External Song",
    human_finalized: false,
    lip_sync_mode: "ambient",
    master: { material_id: "mat_ext", sha256: SHA_A, format: "wav", sample_rate_hz: 48000, channels: 2, duration_ms: 10000, samples: 480000 },
    vocal: null,
    instrumental: null,
    lyrics: { format: "lrc", sha256: SHA_B, aligned_master_sha256: SHA_A, cue_count: 3 },
  };
  assert.equal(MVExternalSourceLock.parse(external).vocal, null);
  assert.equal(MVAnySourceLock.parse(external).schema, "mv-external-source-lock-v1");

  // External lock with mismatched aligned_master_sha256 must fail.
  assert.throws(() =>
    MVExternalSourceLock.parse({
      ...external,
      lyrics: { format: "srt", sha256: SHA_B, aligned_master_sha256: SHA_C, cue_count: 1 },
    }),
  );
});

test("parseLrcCues handles BOM, metadata, offset, multi-timestamps, bilingual duplicates, and converts cleanly to mv-subtitles SRT", () => {
  const lrc = [
    "\uFEFF[ar:Open Artist]",
    "[ti:City Lights]",
    "[offset:500]",
    "[00:01.00][00:08.50]Chorus line",
    "[00:04.25]Verse line",
    "[00:04.25]Translated line",
    "[00:11.00]",
  ].join("\r\n");

  const cues = parseLrcCues(lrc, { duration_ms: 12000 });
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], { index: 1, start_ms: 1500, end_ms: 4750, text: "Chorus line", format: "lrc" });
  assert.deepEqual(cues[1], { index: 2, start_ms: 4750, end_ms: 9000, text: "Verse line / Translated line", format: "lrc" });
  assert.deepEqual(cues[2], { index: 3, start_ms: 9000, end_ms: 12000, text: "Chorus line", format: "lrc" });

  // Converted SRT must pass the existing mv-subtitles.ts strict parser.
  const srt = formatCuesToSrt(cues);
  const subtitleCues = parseSrt(srt);
  assert.equal(subtitleCues.length, 3);
  assert.equal(subtitleCues[0]!.start_sample, 1500 * 48);
  assert.equal(subtitleCues[2]!.end_sample, 12000 * 48);

  assert.throws(() => parseLrcCues("line without timestamp"), (err: unknown) => err instanceof ExternalLyricParseError && err.code === "bad_lrc");
});

test("parseExternalSrtCues and validateExternalLyricContent enforce order, overlap, and duration limits", () => {
  const srt = "1\n00:00:01,000 --> 00:00:03,000\nHello\nworld\n\n2\n00:00:03,000 --> 00:00:05,500\nSecond line\n";
  const parsed = parseExternalSrtCues(srt);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.text, "Hello world");
  assert.equal(parsed[1]!.end_ms, 5500);

  const ok = validateExternalLyricContent({ format: "srt", content: srt, duration_ms: 5500 });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.ok(ok.srt_text);
    assert.equal(parseSrt(ok.srt_text).length, 2);
  }

  const overflow = validateExternalLyricContent({ format: "srt", content: srt, duration_ms: 4000 });
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.equal(overflow.code, "duration_overflow");

  const overlap = "1\n00:00:01,000 --> 00:00:04,000\nFirst\n\n2\n00:00:03,500 --> 00:00:05,000\nSecond\n";
  assert.throws(() => parseExternalSrtCues(overlap), (err: unknown) => err instanceof ExternalLyricParseError && err.code === "bad_srt");

  const none = validateExternalLyricContent({ format: "none" });
  assert.deepEqual(none, { ok: true, cues: [], srt_text: null });
});
