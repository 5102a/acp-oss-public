import type { DatabaseSync } from "node:sqlite";

/**
 * The reference sweep of the permanent project delete (docs/product-spec.md 7.5): one pass over every row of every table that finds every material id a
 * retained record names, so the purge never erases a material (row or bytes) something that stays still points at.
 *
 * Nothing is hand-listed: every TEXT value of every row is read and the material ids in it are taken out with MATERIAL_TOKEN (exact ids, see below). Who
 * names an id decides whether the mention keeps the material:
 *  - a document row (DOCUMENT_TABLES: canvas, workflow, graph, agent session, binding rows keyed by project_id) is erased with its project, so its mentions
 *    keep a material only while that project is not the one being purged (`documents`: id -> the projects whose documents name it);
 *  - a row that describes one material (materials_v2 itself, material_lineages and production_materials, keyed by material_id) is erased with that material,
 *    so its mentions keep a material only while the describing material stays (`edges`: owner material -> ids; followed from kept materials only, so an
 *    unreferenced chain or cycle stays removable);
 *  - every other row is a retained record (execution history, provider receipts, song versions, release choices, SOP state, the paid ledger ...): its
 *    mentions always keep the material (`global`).
 * Exclusions, each a table that is not a record of the work: SQLite's own tables, schema_migrations, runtime_host_leases (the host lease), project_purge_runs
 * (the purge's own bookkeeping; it never holds a material id), image_refinements (a log of the 超分 / 生成 2K requests made from an image: its source and output ids
 * must never keep either image alive, so the purge erases a refinement with its erased source and clears the output of an erased output, see retention.ts)
 * and virtual tables with their shadow tables (full-text indexes; none exist today).
 * Foreign keys to materials_v2 count as well, matched on the exact column value, so an id in any format is kept by a foreign key.
 *
 * Exact ids: every material id in use has the form matv2_<uuid> (store.ts mints them; the production copy has no other prefix). A token is `matv2_` followed by
 * the longest run of id characters [A-Za-z0-9_-], so `matv2_a` is never found inside `matv2_ab` or `matv2_a_cover`; membership is tested on the whole token.
 * A material whose own id is not such a token cannot be matched in text and is always kept (isSweepableMaterialId).
 *
 * The pass reads tables in rowid order in short slices (a few thousand rows or a few MB of text) and yields to the event loop between slices with setImmediate;
 * every slice is its own statement, so no read transaction stays open across a yield.
 */

export const MATERIAL_TOKEN = /matv2_[A-Za-z0-9_-]+/g;
const SWEEPABLE_ID = /^matv2_[A-Za-z0-9_-]+$/;
/** true when the id can be found in text by the sweep; any other material is kept. */
export const isSweepableMaterialId = (id: string): boolean => SWEEPABLE_ID.test(id);

/** Canvas, workflow and graph documents erased with the project (rows keyed by project_id). Execution history and the paid ledger are not in this list. */
export const DOCUMENT_TABLES = [
  "canvas_documents", "workflow_documents", "workflow_document_revisions", "graph_patch_audit", "graph_revisions", "compiled_snapshots", "project_graphs",
  "agent_sessions", "material_bindings",
] as const;
/** Rows that describe one material and are erased with it (keyed by material_id). */
export const MATERIAL_ROW_TABLES = ["materials_v2", "material_lineages", "production_materials", "material_media_info"] as const;
/** Not records of the work: never swept (see the module comment). */
export const SWEEP_EXCLUDED_TABLES = ["schema_migrations", "runtime_host_leases", "project_purge_runs", "image_refinements", "image_refinement_aliases"] as const;

export interface SweepStats {
  tables: number; rows: number; text_bytes: number; slices: number;
  /** The longest synchronous stretch of the sweep between two yields, in ms. */
  longest_slice_ms: number;
  wall_ms: number;
}

export interface ReferenceIndex {
  built_at: number;
  /** The release slugs that were searched for (sorted). */
  slugs: string[];
  /** Material ids named by a retained record. */
  global: Set<string>;
  /** Material id -> the projects whose erasable documents name it. */
  documents: Map<string, Set<string>>;
  /** Owner material -> the material ids its own rows name. */
  edges: Map<string, Set<string>>;
  /** Material id -> the owner materials whose rows name it. */
  reverse: Map<string, Set<string>>;
  /** Release slug -> project -> tables of that project's own rows (rows with project_id / mv_project_id) that name the slug. */
  slug_mentions: Map<string, Map<string, Set<string>>>;
  stats: SweepStats;
}

