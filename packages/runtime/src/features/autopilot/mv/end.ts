/**
 * The clean-up of an ended MV production (docs/plans/production-autopilot-20261111.md section 11, `AutopilotKindModule.onEnd`). The production row is final first, so the autopilot drives nothing
 * any more; what is left is the run it confirmed: its automatic execution would go on (video generation, the platform drafts) as if it were an ordinary run. So the drive in flight is stopped,
 * and the run is closed with the platform's own `closeRun` (an end record is appended with the user's words; nothing is deleted or undone). A run that was never started, is already closed or
 * is complete has nothing to close.
 *
 * Only the production's own run is touched (review2 finding 4): the song and aspect's current run must live in the production's run folder (the folder whose storyboard it made), the same
 * test `ownerOf` uses. A run of the same song and aspect in another folder (an agent's /做MV, a hand-run `mv auto`) is left alone, and so is everything of a production that never made a run.
 *
 * The stopped drive keeps its lease for up to its TTL (review2 finding 6): `closeRun` refuses while it is held, so the clean-up (it runs in the driver's background) waits for the lease to lapse
 * and tries again a few times. A refusal that stays (an agent's drive really holds the run) throws: the driver writes the alert with the MV command that finishes it by hand.
 */
import { mvAspectTag, type MVAspectRatio } from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { SongService } from "../../../music/song-service.ts";
import type { AutomaticMvExecution } from "../../video/execution/automatic-mv.ts";
import { MvPipelineService } from "../../video/services/mv-pipeline-service.ts";
import type { AutopilotProductionRow } from "../types.ts";
import { samePath } from "./facts-run.ts";

/** Refusals of `closeRun` that mean there is nothing to close. */
const NOTHING_TO_CLOSE = /还没开始|已经完成/u;
/** The drive lease TTL (contract system/leases.ts) plus a margin, and how many times a busy close is tried again. */
export const MV_CLOSE_RETRY_MS = 130_000;
export const MV_CLOSE_RETRIES = 3;

export interface MvEndHookOptions {
  /** How long to wait before a busy close is tried again; tests make it short. */
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Is the current run the production's own? Default: ownsCurrentRun (tests give an answer). */
  owns?: (production: AutopilotProductionRow) => boolean;
  /** Closes the run; default: the platform's MvPipelineService.closeRun. */
  close?: (songId: string, tag: string, input: { reason: "abandoned"; note: string; user_words: string }) => { closure: unknown };
}

const defaultSleep = (ms: number): Promise<void> => new Promise(done => { const timer = setTimeout(done, ms); timer.unref?.(); });

/** Is the song and aspect's current run the one in the production's folder? Read only; false when it cannot be read. */
export function ownsCurrentRun(runtime: RuntimeService, production: Pick<AutopilotProductionRow, "song_id" | "aspect" | "run_root">): boolean {
  if (!production.song_id || !production.aspect || !production.run_root) return false;
  try {
    const song = new SongService(runtime).get(production.song_id);
    const view = new MvPipelineService(runtime, { automatic: true }).aspectView(song, production.aspect as MVAspectRatio);
    return Boolean(view.storyboard && samePath(view.storyboard.run_root, production.run_root));
  } catch { return false; }
}

export function mvEndHook(runtime: RuntimeService, execution: AutomaticMvExecution | undefined, options: MvEndHookOptions = {}): (production: AutopilotProductionRow) => Promise<{ detail: string }> {
  const sleep = options.sleep ?? defaultSleep, retryMs = options.retryMs ?? MV_CLOSE_RETRY_MS;
  const owns = options.owns ?? ((production: AutopilotProductionRow) => ownsCurrentRun(runtime, production));
  const close = options.close ?? ((songId: string, tag: string, input: { reason: "abandoned"; note: string; user_words: string }) => new MvPipelineService(runtime).closeRun(songId, tag, input));
  return async production => {
    if (!production.song_id || !production.aspect) return { detail: "没有关联的 MV 运行" };
    if (!owns(production)) return { detail: "这首歌这个画幅当前的运行不是这次制作的（或者它还没建运行），没有动它" };
    const aspect = production.aspect as MVAspectRatio, stopped = execution ? await execution.cancel(production.song_id, aspect) : { stopped: false };
    const words = production.end_user_words?.trim() || "（制作因系统原因结束，没有用户的话）";
    const note = production.end_reason === "user_ended" ? "用户结束了这次自动制作" : `自动制作已结束（${production.end_reason ?? "原因未记录"}）`;
    const prefix = stopped.stopped ? "已停掉在途的处理，" : "";
    for (let attempt = 0; ; attempt += 1) {
      try {
        const view = close(production.song_id, mvAspectTag(aspect), { reason: "abandoned", note, user_words: words.slice(0, 2000) });
        return { detail: `${prefix}${view.closure ? "已写入运行的结束记录" : "运行已结束"}` };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (NOTHING_TO_CLOSE.test(message)) return { detail: `${prefix}${message}` };
        // The drive just stopped still holds its lease (or its marker is still being written): wait for the lease to lapse, then close again.
        if ((error as { code?: string }).code === "RUNTIME_BUSY" && attempt < MV_CLOSE_RETRIES) { await sleep(retryMs); continue; }
        throw error;
      }
    }
  };
}
