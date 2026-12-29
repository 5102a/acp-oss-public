import { createHash } from "node:crypto";
import { MV_CAPS, MvEstimate, type PutMvStoryboardInput } from "@acp/contract";
import { coinEstimator, readCoinHistory, repricedCount, repricedNote, roundCoins as round, type CoinSample } from "../../../execution/coin-history.ts";

/**
 * The cost estimate the user confirms with the storyboard (docs/product-spec.md 3.4). It is an ESTIMATE, always marked: per-attempt coins come from the saved provider
 * receipts of earlier successful tasks of the same RunningHub workflow and site (`output_files[].consumeCoins`), scaled to the shot's frames and pixels. A Runtime
 * without that history says so instead of inventing a number. Pure over (input, history); the history reader below is the only part that touches the database.
 */
export type MvCoinSample = CoinSample;
/** Kept under its old name: the reader moved to execution/coin-history.ts so images, videos and songs estimate from the same history. */
export const readMvCoinHistory = readCoinHistory;

export function mvEstimate(
  input: Pick<PutMvStoryboardInput, "shots" | "sample" | "site" | "runninghub_workflow_id" | "render_mode" | "execution_backend"> & { final: { width: number; height: number } },
  history: readonly MvCoinSample[],
): MvEstimate {
  const cap = MV_CAPS.shot_video_successful_versions;
  if (input.render_mode === "code_motion" || input.execution_backend === "avs_local") {
    const samplePixels = input.sample.width * input.sample.height;
    const finalPixels = input.final.width * input.final.height;
    const pixelRatio = round(finalPixels / samplePixels);
    const shots = input.shots.map(shot => ({
      shot_id: shot.id,
      sampling_frames: shot.sampling_frames,
      versions_cap: cap,
      coins_per_attempt: 0,
      sample_max_coins: 0,
      final_coins: 0,
    }));
    return MvEstimate.parse({
      schema: "acp-mv-estimate-v1",
      basis: "estimate",
      history: {
        samples: 0,
        median_coins: 0,
        coins_per_frame: 0,
        workflow: "avs_local",
        note: "本地离线确定性渲染（AVS code_motion）：0 金币，不调用任何付费云端 API",
      },
      versions_cap: cap,
      shots,
      sample_stage: { shots: shots.length, max_attempts: shots.length, expected_coins: 0, max_coins: 0 },
      final_stage: {
        shots: shots.length,
        expected_coins: 0,
        max_coins: 0,
        pixel_ratio: pixelRatio,
        note: `离线确定性渲染直出目标画幅（${input.final.width}x${input.final.height}），0 金币无额外付费`,
      },
      total: { expected_coins: 0, max_coins: 0 },
      unavailable_reason: null,
    });
  }
  const site = input.site ?? "international";
  const workflowId = input.runninghub_workflow_id ?? "";
  const samplePixels = input.sample.width * input.sample.height, finalPixels = input.final.width * input.final.height, pixelRatio = round(finalPixels / samplePixels);
  // Cost scales with frames and pixels when the history knows them; otherwise the plain median per task is the only honest figure.
  const { perFramePixel, medianCoins, estimate: attempt } = coinEstimator(history, samplePixels);
  // The sample is generated at the final quality (~1MP) and the approved sample is adopted as the final: the final stage generates nothing, so it costs nothing, history or not.
  const adopted = finalPixels === samplePixels;
  const shots = input.shots.map(shot => {
    const perAttempt = attempt(shot.sampling_frames, samplePixels), final = adopted ? 0 : attempt(shot.sampling_frames, finalPixels);
    return { shot_id: shot.id, sampling_frames: shot.sampling_frames, versions_cap: cap, coins_per_attempt: perAttempt, sample_max_coins: perAttempt === null ? null : round(perAttempt * cap), final_coins: final };
  });
  const sum = (values: Array<number | null>): number | null => values.some(value => value === null) ? null : round(values.reduce<number>((total, value) => total + value!, 0));
  const sampleExpected = sum(shots.map(shot => shot.coins_per_attempt)), sampleMax = sum(shots.map(shot => shot.sample_max_coins)), finalCoins = sum(shots.map(shot => shot.final_coins));
  const unavailable = history.length ? null : "这个 RunningHub 工作区在该站点还没有成功任务的花费记录：暂无法估算，花费以实际为准";
  return MvEstimate.parse({
    schema: "acp-mv-estimate-v1", basis: "estimate",
    history: { samples: history.length, median_coins: medianCoins === null ? null : round(medianCoins), coins_per_frame: perFramePixel === null ? null : round(perFramePixel * samplePixels),
      workflow: workflowId, note: history.length ? `按同一工作区在${site === "cn" ? "国内站" : "国际站"}最近 ${history.length} 次成功任务的实际金币估算${repricedNote(repricedCount(history))}；仅为估算，不是报价` : "没有可参考的历史花费" },
    versions_cap: cap, shots,
    sample_stage: { shots: shots.length, max_attempts: shots.length * cap, expected_coins: sampleExpected, max_coins: sampleMax },
    final_stage: { shots: shots.length, expected_coins: finalCoins, max_coins: finalCoins, pixel_ratio: pixelRatio,
      note: adopted ? `样片即成片（${input.final.width}x${input.final.height}，约1MP）：样片确认后直接定为成片，不再重新生成，不额外付费`
        : `样片确认后，把选中的每个镜头按更大的尺寸（约 ${input.final.width}x${input.final.height}）再生成一次，这是额外的付费步骤；按像素比 ${pixelRatio} 估算，每镜头 1 次` },
    total: { expected_coins: sampleExpected === null || finalCoins === null ? null : round(sampleExpected + finalCoins), max_coins: sampleMax === null || finalCoins === null ? null : round(sampleMax + finalCoins) },
    unavailable_reason: unavailable,
  });
}

export const estimateDigest = (estimate: MvEstimate): string => createHash("sha256").update(JSON.stringify(estimate)).digest("hex");
