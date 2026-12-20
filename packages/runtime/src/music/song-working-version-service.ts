import { PlatformError, SetSongWorkingVersionInput, SongWorkingVersion, type GraphNode, type SongVersion } from '@acp/contract';
import type { RuntimeService } from '../store.ts';
import type { GraphService } from '../graph-service.ts';
import { SongService } from './song-service.ts';

/** The project-graph marker that holds every Song's working version of the project, like the image and video workspace markers. */
export const SONG_WORKING_MARKER = 'music_workspace';
export const SONG_WORKING_KIND = 'music-working-v1';
const NOTE = '设置歌曲工作版；不改变选版、定稿、人工认可、发行或MV锁源';
type Entry = { version_id: string; set_at: string };

const conflict = (message: string, fix: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, fix, 409); };
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * A Song's working version: the version the team keeps working from. It is a pointer in the project graph, never a Song field, so it does not read or
 * write the selected or finalized version, the finalization, human or paid confirmations, release authorizations, MV confirmations or pipeline runs.
 * Writes compare the pointer's value (not the graph revision), so unrelated graph edits and other Songs of the project never conflict with it.
 */
export class SongWorkingVersionService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService) {}

  get(songId: string): SongWorkingVersion {
    const song = new SongService(this.runtime).get(songId);
    const entry = this.entry(this.marker(song.project_id), songId);
    return this.view(songId, song.project_id, entry && { entry, version: this.versionOf(songId, entry.version_id) });
  }

  set(songId: string, raw: unknown): SongWorkingVersion {
    const input = SetSongWorkingVersionInput.parse(raw), songs = new SongService(this.runtime), song = songs.get(songId);
    // The same checks as select(): restored import ready, active project, this Song's own version with its exact assets. The project comes from the Song.
    const version = songs.assertSelectableVersion(songId, input.version_id);
    return this.runtime.getStore().transaction(() => {
      const graph = this.graph.getGraph(song.project_id), marker = this.marker(song.project_id), current = this.entry(marker, songId);
      // A replay of a write that already happened answers with the current pointer and adds no graph revision.
      if (current?.version_id === input.version_id) return this.view(songId, song.project_id, { entry: current, version });
      if ((current?.version_id ?? null) !== input.expected_version_id)
        conflict('歌曲工作版已变化', `当前工作版是 ${current?.version_id ?? '（无）'}；读取最新工作版后重试。`);
      const entry: Entry = { version_id: input.version_id, set_at: new Date().toISOString() };
      const working = { ...(isRecord(marker?.params.working_versions) ? marker.params.working_versions : {}), [songId]: entry };
      this.graph.applyGraphPatch(song.project_id, { base_revision: graph.revision, note: NOTE, ops: marker
        ? [{ op: 'bind_param', node_id: SONG_WORKING_MARKER, param: 'working_versions', value: working }]
        : [{ op: 'add_node', node: { id: SONG_WORKING_MARKER, title: '歌曲工作版（记录）', kind: 'material', ports: [],
          params: { type_id: 'material.text', mode: 'import', workbench_kind: SONG_WORKING_KIND, working_versions: working } } }] });
      return this.view(songId, song.project_id, { entry, version });
    });
  }

  /** The marker of the project, if any; a node of the same id that is something else on the canvas is never read or overwritten. */
  private marker(projectId: string): GraphNode | null {
    const node = this.graph.getGraph(projectId).nodes.find(n => n.id === SONG_WORKING_MARKER);
    if (node && node.params.workbench_kind !== SONG_WORKING_KIND)
      conflict(`画布上已有节点 ${SONG_WORKING_MARKER}，但它不是歌曲工作版记录`, '这个节点属于其他画布内容，不会被覆盖；改名或移走它后再设置工作版。');
    return node ?? null;
  }

  private entry(marker: GraphNode | null, songId: string): Entry | null {
    const working = marker?.params.working_versions;
    if (marker && !isRecord(working))
      conflict('歌曲工作版集合格式不对', '恢复原工作版集合后重试；不会把损坏的集合当作空集合覆盖。');
    const value = isRecord(working) ? working[songId] : undefined;
    if (value === undefined) return null;
    if (!isRecord(value) || typeof value.version_id !== 'string' || typeof value.set_at !== 'string' || Object.keys(value).length !== 2)
      conflict('这首歌的工作版记录格式不对', '读取画布上的歌曲工作版记录并修正，或重新设置工作版。');
    return value as Entry;
  }

  private versionOf(songId: string, versionId: string): SongVersion {
    try { return new SongService(this.runtime).getVersion(songId, versionId); }
    catch (error) {
      if (error instanceof PlatformError && error.httpStatus === 404) conflict('工作版记录指向的版本不属于这首歌', '重新设置这首歌的工作版。');
      throw error;
    }
  }

  private view(songId: string, projectId: string, current: { entry: Entry; version: SongVersion } | null): SongWorkingVersion {
    return SongWorkingVersion.parse({ song_id: songId, project_id: projectId, version_id: current?.entry.version_id ?? null,
      version: current?.version.version ?? null, set_at: current?.entry.set_at ?? null });
  }
}