export interface SweepOptions {
  /** Release slugs to look for in each project's own rows (released-work protection). */
  slugs?: readonly string[];
  /** Rows per slice (default 2000) and text bytes per slice (default 4 MB) before the sweep yields. */
  sliceRows?: number;
  sliceBytes?: number;
  /** Called once per sweep (tests count sweeps). */
  onSweep?: () => void;
  /** Called at every yield; tests use it to interleave writes. */
  onYield?: () => void | Promise<void>;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const yieldNow = () => new Promise<void>(done => setImmediate(done));
const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => { let set = map.get(key); if (!set) map.set(key, set = new Set()); set.add(value); };
const ALNUM = /[A-Za-z0-9]/;

/** The slugs a sweep looks for: distinct, 3 characters or longer, sorted (shorter ones would match ordinary words). */
export const normalizeSlugs = (slugs: Iterable<string>): string[] => [...new Set(slugs)].filter(slug => slug.length >= 3).sort();

/** Whether `text` names `slug` as a whole word (the characters around it are not letters or digits). */
export function mentionsSlug(text: string, slug: string): boolean {
  for (let at = text.indexOf(slug); at >= 0; at = text.indexOf(slug, at + 1)) {
    const before = at > 0 ? text[at - 1]! : "", after = text[at + slug.length] ?? "";
    if (!ALNUM.test(before) && !ALNUM.test(after)) return true;
  }
  return false;
}

type TableShape = { name: string; columns: string[]; fk: Set<string>; owner: "document" | "material" | "global"; projectColumns: string[]; rowid: boolean };

function tableShapes(db: DatabaseSync): TableShape[] {
  const master = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table'").all() as Array<{ name: string; sql: string | null }>;
  const virtual = master.filter(row => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? "")).map(row => row.name);
  const documents = new Set<string>(DOCUMENT_TABLES), materials = new Set<string>(MATERIAL_ROW_TABLES), excluded = new Set<string>(SWEEP_EXCLUDED_TABLES);
  const shapes: TableShape[] = [];
  for (const { name, sql } of master) {
    if (name.startsWith("sqlite_") || excluded.has(name) || virtual.includes(name) || virtual.some(table => name.startsWith(`${table}_`))) continue;
    const columns = (db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string }>).map(column => column.name);
    const fk = new Set((db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{ table: string; from: string }>).filter(key => key.table === "materials_v2").map(key => key.from));
    const owner = documents.has(name) && columns.includes("project_id") ? "document" : materials.has(name) && columns.includes("material_id") ? "material" : "global";
    shapes.push({ name, columns, fk, owner, projectColumns: columns.filter(column => column === "project_id" || column === "mv_project_id"), rowid: !/WITHOUT\s+ROWID/i.test(sql ?? "") });
  }
  return shapes.sort((a, b) => a.name.localeCompare(b.name));
}

/** The one pass over the database (see the module comment). */
export async function buildReferenceIndex(db: DatabaseSync, options: SweepOptions = {}): Promise<ReferenceIndex> {
  options.onSweep?.();
  const started = performance.now(), sliceRows = options.sliceRows ?? 2000, sliceBytes = options.sliceBytes ?? 4_000_000;
  const slugs = normalizeSlugs(options.slugs ?? []);
  const index: ReferenceIndex = { built_at: Date.now(), slugs, global: new Set(), documents: new Map(), edges: new Map(), reverse: new Map(), slug_mentions: new Map(),
    stats: { tables: 0, rows: 0, text_bytes: 0, slices: 0, longest_slice_ms: 0, wall_ms: 0 } };
  let sliceStart = performance.now();
  const pause = async () => {
    index.stats.longest_slice_ms = Math.max(index.stats.longest_slice_ms, performance.now() - sliceStart);
    index.stats.slices++;
    await yieldNow();
    await options.onYield?.();
    sliceStart = performance.now();
  };
  for (const shape of tableShapes(db)) {
    index.stats.tables++;
    const select = `SELECT ${shape.rowid ? "_rowid_ AS \"__acp_rowid\", " : ""}${shape.columns.map(quote).join(", ")} FROM ${quote(shape.name)}`;
    const statement = shape.rowid ? db.prepare(`${select} WHERE _rowid_ > ? ORDER BY _rowid_`) : db.prepare(select);
    let last: number | bigint = Number.MIN_SAFE_INTEGER, done = false;
    while (!done) {
      let rows = 0, bytes = 0;
      done = true;
      const iterator = (shape.rowid ? statement.iterate(last) : statement.iterate()) as IterableIterator<Record<string, unknown>>;
      for (const row of iterator) {
        rows++;
        const sink = (id: string) => {
          if (shape.owner === "global") index.global.add(id);
          else if (shape.owner === "document") { const project = row.project_id; if (typeof project === "string") add(index.documents, id, project); else index.global.add(id); }
          else {
            const owner = row.material_id;
            if (typeof owner !== "string") index.global.add(id);
            else if (owner !== id) { add(index.edges, owner, id); add(index.reverse, id, owner); }
          }
        };
        const projects = slugs.length ? shape.projectColumns.map(column => row[column]).filter((value): value is string => typeof value === "string") : [];
        for (const column of shape.columns) {
          const value = row[column];
          if (typeof value !== "string") continue;
          bytes += value.length;
          if (shape.fk.has(column) && value) sink(value);
          if (value.includes("matv2_")) for (const match of value.matchAll(MATERIAL_TOKEN)) sink(match[0]);
          if (projects.length) for (const slug of slugs) if (value.includes(slug) && mentionsSlug(value, slug)) {
            let byProject = index.slug_mentions.get(slug);
            if (!byProject) index.slug_mentions.set(slug, byProject = new Map());
            for (const project of projects) add(byProject, project, shape.name);
          }
        }
        if (shape.rowid) last = row.__acp_rowid as number | bigint;
        if (shape.rowid && (rows >= sliceRows || bytes >= sliceBytes)) { done = false; break; }
      }
      index.stats.rows += rows; index.stats.text_bytes += bytes;
      await pause();
    }
  }
  index.stats.wall_ms = Math.round(performance.now() - started);
  index.stats.longest_slice_ms = Math.round(index.stats.longest_slice_ms * 10) / 10;
  return index;
}

