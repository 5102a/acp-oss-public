import { SongPronunciationCheck } from "@acp/contract";
import type { RuntimeService } from "../store.ts";

/** Which audio the engine hears. "mix" = the version's own full mix (the evidence chain of the strong-source proof and of finalization stays exactly that audio). */
export const PRONUNCIATION_CHECK_AUDIO = "mix" as const;

export type PronunciationCheckRow = { song_id: string; version_id: string; project_id: string; state: "running" | "done" | "failed"; attempt: number; engine: string | null; audio_kind: "vocals" | "mix" | null;
  match_rate: number | null; verdict: "pass" | "failed" | "inconclusive" | null; weak_lines_json: string; report_material_id: string | null; report_sha256: string | null;
  started_at: string; finished_at: string | null; duration_ms: number | null; error_json: string | null; kind?: 'pronunciation' | 'instrumental' };

export function pronunciationCheckFromRow(row: PronunciationCheckRow): SongPronunciationCheck {
  const finished = row.finished_at, error = row.error_json ? JSON.parse(row.error_json) : null;
  return SongPronunciationCheck.parse({
    ...(row.kind === 'instrumental' ? { kind: row.kind } : {}),
    song_id: row.song_id, version_id: row.version_id, state: row.state, engine: row.engine, audio: row.audio_kind, match_rate: row.match_rate, verdict: row.verdict,
    weak_lines: JSON.parse(row.weak_lines_json), report: row.report_material_id && row.report_sha256 ? { material_id: row.report_material_id, sha256: row.report_sha256 } : null,
    started_at: row.started_at, finished_at: finished, duration_ms: row.duration_ms, error: error ? { code: String(error.code ?? "INTERNAL_ERROR"), message: String(error.message ?? "本机发音检查失败"), fix: String(error.fix ?? "重新 POST 发音检查（免费）。") } : null,
  });
}
/** The stored check of one version, or null (also before migration 0051). */
export function readPronunciationCheck(runtime: RuntimeService, songId: string, versionId: string): SongPronunciationCheck | null {
  const db = runtime.getStore().db;
  if (!runtime.getStore().hasTable('song_pronunciation_checks')) return null;
  const row = db.prepare("SELECT * FROM song_pronunciation_checks WHERE song_id=? AND version_id=?").get(songId, versionId) as PronunciationCheckRow | undefined;
  return row ? pronunciationCheckFromRow(row) : null;
}
