import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CreateSongReleaseAuthorizationInput, MUSIC_PIPELINE_RUN_KEY_PREFIX, MusicReleaseSlug, PlatformError, SONG_RELEASE_AUTHORIZATION_ACTOR,
  SongReleaseAuthorization, type Song,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { SongService } from "./song-service.ts";

type Row = { authorization_id: string; song_id: string; version_id: string; project_id: string; release_slug: string; release_run_key: string;
  manifest_sha256: string; candidate_material_id: string; candidate_sha256: string; actor_json: string; created_at: string };
/** The release_preflight run fields an authorization depends on (music_pipeline_runs row or the pipeline's parsed run). */
export type ReleaseRunLike = { run_key: string; version_id: string | null; summary: Record<string, unknown>; updated_at: string };
/** The release package one release_preflight run checked: the slug of its run key, summary.manifest_sha256 and summary.release_ready. */
export type ReleasePackage = { run_key: string; release_slug: string | null; manifest_sha256: string | null; version_id: string | null; release_ready: boolean | null; updated_at: string };

const SHA = /^[a-f0-9]{64}$/;
const MANIFEST_FILES = [["metadata", "release_manifest.json"], ["manifest.json"]] as const;

export function releasePackageOf(run: ReleaseRunLike | null): ReleasePackage | null {
  if (!run || !run.run_key.startsWith(MUSIC_PIPELINE_RUN_KEY_PREFIX.release_preflight)) return null;
  const slug = run.run_key.slice(MUSIC_PIPELINE_RUN_KEY_PREFIX.release_preflight.length), manifest = run.summary.manifest_sha256;
  return { run_key: run.run_key, release_slug: MusicReleaseSlug.safeParse(slug).success ? slug : null,
    manifest_sha256: typeof manifest === "string" && SHA.test(manifest) ? manifest : null, version_id: run.version_id,
    release_ready: typeof run.summary.release_ready === "boolean" ? run.summary.release_ready : null, updated_at: run.updated_at };
}

/**
 * Why the song's current release package cannot be authorized yet (null = it can): a human finalization, the latest release precheck passed for that
 * finalized version after the finalization, and the precheck recorded the manifest bytes it checked. Shared by the POST and the pipeline page view.
 */
export function releaseAuthorizationBlocker(song: Song, pkg: ReleasePackage | null): string | null {
  const fin = song.finalization;
  if (!fin || !song.finalized_version_id || fin.version_id !== song.finalized_version_id) return "这首歌还没有定稿：先试听后「确认定稿」";
  if (fin.kind !== "human") return "当前定稿不是你在页面上的真人定稿";
  if (!pkg) return "还没有发行预检结果：先打包发行素材并运行发行预检";
  if (pkg.release_ready !== true) return pkg.release_ready === false ? "发行预检未通过" : "发行预检尚未得出结论";
  if (pkg.version_id !== song.finalized_version_id) return "发行预检针对的不是当前定稿版本：对当前定稿重新打包并预检";
  if (!(Date.parse(pkg.updated_at) >= Date.parse(fin.accepted_at))) return "发行预检早于当前定稿：对当前定稿重新打包并预检";
  if (!pkg.release_slug) return "发行预检的发行目录名不符合要求（字母、数字、下划线、连字符，最长 92 个字符）";
  if (!pkg.manifest_sha256) return "发行预检记录没有发行包清单 SHA（旧版 CLI 推送）：重新运行发行预检";
  return null;
}

const corrupt = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "发行授权记录只追加不改写；从备份恢复原表行。", 409); };
const refuse = (message: string, fix: string): never => { throw new PlatformError("TASK_NOT_RUNNABLE", message, fix, 409); };

/**
 * Append-only release authorizations (migration 0046): the user's 「授权发行」 click on the song pipeline page. Same trust model as
 * SongHumanAcceptanceService: the page button is the only intended caller (agents never call the POST; nothing here verifies identity), the actor is
 * fixed and written server-side, and the body carries only the release package the user saw. Never changes the song, the version or the release files.
 */
export class SongReleaseAuthorizationService {
  constructor(private readonly runtime: RuntimeService, private readonly options: { releasesDir?: string | null } = {}) {}

