import { spawn } from "node:child_process";
// (tts) spawn kept above
import { promises as fs } from "node:fs";
import { PlatformError } from "@acp/contract";
import { ffprobe, ffmpeg } from "./ff.ts";

/**
 * G01 — real TTS adapter, session-isolated and hardened.
 *
 * Each synthesis spawns a FRESH python subprocess (no shared GPU state), under a
 * hard timeout (default 120s). On a GPU crash (0xC0000005 / triton CUDA error /
 * non-zero exit) we cool down (~3s) and retry up to 2 attempts. If all attempts
 * fail we raise TTS_GPU_FAILED; callers may then fall back to a deterministic
 * ffmpeg tone (synthesizeFallbackTone), which MUST be labelled as degraded.
 *
 * The runner returns a WAV; we probe it for duration/sample-rate/channels. It
 * does not emit word/phoneme timestamps, so subtitle timing is derived downstream
 * from the REAL rendered audio duration + script order (never ASR).
 */


const GPU_CRASH_RE = /0xC0000005|3221225477|-1073741819|triton|CUDA|Failed to find CUDA/i;

export class TtsAdapter {
  constructor(
    private readonly pythonExe: string,
    private readonly runnerScript: string,
    private readonly opts: { timeoutMs?: number; maxAttempts?: number; cooldownMs?: number } = {},
  ) {}

  async synthesize(opts: { speaker: string; text: string; language: string; outWav: string; voiceInstruct?: string }): Promise<TtsResult> {
    await fs.mkdir(dirOf(opts.outWav), { recursive: true });
    const timeoutMs = this.opts.timeoutMs ?? 300_000;
    const maxAttempts = this.opts.maxAttempts ?? 2;
    const cooldownMs = this.opts.cooldownMs ?? 3_000;
    const instruct = opts.voiceInstruct ?? `清晰${opts.speaker}`;

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.runOnce({ ...opts, instruct, timeoutMs });
        const probe = await ffprobe(opts.outWav);
        return {
          wavPath: opts.outWav,
          durationSec: probe.duration_sec ?? 0,
          sampleRate: probe.sample_rate_hz ?? 24000,
          channels: probe.channels ?? 1,
          degraded: false,
          voice_engine: "qwen3_gpu",
        };
      } catch (e) {
        lastErr = e;
        const msg = e instanceof Error ? e.message : String(e);
        const gpuCrash = GPU_CRASH_RE.test(msg);
        if (gpuCrash && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, cooldownMs));
          continue;
        }
        throw new PlatformError(
          "TTS_GPU_FAILED",
          `TTS failed after ${attempt} attempt(s): ${msg.slice(0, 200)}`,
          "Check local CUDA/GPU state, or call synthesizeFallbackTone for a deterministic degraded track.",
          503,
        );
      }
    }
    throw lastErr;
  }

  private runOnce(opts: { instruct: string; text: string; language: string; outWav: string; timeoutMs: number }): Promise<void> {
    const argv = [this.runnerScript, "--instruct", opts.instruct, "--text", opts.text, "--language", opts.language, "--output", opts.outWav];
    return new Promise((resolve, reject) => {
      const child = spawn(this.pythonExe, argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
      let err = "";
      child.stderr.on("data", (d) => (err += d.toString()));
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new PlatformError("TTS_GPU_FAILED", `TTS timed out after ${opts.timeoutMs}ms`, "Increase TTS timeout or check GPU load.", 504)); }, opts.timeoutMs);
      child.on("error", (e) => { clearTimeout(timer); reject(e); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(`TTS runner exited ${code}: ${err.split("\n").slice(-6).join("\n")}`));
        resolve();
      });
    });
  }

  /** Deterministic degraded track: a sine tone of the requested nominal duration. */
  async synthesizeFallbackTone(opts: { outWav: string; durationSec: number; hz?: number }): Promise<TtsResult> {
    await fs.mkdir(dirOf(opts.outWav), { recursive: true });
    const hz = opts.hz ?? 330;
    await ffmpeg(["-f", "lavfi", "-i", `sine=frequency=${hz}:duration=${opts.durationSec}`, "-ar", "24000", "-ac", "1", opts.outWav]);
    const probe = await ffprobe(opts.outWav);
    return {
      wavPath: opts.outWav,
      durationSec: probe.duration_sec ?? opts.durationSec,
      sampleRate: probe.sample_rate_hz ?? 24000,
      channels: probe.channels ?? 1,
      degraded: true,
        voice_engine: "ffmpeg_fallback",
    };
  }
}

