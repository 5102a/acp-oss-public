import { Inline } from "../../design-system/index.ts";
import { useEffect, useState } from "react";
import { api, formatApiError, materialDownloadUrl } from "../../api.ts";

export function asrHasContextEchoWarning(content: string | undefined): boolean {
  if (!content) return false;
  try {
    const record = JSON.parse(content) as { warnings?: unknown; metadata?: { warnings?: unknown }; raw_result?: { warnings?: unknown } };
    return [record.warnings, record.metadata?.warnings, record.raw_result?.warnings]
      .some((warnings) => Array.isArray(warnings) && warnings.includes("possible_context_echo"));
  } catch { return false; }
}

export function AsrWorkflowResults({ projectId, nodeId, refreshKey }: { projectId: string; nodeId: string; refreshKey: string }): JSX.Element {
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [contents, setContents] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [possibleContextEcho, setPossibleContextEcho] = useState(false);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setOutputs({}); setContents({}); setError(""); setPossibleContextEcho(false);
    void api.getLatestNodeRun(projectId, nodeId).then(async (run) => {
      if (!run || run.stale || run.status !== "succeeded") return;
      const reads = await Promise.allSettled(["text", "srt", "transcript_json"].filter((port) => run.outputs[port]).map(async (port) => {
        const response = await fetch(materialDownloadUrl(run.outputs[port]!), { signal: controller.signal });
        if (!response.ok) throw new Error(`无法读取${port === "srt" ? "SRT 字幕" : port === "transcript_json" ? "识别记录" : "转写文本"}：HTTP ${response.status}`);
        const content = await response.text();
        return [port, content] as const;
      }));
      if (active) {
        const entries = reads.flatMap((read) => read.status === "fulfilled" ? [read.value] : []);
        setOutputs(run.outputs);
        setContents(Object.fromEntries(entries.filter(([port]) => port !== "transcript_json")));
        setPossibleContextEcho(asrHasContextEchoWarning(entries.find(([port]) => port === "transcript_json")?.[1]));
        const failed = reads.find((read) => read.status === "rejected");
        if (failed?.status === "rejected") setError(`读取识别产物失败：${formatApiError(failed.reason)}`);
      }
    }).catch((cause) => { if (active) setError(`读取识别产物失败：${formatApiError(cause)}`); });
    return () => { active = false; controller.abort(); };
  }, [projectId, nodeId, refreshKey]);
  return <section className="nop-asr-results" aria-label="语音识别真实产物">
    <div className="nop-section-title"><span>识别产物</span></div>
    {error && <p className="nop-popover-error" role="alert">{error}</p>}
    {possibleContextEcho && <p className="routing-warning" role="status">识别结果可能包含上下文内容，请对照原音轨校对。</p>}
    {!Object.keys(outputs).length && !error && <p className="nop-fallback-text">连接音频或视频输入并运行后，在这里查看转写文本与字幕。</p>}
    {([ ["text", "转写文本"], ["srt", "SRT 字幕"], ["transcript_json", "分段时间与识别记录"] ] as const).map(([port, name]) => outputs[port] ? <article key={port} className="nop-asr-result">
      <Inline justify="between"><strong>{name}</strong><a href={materialDownloadUrl(outputs[port]!)} download={`${nodeId}.${port === "srt" ? "srt" : port === "text" ? "txt" : "json"}`} aria-label={`下载${name}`}>下载</a></Inline>
      {port === "srt" && <small>字幕时间来自语音分段，正式使用前请校对。</small>}
      {contents[port] !== undefined && <pre>{contents[port]!.slice(0, 6000)}</pre>}
      {(contents[port]?.length ?? 0) > 6000 && <small>当前预览前 6000 个字符，下载文件包含完整内容。</small>}
    </article> : null)}
  </section>;
}
