import { z } from "zod";
import { INSTANCE_ROLES } from "./machine-defaults.ts";

/** `instance_role` and `api_protocol` are optional so a client still reads a Runtime that predates them (unknown role: treat it as unverified). */
export const HealthzResponse = z.object({
  ok: z.literal(true), service: z.literal("acp-runtime"),
  instance_role: z.enum(INSTANCE_ROLES).optional(), api_protocol: z.number().int().positive().optional(),
}).strict();
export type HealthzResponse = z.infer<typeof HealthzResponse>;

/** Current Runtime policy only. No arbitrary environment values are public. */
export const MusicExecutionProfileHealthResponse = z.object({
  ok: z.literal(true),
  worker_execution_profile: z.enum(["e_only_worker_v1"]).nullable(),
  default: z.null(),
}).strict();
export type MusicExecutionProfileHealth = z.infer<typeof MusicExecutionProfileHealthResponse>;

export const GpuHealthResponse = z.object({
  ok: z.boolean(),
  status: z.enum(["ok", "degraded"]),
  device: z.string().optional(),
  vram_total: z.number().optional(),
  vram_free: z.number().optional(),
  torch_vram_free: z.number().optional(),
  torch_version: z.string().optional(),
  reason: z.string().optional(),
}).strict();
export type GpuHealth = z.infer<typeof GpuHealthResponse>;

export const BackendsHealthResponse = z.object({
  ok: z.boolean(),
  /** Whether this Runtime uses the local GPU at all (ACP_LOCAL_GPU_ENABLED). False = cloud only: pages hide the local choices; `localGpu` is then "off", not "broken".
   *  Optional so a client reads an older Runtime that does not report it (unknown: keep the local choices hidden). */
  local_gpu_enabled: z.boolean().optional(),
  music: z.object({ worker_ok: z.boolean(), yue2: z.boolean(), mulacover: z.boolean() }).strict().optional(),
  localGpu: z.object({
    ok: z.boolean(),
    device: z.string().optional(),
    vram_total: z.number().optional(),
    vram_free: z.number().optional(),
    used_percent: z.number().optional(),
    h3_enabled: z.boolean(),
    auto_start_on_run: z.boolean().optional(),
  }).strict(),
  runninghub: z.object({
    ok: z.boolean(),
    enabled: z.boolean(),
    remain_coins: z.number().optional(),
    remain_money: z.string().optional(),
  }).strict(),
}).strict();
export type BackendsHealth = z.infer<typeof BackendsHealthResponse>;