  private get db() { return this.runtime.getStore().db; }
  hasTable(): boolean { return this.runtime.getStore().hasTable('song_release_authorizations'); }
  private ready(): void {
    if (!this.hasTable()) throw new PlatformError("ADAPTER_UNAVAILABLE", "发行授权持久层未迁移", "应用版本化迁移 0046 后使用授权发行接口。", 503);
  }
  private assertActive(projectId: string): void {
    if (this.runtime.getProject(projectId).status !== "active") refuse("歌曲所属项目不是活动状态", "恢复项目后再授权发行。");
  }
  /** The song's latest release_preflight run (the precheck the page shows). */
  latestReleaseRun(songId: string): ReleaseRunLike | null {
    const row = this.db.prepare("SELECT run_key,version_id,summary_json,updated_at FROM music_pipeline_runs WHERE song_id=? AND kind='release_preflight' ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get(songId) as { run_key: string; version_id: string | null; summary_json: string; updated_at: string } | undefined;
    if (!row) return null;
    let summary: Record<string, unknown> = {};
    try { const parsed = JSON.parse(row.summary_json); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summary = parsed; } catch { /* unreadable summary: no package */ }
    return { run_key: row.run_key, version_id: row.version_id, summary, updated_at: row.updated_at };
  }
  /** When a releases directory is configured, the package's manifest must still be the bytes the precheck checked, bound to this song and version. */
  private checkManifestFile(slug: string, sha: string, songId: string, versionId: string): void {
    const dir = this.options.releasesDir !== undefined ? this.options.releasesDir : process.env.ACP_RELEASES_DIR;
    if (!dir) return;
    const path = MANIFEST_FILES.map(parts => join(dir, slug, ...parts)).find(candidate => existsSync(candidate));
    if (!path) refuse(`找不到发行包清单：${slug}`, "重新打包发行素材并运行发行预检后再授权。");
    const bytes = readFileSync(path!);
    if (createHash("sha256").update(bytes).digest("hex") !== sha) refuse("发行包清单在预检之后已改变", "重新运行发行预检，刷新页面后再授权。");
    let binding: { song_id?: unknown; version_id?: unknown } | undefined;
    try { binding = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")).acp_binding; } catch { binding = undefined; }
    if (binding?.song_id !== songId || binding?.version_id !== versionId) refuse("发行包清单绑定的不是这首歌的当前定稿版本", "对当前定稿重新打包发行素材并预检。");
  }

  create(songId: string, versionId: string, raw: unknown): SongReleaseAuthorization {
    this.ready();
    const parsed = CreateSongReleaseAuthorizationInput.safeParse(raw);
    if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      "请求体只允许 release_slug 与 manifest_sha256（页面上看到的发行包）。", 400);
    const input = parsed.data, songs = new SongService(this.runtime), song = songs.get(songId);
    songs.getVersion(songId, versionId);
    this.assertActive(song.project_id);
    if (song.finalized_version_id !== versionId) refuse("该版本不是这首歌当前的定稿版本", "只能授权发行当前定稿版本；先在页面「确认定稿」。");
    const pkg = releasePackageOf(this.latestReleaseRun(songId)), blocker = releaseAuthorizationBlocker(song, pkg);
    if (blocker) refuse(blocker, "发行预检通过后，刷新页面再点「授权发行」。");
    if (pkg!.release_slug !== input.release_slug || pkg!.manifest_sha256 !== input.manifest_sha256)
      throw new PlatformError("GRAPH_CONFLICT", "页面上的发行包已不是最新一次预检通过的发行包", "刷新页面，确认最新的发行包后再授权。", 409);
    this.checkManifestFile(input.release_slug, input.manifest_sha256, songId, versionId);
    const candidate = song.finalization!.candidate;
    return this.runtime.getStore().transaction(() => {
      this.assertActive(song.project_id);
      const existing = this.db.prepare("SELECT * FROM song_release_authorizations WHERE song_id=? AND version_id=? AND release_slug=? AND manifest_sha256=?")
        .get(songId, versionId, input.release_slug, input.manifest_sha256) as Row | undefined;
      // A repeated click on the same package returns the first record (append-only, one row per package bytes).
      if (existing) return this.record(existing);
      const record = SongReleaseAuthorization.parse({
        authorization_id: `songrauth_${randomUUID()}`, song_id: songId, version_id: versionId, project_id: song.project_id,
        release_slug: input.release_slug, release_run_key: pkg!.run_key, manifest_sha256: input.manifest_sha256,
        candidate: { material_id: candidate.material_id, sha256: candidate.sha256 }, actor: { ...SONG_RELEASE_AUTHORIZATION_ACTOR }, created_at: new Date().toISOString(),
      });
      this.db.prepare(`INSERT INTO song_release_authorizations (authorization_id,song_id,version_id,project_id,release_slug,release_run_key,manifest_sha256,
        candidate_material_id,candidate_sha256,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(record.authorization_id, songId, versionId, record.project_id, record.release_slug, record.release_run_key, record.manifest_sha256,
          record.candidate.material_id, record.candidate.sha256, JSON.stringify(record.actor), record.created_at);
      return record;
    });
  }

  /** GET by song: every authorization of the song, oldest first. */
  list(songId: string): SongReleaseAuthorization[] {
    this.ready();
    new SongService(this.runtime).get(songId);
    return this.rows(songId);
  }
  /** Display callers: [] while the table is not migrated. */
  listForSong(songId: string): SongReleaseAuthorization[] { return this.hasTable() ? this.rows(songId) : []; }
  private rows(songId: string): SongReleaseAuthorization[] {
    return (this.db.prepare("SELECT * FROM song_release_authorizations WHERE song_id=? ORDER BY created_at, rowid").all(songId) as Row[]).map(row => this.record(row));
  }
  private record(row: Row): SongReleaseAuthorization {
    try {
      return SongReleaseAuthorization.parse({ authorization_id: row.authorization_id, song_id: row.song_id, version_id: row.version_id, project_id: row.project_id,
        release_slug: row.release_slug, release_run_key: row.release_run_key, manifest_sha256: row.manifest_sha256,
        candidate: { material_id: row.candidate_material_id, sha256: row.candidate_sha256 }, actor: JSON.parse(row.actor_json), created_at: row.created_at });
    } catch { return corrupt("发行授权表行已损坏"); }
  }
}