function dirOf(p: string): string {
  const norm = p.replace(/\//g, "\\");
  const i = norm.lastIndexOf("\\");
  return i < 0 ? "." : norm.slice(0, i);
}

/** v0.5 increment I — Windows SAPI real-voice degraded TTS (no new deps). */
import { spawn as spawnSh } from "node:child_process";

export interface TtsResult {
  wavPath: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  degraded: boolean;
  /** qwen3_gpu | sapi | ffmpeg_fallback */
  voice_engine?: string;
  voice_id?: string;
}

/** Check whether the GPU has enough free VRAM to load the TTS model. */
export async function checkTtsGpuAvailable(comfyUrl: string, minFreeBytes = 3_000_000_000): Promise<{ ok: boolean; freeBytes: number; reason: string }> {
  try {
    const res = await fetch(`${comfyUrl.replace(/\/$/, "")}/system_stats`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { ok: false, freeBytes: 0, reason: `http ${res.status}` };
    const j: any = await res.json();
    const dev = (j.devices ?? [])[0] ?? {};
    const free = Number(dev.torch_vram_free ?? dev.vram_free ?? 0);
    return { ok: free >= minFreeBytes, freeBytes: free, reason: free >= minFreeBytes ? "free" : `free VRAM ${Math.round(free / 1e6)}MB below ${minFreeBytes / 1e6}MB` };
  } catch (e) {
    return { ok: false, freeBytes: 0, reason: `unreachable: ${(e as Error).message}` };
  }
}

/**
 * Real-voice degraded TTS via the built-in Windows SAPI (System.Speech).
 * Produces a real spoken WAV (NOT a sine tone). Labels degraded:true,
 * voice_engine:"sapi". Default voice Microsoft Huihui Desktop (zh-CN).
 */
export async function synthesizeSapi(opts: { outWav: string; text: string; voice?: string; sampleRate?: number }): Promise<TtsResult> {
  await fs.mkdir(dirOf(opts.outWav), { recursive: true });
  const voice = opts.voice ?? "Microsoft Huihui Desktop";
  const ar = opts.sampleRate ?? 24000;
  const out = opts.outWav.replace(/\//g, "\\");
  const txt = out + ".txt";
  await fs.writeFile(txt, opts.text, "utf8");
  const ps = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; $t=Get-Content -Raw -Encoding UTF8 '${txt}'; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoice('${voice}'); if($s.Voice.Name -ne '${voice}') { throw 'Requested voice was not selected' }; $s.Rate=0; $s.SetOutputToWaveFile('${out}'); $s.Speak($t); $s.Dispose();`;
  await new Promise<void>((resolve, reject) => {
    const psExe = process.platform === "win32" ? "powershell.exe" : "pwsh";
    const child = spawnSh(psExe, ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, shell: false });
    let err = "";
    child.stderr?.on("data", (d) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`SAPI exited ${code}: ${err}`))));
  });
  await ffmpeg(["-y", "-i", out, "-ar", String(ar), "-ac", "1", "-sample_fmt", "s16", out + ".resample.wav"]);
  await fs.rename(out + ".resample.wav", out);
  const probe = await ffprobe(out);
  return {
    wavPath: out,
    durationSec: probe.duration_sec ?? 0,
    sampleRate: probe.sample_rate_hz ?? ar,
    channels: probe.channels ?? 1,
    degraded: true,
    voice_engine: "sapi",
    voice_id: voice,
  };
}
