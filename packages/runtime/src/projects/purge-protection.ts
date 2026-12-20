import type { ProjectPurgeReason } from "@acp/contract";
import type { Store } from "../db.ts";
import { readReleaseRecords } from "../music/music-release-status.ts";
import type { ReferenceIndex } from "./purge-references.ts";

/**
 * Released-work protection of the recycle bin (docs/product-spec.md 7.5: 已发行作品的素材永不自动清理). A project is protected (never removed automatically,
 * the manual removal is refused) when a song of it, or the song an MV project belongs to, is released by any signal:
 *  - a release authorization of the song (or of the project), an imported release package of the song (or from the project), a release choice of the song,
 *    a platform MV draft of the song;
 *  - the release records of the release folder (ACP_RELEASES_DIR, read with music-release-status.ts readReleaseRecords): the ledger lists the song, a
 *    package folder's manifest binds it, or the ledger observed a publication state;
 *  - an MV project linked to such a song (mv_runs / mv_sample_proposals / mv_clip_sets.mv_project_id, mv_sample_approvals / song_mv_confirmations.project_id);
 *  - a project whose own rows name one of the release slugs (the reference sweep reads them; this is how the MV and timing-fix projects made before the MV
 *    tables existed are found), or whose name contains the title of a released song.
 * Release records that cannot be read protect every project (fail closed), with that reason.
 */

export interface ReleaseFacts {
  read_at: number;
  /** Why the release records could not be read (every project is then protected), or null. */
  unreadable: string | null;
  /** Released song -> the signals that say so. */
  songs: Map<string, Set<string>>;
  /** Project -> signals recorded on the project itself -> the songs behind them. */
  projects: Map<string, Map<string, Set<string>>>;
  /** Project -> its songs. */
  songs_of: Map<string, string[]>;
  /** MV project -> the songs it belongs to. */
  mv_songs_of: Map<string, Set<string>>;
  /** Release slugs (package folders, ledger rows, authorizations) and the song each belongs to (null when unknown). */
  slugs: Map<string, string | null>;
  /** Titles of released songs (2 characters or more) -> song. */
  titles: Map<string, string>;
}

const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => { let set = map.get(key); if (!set) map.set(key, set = new Set()); set.add(value); };
const addProject = (facts: ReleaseFacts, project: string, signal: string, song: string) => { let signals = facts.projects.get(project); if (!signals) facts.projects.set(project, signals = new Map()); add(signals, signal, song); };
const title = (brief: string | null | undefined): string | null => { try { const value = JSON.parse(String(brief)).title; return typeof value === "string" && value.trim() ? value.trim() : null; } catch { return null; } };

