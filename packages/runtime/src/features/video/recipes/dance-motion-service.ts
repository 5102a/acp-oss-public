import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, promises as fs } from "node:fs";
import { join } from "node:path";
import {
  DanceMotionRecipeInput,
  DanceMotionRecipeResult,
  PlatformError,
  type DeliveryAssetMeta,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import type { Store } from "../../../db.ts";
import { ffmpeg, ffprobe } from "../../../media/ff.ts";

export interface DanceMotionRunRecord {
  run_id: string;
  project_id: string;
  title: string;
  status: "running" | "succeeded" | "failed";
  delivery_id: string | null;
  delivery_material_id: string | null;
  delivery_path: string | null;
  duration_seconds: number;
  segment_count: number;
  audio_extracted: boolean;
  profile_used: string;
  error?: string | null;
  created_at: string;
  updated_at: string;
}

/** A real motion-transfer backend must consume both the reference video and first frame. */
export interface MotionTransferSegmentInput {
  runId: string;
  segmentIndex: number;
  segmentCount: number;
  duration: number;
  referenceVideoPath: string;
  firstFramePath: string;
  outputPath: string;
  profile: string;
  steps: number;
  outputSize?: { width: number; height: number };
}

export type MotionTransferRenderer = (input: MotionTransferSegmentInput) => Promise<void>;

export class DanceMotionRecipeService {
  private readonly runs = new Map<string, DanceMotionRunRecord>();

  constructor(
    private readonly workDir: string,
    private readonly runtime: RuntimeService,
    private readonly store?: Store,
    private readonly bus?: { emit(name: string, value: unknown): boolean },
    private readonly motionRenderer?: MotionTransferRenderer,
  ) {
    mkdirSync(this.workDir, { recursive: true });
  }

  get(runId: string): DanceMotionRunRecord | undefined {
    return this.runs.get(runId);
  }

  list(projectId?: string): DanceMotionRunRecord[] {
    const all = Array.from(this.runs.values());
    if (projectId) return all.filter((r) => r.project_id === projectId);
    return all;
  }

  async execute(rawInput: DanceMotionRecipeInput): Promise<DanceMotionRecipeResult> {
    const input = DanceMotionRecipeInput.parse(rawInput);
    const runId = `dance_run_${randomUUID()}`;
    const runWorkDir = join(this.workDir, runId);
    mkdirSync(runWorkDir, { recursive: true });

    const now = new Date().toISOString();
    const runRecord: DanceMotionRunRecord = {
      run_id: runId,
      project_id: input.project_id,
      title: input.title,
      status: "running",
      delivery_id: null,
      delivery_material_id: null,
      delivery_path: null,
      duration_seconds: 0,
      segment_count: 1,
      audio_extracted: false,
      profile_used: input.profile,
      created_at: now,
      updated_at: now,
    };
    this.runs.set(runId, runRecord);
    this.bus?.emit("dance-motion.started", { run_id: runId, project_id: input.project_id });

    try {
      // 1) Read and stage source video material
      const sourceVideoMat = this.readMaterial(input.source_video_material_id);
      const sourceVideoPath = join(runWorkDir, "source_video.mp4");
      await fs.writeFile(sourceVideoPath, sourceVideoMat.bytes);

      // Preflight probe source video
      const sourceProbe = await ffprobe(sourceVideoPath);
      if (!sourceProbe.playable || sourceProbe.kind !== "video") {
        throw new PlatformError(
          "VALIDATION_FAILED",
          `Source video '${input.source_video_material_id}' is not playable or has no video stream`,
          "Provide a valid playable video material.",
          400,
        );
      }
      const totalDuration = sourceProbe.duration_sec ?? 0;
      if (totalDuration <= 0) {
        throw new PlatformError(
          "VALIDATION_FAILED",
          "Source video duration could not be determined or is zero",
          "Provide a video with positive duration.",
          400,
        );
      }

      // Step 1: Video preflight and original audio track extraction
      let audioWavPath: string | null = null;
      let audioExtracted = false;
      const hasAudio = sourceProbe.channels !== null || sourceProbe.sample_rate_hz !== null;

      if (hasAudio && input.audio_mode === "source") {
        const extractedAudioPath = join(runWorkDir, "extracted_audio.wav");
        try {
          await ffmpeg([
            "-i",
            sourceVideoPath,
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            extractedAudioPath,
          ]);
          audioWavPath = extractedAudioPath;
          audioExtracted = true;
        } catch {
          audioExtracted = false;
          audioWavPath = null;
        }
      }

      // Produce muted/prepared reference video (optional crop applied)
      const preparedRefVideoPath = join(runWorkDir, "prepared_ref.mp4");
      const videoFilterArgs: string[] = [];
      if (input.crop_box) {
        const { width, height, x, y } = input.crop_box;
        videoFilterArgs.push("-vf", `crop=${width}:${height}:${x}:${y}`);
      }
      await ffmpeg([
        "-i",
        sourceVideoPath,
        "-an",
        ...videoFilterArgs,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        preparedRefVideoPath,
      ]);

      // Step 2: First-frame and reference alignment check
      const firstFrameMat = this.readMaterial(input.first_frame_material_id);
      const firstFramePath = join(runWorkDir, "first_frame.png");
      await fs.writeFile(firstFramePath, firstFrameMat.bytes);

      const firstFrameProbe = await ffprobe(firstFramePath);
      if (!firstFrameProbe.playable && !firstFrameProbe.width) {
        throw new PlatformError(
          "VALIDATION_FAILED",
          `First frame material '${input.first_frame_material_id}' is invalid or unreadable`,
          "Provide a valid image material for first frame.",
          400,
        );
      }

      // Step 3: Motion generation (segmentation based on duration)
      // <= 15s is 1 segment, > 15s chunked with MotionContext (e.g. Math.ceil(totalDuration / 15))
      const segmentCount = totalDuration <= 15 ? 1 : Math.ceil(totalDuration / 15);
      const segmentDuration = totalDuration / segmentCount;
      const renderedSegmentPaths: string[] = [];

      for (let s = 0; s < segmentCount; s++) {
        const startTime = s * segmentDuration;
        const segPath = join(runWorkDir, `rendered_segment_${s}.mp4`);

        // If multi-segment or trimmed, slice the reference video for this chunk
        const chunkRefVideoPath = join(runWorkDir, `ref_chunk_${s}.mp4`);
        if (segmentCount > 1) {
          await ffmpeg([
            "-ss",
            startTime.toFixed(3),
            "-i",
            preparedRefVideoPath,
            "-t",
            segmentDuration.toFixed(3),
            "-c",
            "copy",
            chunkRefVideoPath,
          ]);
        } else {
          await fs.copyFile(preparedRefVideoPath, chunkRefVideoPath);
        }

        // Execute generation via runtime task submission or fallback rendering
        await this.renderSegmentMotion({
          runId,
          segmentIndex: s,
          segmentCount,
          duration: segmentDuration,
          referenceVideoPath: chunkRefVideoPath,
          firstFramePath,
          outputPath: segPath,
          profile: input.profile,
          steps: input.steps ?? 20,
          outputSize: input.output_size,
        });

        renderedSegmentPaths.push(segPath);
      }

      // Concatenate segments if more than 1
      let fullRenderedVideoPath = renderedSegmentPaths[0]!;
      if (renderedSegmentPaths.length > 1) {
        const concatListPath = join(runWorkDir, "concat_list.txt");
        const listContent = renderedSegmentPaths
          .map((p) => `file '${p.replace(/\\/g, "/")}'`)
          .join("\n");
        await fs.writeFile(concatListPath, listContent, "utf8");

        const mergedVideoPath = join(runWorkDir, "rendered_merged.mp4");
        await ffmpeg([
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          concatListPath,
          "-c",
          "copy",
          mergedVideoPath,
        ]);
        fullRenderedVideoPath = mergedVideoPath;
      }

      // Step 4: Original audio multiplexing & final assembly
      const finalAssemblyPath = join(runWorkDir, "final_assembled.mp4");
      if (audioExtracted && audioWavPath && input.audio_mode === "source") {
        await ffmpeg([
          "-i",
          fullRenderedVideoPath,
          "-i",
          audioWavPath,
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-shortest",
          finalAssemblyPath,
        ]);
      } else {
        await ffmpeg([
          "-i",
          fullRenderedVideoPath,
          "-an",
          "-c:v",
          "copy",
          finalAssemblyPath,
        ]);
      }

      // Final inspection
      const finalProbe = await ffprobe(finalAssemblyPath);
      if (!finalProbe.playable) {
        throw new Error("Final assembled dance video is not playable.");
      }

      // Step 5: Register and deliver immutable DeliveryAsset
      const finalBytes = await fs.readFile(finalAssemblyPath);
      const deliverySha256 = createHash("sha256").update(finalBytes).digest("hex");
      const deliveryMaterialId = `matv2_dance_dlv_${runId}`;

      const registeredMaterial = this.runtime.registerMaterial({
        type_id: "video",
        mime_type: "video/mp4",
        bytes_base64: finalBytes.toString("base64"),
        project_id: input.project_id,
        retention_class: "durable",
        metadata_json: {
          recipe: "dance-motion-transfer@1",
          produced_by_run_id: runId,
          run_id: runId,
          profile: input.profile,
          duration_sec: finalProbe.duration_sec ?? totalDuration,
          sha256: deliverySha256,
          source_video_material_id: input.source_video_material_id,
          first_frame_material_id: input.first_frame_material_id,
        },
      });

      const deliveriesDir = join(runWorkDir, "deliveries");
      await fs.mkdir(deliveriesDir, { recursive: true });
      const version = 1;
      const immutableDeliveryPath = join(deliveriesDir, `v${version}.mp4`);
      await fs.copyFile(finalAssemblyPath, immutableDeliveryPath);

      const deliveryId = `dlv_${runId}`;
      const deliveryMeta: DeliveryAssetMeta = {
        delivery_id: deliveryId,
        version,
        project_id: input.project_id,
        snapshot_id: `snap_${runId}`,
        graph_revision: 1,
        shot_material_ids: [input.first_frame_material_id, input.source_video_material_id],
        audio_material_ids: audioExtracted ? [input.source_video_material_id] : [],
        subtitle_material_id: null,
        cover_material_id: input.first_frame_material_id,
        duration_sec: finalProbe.duration_sec ?? totalDuration,
        sha256: deliverySha256,
        created_at: new Date().toISOString(),
      };
      await fs.writeFile(
        join(runWorkDir, "delivery-history.json"),
        JSON.stringify([deliveryMeta], null, 2),
        "utf8",
      );

      runRecord.status = "succeeded";
      runRecord.delivery_id = deliveryId;
      runRecord.delivery_material_id = registeredMaterial.material_id;
      runRecord.delivery_path = immutableDeliveryPath;
      runRecord.duration_seconds = finalProbe.duration_sec ?? totalDuration;
      runRecord.segment_count = segmentCount;
      runRecord.audio_extracted = audioExtracted;
      runRecord.updated_at = new Date().toISOString();

      this.bus?.emit("dance-motion.succeeded", {
        run_id: runId,
        delivery_id: deliveryId,
        material_id: registeredMaterial.material_id,
      });

      return {
        delivery_material_id: registeredMaterial.material_id,
        duration_seconds: runRecord.duration_seconds,
        segment_count: segmentCount,
        audio_extracted: audioExtracted,
        profile_used: input.profile,
      };
    } catch (err: any) {
      runRecord.status = "failed";
      runRecord.error = err?.message ?? String(err);
      runRecord.updated_at = new Date().toISOString();
      this.bus?.emit("dance-motion.failed", { run_id: runId, error: runRecord.error });
      throw err;
    }
  }

  private readMaterial(materialId: string): { bytes: Buffer; mime: string } {
    try {
      return this.runtime.readMaterialV2Bytes(materialId);
    } catch {
      const legacy = this.runtime.readMaterialBytes(materialId);
      return { bytes: legacy.bytes, mime: legacy.kind };
    }
  }

  private async renderSegmentMotion(opts: MotionTransferSegmentInput): Promise<void> {
    if (!this.motionRenderer) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        "No reference-video motion-transfer renderer is configured.",
        "Configure a motion-transfer backend that consumes the reference video and first frame.",
        503,
      );
    }
    await this.motionRenderer(opts);
    const probe = await ffprobe(opts.outputPath);
    if (!probe.playable || probe.kind !== "video") {
      throw new PlatformError(
        "VALIDATION_FAILED",
        "Motion-transfer renderer did not return a playable video.",
        "Inspect the renderer output and retry this segment.",
        422,
      );
    }
  }
}
