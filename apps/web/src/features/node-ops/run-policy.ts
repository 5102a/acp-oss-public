export function isRunnableNodeKind(node: { kind?: string; params?: Record<string, unknown> } | null | undefined): boolean {
  if (!node) return false;
  const kind = String(node.kind ?? "");
  const params = (node.params ?? {}) as Record<string, unknown>;
  const typeId = String(params.type_id ?? "");
  const mode = String(params.mode ?? "");

  if (kind === "pipeline" || kind === "workflow" || kind === "stage_gate") return true;
  if (kind === "delivery" && typeId === "delivery.platform") return true;
  if (kind === "agent" && ["agent.writer", "agent.judge", "agent.stylist", "agent.director", "agent.browser"].includes(typeId)) return true;
  if (kind === "subject" && typeId === "subject.profile") return true;
  if (kind === "assembly" && typeId === "creative.timeline") return true;
  if (kind === "tool") {
    const executableToolTypes = new Set([
      "tool.image.grid", "tool.image.collage", "tool.image.crop_resize",
      "tool.image.upscale", "tool.image.remove_bg", "tool.image.erase",
      "tool.image.inpaint", "tool.image.outpaint", "tool.video.frames",
      "tool.video.trim", "tool.video.extract_audio", "tool.audio.trim", "tool.audio.master",
      "tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy", "tool.music.instrumental_score"
    ]);
    return executableToolTypes.has(typeId);
  }
  if (kind === "material") {
    if (typeId === "material.image" && ["text_to_image", "image_to_image", "image_edit"].includes(mode)) return true;
    if (typeId === "material.audio" && ["tts", "music"].includes(mode)) return true;
    if (typeId === "material.video" && mode === "first_frame_to_video") return true;
  }
  return false;
}

export function isLocalForegroundNode(node: { kind: string; params: Record<string, unknown> }, draft: Record<string, unknown> = node.params): boolean {
  const params = { ...node.params, ...draft };
  // Cloud is the default: only a node that explicitly names the local GPU runs in the foreground there.
  const backend = String(params.preferred_backend ?? params.backend ?? "runninghub");
  if (backend !== "comfyui" && backend !== "local") return false;
  const type = String(params.type_id ?? "");
  const mode = String(params.mode ?? "");
  if (node.kind === "workflow" || node.kind === "pipeline" || type === "agent.stylist") return true;
  if (["tool.image.upscale", "tool.image.remove_bg", "tool.image.inpaint", "tool.image.outpaint"].includes(type)) return true;
  return node.kind === "material" && (
    type === "material.image" && ["text_to_image", "image_to_image", "image_edit"].includes(mode) ||
    type === "material.video" && mode === "first_frame_to_video" ||
    type === "material.audio" && mode === "music"
  );
}

export type NodeRunTicket = { scope: string; generation: number };

/** Local new runs supersede prior UI requests. Cloud runs are admitted once until they settle. */
export class NodeRunGuard {
  private scope = "";
  private generation = 0;
  private running = false;
  select(scope: string): void {
    if (scope !== this.scope) { this.scope = scope; this.generation++; this.running = false; }
  }
  begin(scope: string, allowPreempt: boolean): NodeRunTicket | null {
    this.select(scope);
    if (this.running && !allowPreempt) return null;
    this.running = true;
    return { scope, generation: ++this.generation };
  }
  isCurrent(ticket: NodeRunTicket): boolean { return ticket.scope === this.scope && ticket.generation === this.generation; }
  capture(): NodeRunTicket { return { scope: this.scope, generation: this.generation }; }
  finish(ticket: NodeRunTicket): boolean {
    if (!this.isCurrent(ticket)) return false;
    this.running = false;
    return true;
  }
  invalidate(): void { this.generation++; this.running = false; }
}
