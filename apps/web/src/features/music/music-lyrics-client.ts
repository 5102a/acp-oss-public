import { HttpCreativePlatformApi } from "@acp/sdk/client";
import type { GraphJob, MaterialDescriptor } from "@acp/contract";
import type { LyricsFidelityResult, SongMaterialIdentity, SongVersion } from "@acp/contract/music";
import { MusicSongClient } from "./music-song-client.ts";

export function versionFinalAudio(version: SongVersion) {
  return version.assets.find((asset) => asset.role === "master") ?? version.assets.find((asset) => asset.role === "audio" && asset.label !== "original_audio") ?? version.assets.find((asset) => asset.role === "audio");
}

/** Reports supplied here come only from the sealed Runtime lyricsReports/checkLyrics endpoints. */
export function candidateLyricsReport(version: SongVersion, reports: readonly LyricsFidelityResult[]): LyricsFidelityResult | undefined {
  const candidate = versionFinalAudio(version);
  if (!candidate) return;
  return reports.filter(({ report }) => report.song_id === version.song_id && report.version_id === version.version_id && report.version_sha256 === version.content_sha256 && report.audio.material_id === candidate.material_id && report.audio.sha256 === candidate.sha256).at(-1);
}
/** Optional evidence only; undefined is neither a pass nor a finalization blocker. Runtime checks real human acceptance. */
export function lyricsPassReference(version: SongVersion, reports: readonly LyricsFidelityResult[]): SongMaterialIdentity | undefined {
  const latest = candidateLyricsReport(version, reports);
  return latest?.report.verdict === "pass" ? latest.report_material : undefined;
}

export function resolveLyricsMusicJob(version: SongVersion, audio: MaterialDescriptor, jobs: readonly GraphJob[]): GraphJob {
  const asset = version.assets.find((item) => item.role === "audio" && item.label !== "original_audio");
  const run = audio.metadata_json.node_run_id;
  if (!asset || asset.material_id !== audio.material_id || asset.sha256 !== audio.sha256 || audio.project_id !== version.project_id || typeof run !== "string" || !run) throw new Error("没有匹配本版本音频的真实执行来源，无法检查歌词");
  const owned = jobs.filter((job) => job.project_id === version.project_id && job.status === "succeeded" && job.run_ids.includes(run) && job.outputs.audio === audio.material_id);
  if (owned.length !== 1) throw new Error("没有唯一匹配本版本音频的成功音乐任务，无法检查歌词");
  return owned[0]!;
}

/** A click may run real speech recognition; mounting and report reads never run inference. */
export class MusicLyricsClient {
  private readonly runtime: HttpCreativePlatformApi;
  private readonly songs: MusicSongClient;
  constructor(base = "/api", transport: typeof fetch = fetch) {
    this.runtime = new HttpCreativePlatformApi({ baseUrl: base, fetch: transport });
    this.songs = new MusicSongClient(base, transport);
  }
  async check(version: SongVersion): Promise<LyricsFidelityResult> {
    const asset = version.assets.find((item) => item.role === "audio" && item.label !== "original_audio");
    if (!asset || !version.lyrics) throw new Error("规划版本或没有冻结歌词的版本不能检查演唱歌词");
    const [audio, jobs] = await Promise.all([this.runtime.getMaterialV2(asset.material_id), this.runtime.listProjectGraphJobs(version.project_id)]);
    const job = resolveLyricsMusicJob(version, audio, jobs);
    const registered = (await this.runtime.listMaterialsV2(version.project_id, "structured-data")).filter((material) => material.mime_type === "application/json" && material.project_id === version.project_id && material.metadata_json.source_material_id === audio.material_id && typeof material.metadata_json.transcription_id === "string");
    let evidence: SongMaterialIdentity | undefined;
    for (const material of registered.slice().reverse()) {
      const transcript = await this.runtime.getSpeechTranscription(version.project_id, String(material.metadata_json.transcription_id));
      if (transcript.source_material_id === audio.material_id && transcript.project_id === version.project_id && transcript.result.source_sha256 === audio.sha256 && transcript.outputs.transcript_material_id === material.material_id) {
        evidence = { material_id: material.material_id, sha256: material.sha256 }; break;
      }
    }
    if (!evidence) {
      const transcript = await this.runtime.transcribeSpeech(version.project_id, {
        source_material_id: audio.material_id, request_id: `lyrics-check-${version.version_id}`,
        options: { language: "Auto", context: "", hotwords: "", generate_srt: false, allow_partial: false },
      });
      if (transcript.project_id !== version.project_id || transcript.source_material_id !== audio.material_id || transcript.result.source_sha256 !== audio.sha256) throw new Error("真实转写回执与当前音频不匹配");
      const material = await this.runtime.getMaterialV2(transcript.outputs.transcript_material_id);
      if (material.project_id !== version.project_id || material.metadata_json.source_material_id !== audio.material_id || material.metadata_json.transcription_id !== transcript.transcription_id) throw new Error("真实转写素材缺少同音频回执身份");
      evidence = { material_id: material.material_id, sha256: material.sha256 };
    }
    const result = await this.songs.checkLyrics(version.song_id, version.version_id, { job_id: job.job_id, evidence_refs: [evidence] });
    if (result.report.song_id !== version.song_id || result.report.version_id !== version.version_id || result.report.version_sha256 !== version.content_sha256 || result.report.job_id !== job.job_id || result.report.audio.material_id !== audio.material_id || result.report.audio.sha256 !== audio.sha256) throw new Error("歌词规则报告与当前版本及候选音频不匹配");
    return result;
  }
}
