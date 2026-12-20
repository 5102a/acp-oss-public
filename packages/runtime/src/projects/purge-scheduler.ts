import type { ProjectRetentionService } from "./retention.ts";

/**
 * The automatic removal of old recycle bin projects (docs/product-spec.md 7.5). The production Runtime starts one (every 6 hours by default, the first run
 * shortly after start); tests never start it unless they build one themselves. A run that is still going when the next tick fires is skipped.
 */
export class ProjectPurgeScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly service: ProjectRetentionService, private readonly options: { intervalMs: number; initialDelayMs?: number; log?: (message: string) => void }) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs < 10) throw new Error("The purge interval must be at least 10 ms");
  }

  start(): void {
    if (this.timer) return;
    this.service.setSchedulerEnabled(true);
    const delay = this.options.initialDelayMs ?? Math.min(10 * 60_000, this.options.intervalMs);
    this.first = setTimeout(() => { void this.runOnce(); }, delay);
    this.timer = setInterval(() => { void this.runOnce(); }, this.options.intervalMs);
    this.first.unref?.(); this.timer.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
    this.service.setSchedulerEnabled(false);
  }

  /** One pass now. Resolves when it finished; a pass already running is awaited instead of started twice. */
  runOnce(): Promise<void> {
    if (this.running) return this.running;
    const log = this.options.log ?? (() => {});
    this.running = (async () => {
      try {
        const outcome = await this.service.purgeExpired();
        if (outcome.purged.length) log(`[runtime] project purge: removed ${outcome.purged.length} project(s): ${outcome.purged.map(item => item.project_id).join(", ")}`);
        for (const skipped of outcome.skipped) if (skipped.state === "failed") log(`[runtime] project purge: ${skipped.project_id} failed: ${skipped.reason}`);
        if (outcome.deferred === "failed") log("[runtime] project purge: the run failed before it started");
      } catch (error) {
        log(`[runtime] project purge: ${error instanceof Error ? error.message : String(error)}`);
      } finally { this.running = null; }
    })();
    return this.running;
  }
}