/** Mentions found in the project's own document rows that are still there (a document table whose rows could not be erased): they keep their materials. */
export function documentMentions(db: DatabaseSync, projectId: string, tables: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const table of tables) {
    const columns = (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string }>).map(column => column.name);
    for (const row of db.prepare(`SELECT * FROM ${quote(table)} WHERE project_id=?`).iterate(projectId) as IterableIterator<Record<string, unknown>>)
      for (const column of columns) {
        const value = row[column];
        if (typeof value === "string" && value.includes("matv2_")) for (const match of value.matchAll(MATERIAL_TOKEN)) found.add(match[0]);
      }
  }
  return found;
}

export type PurgeCandidate = { material_id: string; retention_class: string; size_bytes: number; storage_object_id: string };

/**
 * Which materials of the project stay when it is purged. `candidates` are the project's own materials_v2 rows. A candidate stays when it is durable, when its id
 * cannot be swept, when a retained record names it, when another project's documents name it, when a row of a material outside the candidates names it, or
 * (followed to a fixed point) when a candidate that stays names it. `alsoRetained`: extra ids that count as named by a retained record.
 */
export function keptMaterials(index: ReferenceIndex, projectId: string, candidates: readonly PurgeCandidate[], alsoRetained: ReadonlySet<string> = new Set()): Set<string> {
  const byId = new Map(candidates.map(candidate => [candidate.material_id, candidate]));
  const kept = new Set<string>();
  for (const [id, candidate] of byId) {
    const docs = index.documents.get(id), owners = index.reverse.get(id);
    if (candidate.retention_class === "durable" || !isSweepableMaterialId(id) || index.global.has(id) || alsoRetained.has(id)
      || (docs && [...docs].some(project => project !== projectId)) || (owners && [...owners].some(owner => !byId.has(owner)))) kept.add(id);
  }
  const queue = [...kept];
  while (queue.length) {
    for (const id of index.edges.get(queue.pop()!) ?? []) if (byId.has(id) && !kept.has(id)) { kept.add(id); queue.push(id); }
  }
  return kept;
}

/**
 * The order in which removable materials are erased: a material another removable material still names goes after it, so a crash between two batches leaves
 * as few rows as possible pointing at an erased material (members of a cycle go last, together).
 */
export function erasureOrder(index: ReferenceIndex, removable: readonly string[]): string[] {
  const set = new Set(removable), named = new Map<string, number>();
  for (const id of removable) named.set(id, 0);
  for (const owner of removable) for (const id of index.edges.get(owner) ?? []) if (set.has(id) && id !== owner) named.set(id, named.get(id)! + 1);
  const ready = removable.filter(id => named.get(id) === 0), out: string[] = [], seen = new Set<string>();
  while (ready.length) {
    const id = ready.shift()!;
    if (seen.has(id)) continue;
    seen.add(id); out.push(id);
    for (const next of index.edges.get(id) ?? []) if (set.has(next) && next !== id && !seen.has(next)) { const left = named.get(next)! - 1; named.set(next, left); if (left === 0) ready.push(next); }
  }
  for (const id of removable) if (!seen.has(id)) out.push(id);
  return out;
}

/** After a purge: the project's documents and the erased materials' own rows are gone, so their mentions no longer keep anything. `retained`: the ids named by
 * the project's document rows that could not be erased (kept tables); those rows stay, so their mentions keep the material like any retained record. */
export function forgetPurged(index: ReferenceIndex, projectId: string, erased: Iterable<string>, retained: ReadonlySet<string> = new Set()): void {
  for (const [id, projects] of index.documents) {
    if (!projects.has(projectId)) continue;
    if (retained.has(id)) index.global.add(id);
    projects.delete(projectId); if (!projects.size) index.documents.delete(id);
  }
  for (const owner of erased) {
    for (const id of index.edges.get(owner) ?? []) { const owners = index.reverse.get(id); owners?.delete(owner); if (owners && !owners.size) index.reverse.delete(id); }
    index.edges.delete(owner);
  }
}
