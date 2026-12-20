export const MUSIC_ARTIFACT_LABELS: Record<string, string> = {
  audio: "交付音频", original_audio: "完整原始音频", abc: "ABC谱面", plan: "原创计划", abc_tokens: "谱面数值序列", prefix: "生成前缀",
  config: "生成参数", models: "模型标识", integrity: "完整性清单", worker_status: "真实执行回执", plan_bundle: "可复用原生计划包",
  native_bundle: "完整原生工件包", semantic_tokens: "语义序列", audio_latent: "音频潜变量", result: "原生结果记录", request: "任务请求", manifest: "平台工件清单",
};
export const MUSIC_TEXT_ARTIFACTS = new Set(["abc", "plan", "config", "models", "integrity", "worker_status", "result", "request", "manifest"]);
export function isMusicJobIOSchema(io: { outputs?: Array<{ port: string }> } | undefined): boolean {
  return ["abc", "plan_bundle", "integrity", "worker_status"].every((port) => io?.outputs?.some((entry) => entry.port === port));
}
export function musicPortLabel(name: string): string {
  return ({ style: "音乐风格", lyrics: "分段歌词", seed: "种子", cfg_scale: "提示遵循强度（CFG）", duration_seconds: "交付时长", edited_abc: "修改后ABC", abc: "ABC谱面", plan_bundle: "计划包" } as Record<string, string>)[name] ?? MUSIC_ARTIFACT_LABELS[name] ?? name;
}
/** View projection only: keep connected handles visible and preserve every contract port on expansion. */
export function visibleMusicPorts<T extends { name: string; direction: string; id?: string }>(ports: readonly T[], direction: "in" | "out", connected: readonly string[] = [], expanded = false): T[] {
  const primary = direction === "out" ? ["audio", "abc", "plan_bundle"] : ["style", "lyrics", "plan_bundle", "edited_abc"];
  return ports.filter((port) => port.direction === direction && (expanded || primary.includes(port.name) || connected.includes(port.id ?? port.name)));
}
export function musicVersionCount(count: number, hasAudio: boolean): string {
  return count > 0 ? `${count} ${hasAudio ? "个版本" : "份计划"}` : "历史";
}
/** Display only. Keep exact downloaded artifacts untouched; internal paths do not enter UI previews. */
export function musicArtifactPreview(content: string): string {
  const redact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /(?:^|_)(?:path|dir|directory|root|file_path|output_dir|python|exe)(?:$|_)/i.test(key) ? "[内部文件引用]" : redact(item)]));
    return typeof value === "string" ? value.replace(/(?:[A-Za-z]:[\\/]|\/home\/|\/tmp\/|\/workspace\/)[^\s"'<>]*/g, "[内部文件引用]") : value;
  };
  try { return JSON.stringify(redact(JSON.parse(content)), null, 2); }
  catch { return String(redact(content)); }
}
export async function readMusicArtifactPreview(response: Response, limit = 64 * 1024): Promise<string> {
  if (!response.ok) throw new Error(`工件读取失败：HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("工件响应没有可读取内容");
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel(); throw new Error("工件较大，请下载完整文件检查；当前预览上限64KiB"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return musicArtifactPreview(new TextDecoder().decode(bytes));
}