/** Everything the protection check reads, once per plan list or purge batch. */
export function readReleaseFacts(store: Store, releasesDir: string | null | undefined, now = Date.now()): ReleaseFacts {
  const db = store.db, has = (table: string) => store.hasTable(table);
  const facts: ReleaseFacts = { read_at: now, unreadable: null, songs: new Map(), projects: new Map(), songs_of: new Map(), mv_songs_of: new Map(), slugs: new Map(), titles: new Map() };
  const rows = <T>(sql: string): T[] => db.prepare(sql).all() as T[];
  if (has("song_release_authorizations")) for (const row of rows<{ song_id: string; project_id: string; release_slug: string }>("SELECT song_id, project_id, release_slug FROM song_release_authorizations")) {
    add(facts.songs, row.song_id, "发行授权"); addProject(facts, row.project_id, "发行授权", row.song_id);
    if (row.release_slug && !facts.slugs.has(row.release_slug)) facts.slugs.set(row.release_slug, row.song_id);
  }
  if (has("song_version_imports")) for (const row of rows<{ song_id: string; source_project_id: string }>("SELECT song_id, source_project_id FROM song_version_imports")) {
    add(facts.songs, row.song_id, "导入的发行包"); addProject(facts, row.source_project_id, "导入的发行包", row.song_id);
  }
  if (has("song_release_choices")) for (const row of rows<{ song_id: string; project_id: string }>("SELECT song_id, project_id FROM song_release_choices")) {
    add(facts.songs, row.song_id, "发行选择"); addProject(facts, row.project_id, "发行选择", row.song_id);
  }
  if (has("mv_drafts")) for (const row of rows<{ song_id: string }>("SELECT song_id FROM mv_drafts")) add(facts.songs, row.song_id, "MV 平台草稿");
  const records = readReleaseRecords(releasesDir);
  if (records.state === "unreadable") facts.unreadable = records.reason;
  if (records.state === "ok") {
    for (const work of records.works) {
      const label = work.source === "ledger" ? "发行台账" : work.source === "package" ? `发行包 ${work.slug}` : `平台发行记录 ${work.slug}`;
      if (work.song_id) add(facts.songs, work.song_id, work.states.length ? `${label}（${work.states.join("、")}）` : label);
      if (work.slug && (!facts.slugs.has(work.slug) || facts.slugs.get(work.slug) === null)) facts.slugs.set(work.slug, work.song_id);
    }
    for (const song of records.observed_songs) add(facts.songs, song.song_id, `发行台账（${song.state}）`);
    // A package folder without a manifest is matched to its song through the slug of an authorization or of the ledger.
    for (const work of records.works) if (!work.song_id && work.slug && facts.slugs.get(work.slug)) add(facts.songs, facts.slugs.get(work.slug)!, `平台发行记录 ${work.slug}`);
  }
  if (has("songs")) for (const row of rows<{ song_id: string; project_id: string; brief_json: string }>("SELECT song_id, project_id, brief_json FROM songs")) {
    const list = facts.songs_of.get(row.project_id) ?? []; list.push(row.song_id); facts.songs_of.set(row.project_id, list);
    const name = title(row.brief_json);
    if (name && name.length >= 2 && facts.songs.has(row.song_id)) facts.titles.set(name, row.song_id);
  }
  if (records.state === "ok") for (const work of records.works) if (work.title && work.title.length >= 2 && work.song_id && !facts.titles.has(work.title)) facts.titles.set(work.title, work.song_id);
  for (const [table, column] of [["mv_runs", "mv_project_id"], ["mv_sample_proposals", "mv_project_id"], ["mv_clip_sets", "mv_project_id"], ["mv_sample_approvals", "project_id"], ["song_mv_confirmations", "project_id"]] as const)
    if (has(table)) for (const row of rows<{ song_id: string; project: string | null }>(`SELECT song_id, ${column} AS project FROM ${table} WHERE ${column} IS NOT NULL`)) add(facts.mv_songs_of, row.project, row.song_id);
  return facts;
}

/** The released_work reason of a project (null = not protected); the message lists every signal that matched. */
/** `structuredOnly`: a removal of the project already started (its documents may be gone), so only the release records decide; the text signals are
 * guesses that can appear later (a new release whose title the project name happens to contain) and must not freeze a half-removed project. */
export function releasedWorkReason(facts: ReleaseFacts, project: { project_id: string; name: string }, index: ReferenceIndex | null, structuredOnly = false): ProjectPurgeReason | null {
  const signals: string[] = [], evidence: string[] = [];
  const note = (signal: string, id?: string) => { if (!signals.includes(signal)) signals.push(signal); if (id && !evidence.includes(id)) evidence.push(id); };
  if (facts.unreadable) note(`发行记录无法读取（${facts.unreadable}），按受保护处理`);
  for (const [signal, songs] of facts.projects.get(project.project_id) ?? []) { note(`项目的${signal}`); for (const song of songs) note(`项目的${signal}`, song); }
  for (const song of facts.songs_of.get(project.project_id) ?? []) for (const signal of facts.songs.get(song) ?? []) note(`歌曲${signal}`, song);
  for (const song of facts.mv_songs_of.get(project.project_id) ?? []) for (const signal of facts.songs.get(song) ?? []) note(`MV 所属歌曲的${signal}`, song);
  // The text signals find the projects nothing structured links to a release (MV and timing-fix projects made before the MV tables existed).
  if (!signals.length && index && !structuredOnly) for (const [slug] of facts.slugs) {
    const tables = index.slug_mentions.get(slug)?.get(project.project_id);
    if (tables?.size) note(`项目记录提到发行包 ${slug}（${[...tables].sort().slice(0, 4).join("、")}）`, slug);
  }
  if (!signals.length && !structuredOnly) for (const [name, song] of facts.titles) if (project.name.includes(name)) note(`项目名含已发行歌曲「${name}」`, song);
  if (!signals.length) return null;
  return { code: "released_work", message: `项目里有已发行的作品（${signals.slice(0, 8).join("；")}${signals.length > 8 ? ` 等 ${signals.length} 项` : ""}）；已发行作品的素材永不自动清理，也不能手动彻底删除`,
    count: signals.length, evidence: evidence.slice(0, 10) };
}
