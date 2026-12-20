/**
 * 歌曲工作版（M05）：读写 /songs/:id/working-version，经共享 sdk。
 *
 * 工作版只记录“正在加工的是哪一版”：不调用选版或定稿，不改变人工认可、发行、MV，也不改变流水线的当前候选。
 * 旧 Runtime 没有这个入口（404）时不显示按钮，比较照常可用。
 */
import type { SetSongWorkingVersionInput, SongWorkingVersion } from "@acp/contract/music";

export interface WorkingVersionClient {
  getWorkingVersion(songId: string): Promise<SongWorkingVersion>;
  setWorkingVersion(songId: string, input: SetSongWorkingVersionInput): Promise<SongWorkingVersion>;
}
export type WorkingState =
  | { status: "loading" }
  /** The Runtime has no working-version entry (an older Runtime): the button is not offered. */
  | { status: "unsupported" }
  | { status: "error"; message: string }
  | { status: "ready"; working: SongWorkingVersion };
export interface WorkingResult { state: WorkingState; notice: string | null }

type Failure = { httpStatus?: unknown; code?: unknown; message?: unknown };
const failure = (error: unknown): Failure => (error && typeof error === "object" ? error : {}) as Failure;
const said = (error: Failure, fallback: string) => typeof error.message === "string" && error.message.trim() ? error.message : fallback;

export async function readWorking(client: WorkingVersionClient, songId: string): Promise<WorkingState> {
  try {
    const working = await client.getWorkingVersion(songId);
    return working.song_id === songId ? { status: "ready", working } : { status: "error", message: "Runtime 返回的工作版属于另一首歌，已忽略" };
  } catch (error) {
    const e = failure(error);
    if (e.httpStatus === 404) return { status: "unsupported" };
    return { status: "error", message: `读不到工作版：${said(e, "无法连接 Runtime")}` };
  }
}

/**
 * Sets `versionId` as the working version, expecting the pointer the page shows. When someone else changed it meanwhile (409) the current
 * pointer is read again and shown, so the user decides on what is actually there; nothing is retried automatically.
 */
export async function writeWorking(client: WorkingVersionClient, songId: string, versionId: string, shown: SongWorkingVersion): Promise<WorkingResult> {
  try {
    const working = await client.setWorkingVersion(songId, { version_id: versionId, expected_version_id: shown.version_id });
    if (working.song_id !== songId) return { state: { status: "error", message: "Runtime 返回的工作版属于另一首歌，已忽略" }, notice: null };
    return { state: { status: "ready", working }, notice: `已把 v${working.version} 设为工作版` };
  } catch (error) {
    const e = failure(error);
    if (e.httpStatus === 409 && e.code === "GRAPH_CONFLICT")
      return { state: await readWorking(client, songId), notice: "工作版刚被其他操作改过，已刷新为最新；请确认后再设置" };
    if (e.httpStatus === 409 && e.code === "TASK_NOT_RUNNABLE")
      return { state: { status: "ready", working: shown }, notice: "这首歌所属的项目不是活动状态，只能查看，不能设置工作版" };
    return { state: { status: "ready", working: shown }, notice: `没有设置工作版：${said(e, "无法连接 Runtime")}` };
  }
}

export type WorkingControl = { show: false } | { show: true; current: boolean; disabled: boolean; hint: string | null };
/** One comparison side: hidden on an older Runtime; disabled while a write is pending, for an inactive project or for the current working version. */
export function workingControl(state: WorkingState, versionId: string | null, projectActive: boolean | null, pending: boolean): WorkingControl {
  if (!versionId || state.status === "loading" || state.status === "unsupported") return { show: false };
  if (state.status === "error") return { show: true, current: false, disabled: true, hint: state.message };
  const current = state.working.version_id === versionId;
  const hint = projectActive === false ? "项目不是活动状态，只能查看" : projectActive === null ? "还没确认项目处于活动状态，暂不能设置" : null;
  return { show: true, current, disabled: current || pending || projectActive !== true, hint: current ? null : hint };
}

/** Only the newest request may change what the page shows: an older read or write that answers late is dropped. */
export function latestOnly(): { begin(): number; isLatest(token: number): boolean } {
  let latest = 0;
  return { begin: () => ++latest, isLatest: (token) => token === latest };
}
