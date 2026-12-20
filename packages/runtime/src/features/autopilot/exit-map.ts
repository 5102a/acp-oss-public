import type { ExitMapping } from "./types.ts";

/**
 * What a spawned `acp` exit code means for the job and the production (docs/plans/production-autopilot-20261111.md section 3.6): a pure table.
 * 24, 26, 6 and the first 10 are continuations (the same argv is run again; `mv` commands continue from their files and a drive lease keeps two apart); 25 is an unknown outcome
 * that is only ever read, never resubmitted; 22 is a defect (the driver never triggers a human-only command).
 */
export const CLI_TIMEOUT_MS = 35 * 60_000;
export const CONTINUE_AFTER_24_MS = 30_000;
export const RETRY_AFTER_26_MS = 60_000;
export const TRANSPORT_BACKOFF_FIRST_MS = 30_000;
export const TRANSPORT_BACKOFF_MAX_MS = 5 * 60_000;
/** After this long of unbroken transport failures the production shows `blocked` ("第 n 次重试，下次 hh:mm") although the driver keeps retrying. */
export const TRANSPORT_BLOCKED_AFTER_MS = 30 * 60_000;
/** Fix codes of exit 2 after which nothing can be continued: the song, its run or the project is gone or changed (plan sections 3.6 and 11). */
export const SOURCE_GONE_FIX_CODES: readonly string[] = ["MV_ASPECT_CHANGED", "MV_SOURCE_CHANGED", "MV_PROJECT_GONE"];

export interface ExitContext {
  /** `error.fix_code` of the result JSON, when there is one. */
  fix_code?: string | null;
  /** How many transport retries (exit 6, the first 10) this job row has had. */
  transport_retries?: number;
  /** Milliseconds since the transport failures began (exit 6), for the 30 minute rule; 0 or omitted when this is the first. */
  transport_failing_ms?: number;
  /** `error.code` and `error.message` / `error.fix` of the result, copied into the outcome. */
  error_code?: string | null;
  message?: string | null;
  fix?: string | null;
}

/** Exponential from 30 s, capped at 5 minutes; `retries` counts the earlier failures. */
export function transportBackoffMs(retries: number): number {
  return Math.min(TRANSPORT_BACKOFF_MAX_MS, TRANSPORT_BACKOFF_FIRST_MS * 2 ** Math.max(0, Math.min(retries, 10)));
}

const outcome = (code: string, context: ExitContext, fallbackMessage: string, fallbackFix: string, retryable: boolean, recoverable: boolean) => ({
  code: context.error_code || code, message: context.message || fallbackMessage, fix: context.fix || fallbackFix, retryable, recoverable,
});

export function mapExit(exitCode: number, context: ExitContext = {}): ExitMapping {
  switch (exitCode) {
    case 0:
      return { job_state: "passed", production_state: null, rerun_after_ms: null, action: "none" };
    case 21:
      return { job_state: "waiting_user", production_state: "waiting_user", rerun_after_ms: null, action: "none" };
    case 22:
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "alert",
        outcome: outcome("AUTOPILOT_HUMAN_ONLY_TRIGGERED", context, "平台内部错误：自动制作碰到了只能由人做的命令", "平台缺陷，已停下；修好后用 acp autopilot drive <id> 续跑。", false, true) };
    case 24:
      return { job_state: "running", production_state: "running", rerun_after_ms: CONTINUE_AFTER_24_MS, action: "rerun_same_argv" };
    case 25:
      return { job_state: "unknown", production_state: "blocked", rerun_after_ms: null, action: "reconcile_read_only",
        outcome: outcome("RESULT_UNKNOWN", context, "结果未知，正在只读对账，不会重提", "只读对账命令见 next；对账前不要重新提交。", false, true) };
    case 26:
      return { job_state: "queued", production_state: "running", rerun_after_ms: RETRY_AFTER_26_MS, action: "rerun_same_argv" };
    case 27:
      return { job_state: "waiting_user", production_state: "waiting_user", rerun_after_ms: null, action: "none" };
    case 28:
      // The paid gate's own limit: not one of the limits of the start confirmation, so the user's 加预算 cannot lift it. The production stops on an environment card (cli-runner.ts) and is not planned
      // again until someone drives it, so the same command is not run into the same limit over and over.
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "none",
        outcome: outcome("PAID_CAP_EXCEEDED", context, "付费闸门自己的上限已到", "acp paid caps 看上限；放开后 acp autopilot drive <id> 续跑，或结束这个制作。", false, true) };
    case 29:
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "none",
        outcome: outcome("PAID_SAFETY_STOP", context, "付费安全停：连续失败次数到了上限", "acp paid caps 看上限；排查失败原因后再继续。", false, true) };
    case 2: {
      if (context.fix_code && SOURCE_GONE_FIX_CODES.includes(context.fix_code))
        return { job_state: "failed", production_state: "failed", end_reason: "source_gone", rerun_after_ms: null, action: "none",
          outcome: outcome(context.fix_code, context, "歌曲、画幅或项目已经变化或不存在，这个制作无法继续", "新建一个制作。", false, false) };
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "alert",
        outcome: outcome("CLI_INPUT_REJECTED", context, "命令的输入或规则被拒绝", "按 fix 修正后用 acp autopilot drive <id> 续跑。", false, true) };
    }
    case 6: {
      const retries = context.transport_retries ?? 0, failing = context.transport_failing_ms ?? 0;
      return { job_state: "queued", production_state: failing >= TRANSPORT_BLOCKED_AFTER_MS ? "blocked" : "running", rerun_after_ms: transportBackoffMs(retries), action: "rerun_same_argv",
        outcome: outcome("RUNTIME_UNREACHABLE", context, "Runtime 暂时不可达，稍后自动重试", "不用处理；Runtime 恢复后自动继续。", true, true) };
    }
    case 10: {
      const retries = context.transport_retries ?? 0;
      if (retries < 1)
        return { job_state: "queued", production_state: "running", rerun_after_ms: TRANSPORT_BACKOFF_FIRST_MS, action: "rerun_same_argv",
          outcome: outcome("INTERNAL_ERROR_RETRY", context, "命令内部出错，自动重试一次", "不用处理。", true, true) };
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "alert",
        outcome: outcome("INTERNAL_ERROR", context, "平台内部错误，已停下", "看 fix 和 stderr；修好后用 acp autopilot drive <id> 续跑。", false, true) };
    }
    default:
      return { job_state: "failed", production_state: "blocked", rerun_after_ms: null, action: "alert",
        outcome: outcome(`CLI_EXIT_${exitCode}`, context, `命令以退出码 ${exitCode} 结束`, "看 fix 和 stderr；修好后用 acp autopilot drive <id> 续跑。", false, true) };
  }
}

/** A command that ran past the 35 minute limit: its outcome is not known, exactly like exit 25. */
export function mapTimeout(): ExitMapping {
  return { job_state: "unknown", production_state: "blocked", rerun_after_ms: null, action: "reconcile_read_only",
    outcome: { code: "CLI_TIMEOUT_UNKNOWN", message: "命令超过 35 分钟没有结束，结果未知，正在只读对账，不会重提", fix: "对账前不要重新提交；用原命令续跑只读状态。", retryable: false, recoverable: true } };
}
