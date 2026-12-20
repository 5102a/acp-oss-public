import { AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import { useEffect, useRef, useState } from "react";
import { api, formatApiError, materialDownloadUrl } from "../../api.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { Button } from "../../design-system/index.ts";
import { MUSIC_ARTIFACT_LABELS, MUSIC_TEXT_ARTIFACTS, readMusicArtifactPreview } from "./music-artifacts.ts";

export function MusicWorkflowResults({ projectId, nodeId, refreshKey }: { projectId: string; nodeId: string; refreshKey: string }): JSX.Element {
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [contents, setContents] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const scope = useRef(0);
  useEffect(() => { setExpanded(false); }, [projectId, nodeId]);
  useEffect(() => {
    let active = true; const controller = new AbortController(); scope.current++;
    setOutputs({}); setContents({}); setErrors({});
    void api.getLatestNodeRun(projectId, nodeId).then((run) => {
      if (!active || !run || run.stale || run.status !== "succeeded") return;
      setOutputs(Object.fromEntries(Object.entries(run.outputs).filter(([role]) => role in MUSIC_ARTIFACT_LABELS)));
    }).catch((cause) => { if (active) setErrors({ run: formatApiError(cause) }); });
    return () => { active = false; scope.current++; controller.abort(); };
  }, [projectId, nodeId, refreshKey, refresh]);
  const inspect = async (role: string) => {
    const ticket = scope.current;
    try {
      const content = await readMusicArtifactPreview(await fetch(materialDownloadUrl(outputs[role]!)));
      if (scope.current !== ticket) return;
      setContents((current) => ({ ...current, [role]: content }));
      setErrors((current) => { const next = { ...current }; delete next[role]; return next; });
    } catch (cause) { if (scope.current === ticket) setErrors((current) => ({ ...current, [role]: formatApiError(cause) })); }
  };
  return <section className="nop-asr-results nop-music-results" aria-label="音乐真实工件">
    <div className="nop-music-summary"><Button size="sm" className="nop-music-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}><UiIcon name="folderOpen" size={14} /><span>音乐工件 · {Object.keys(outputs).length} 份</span><UiIcon name={expanded ? "chevronUp" : "chevronDown"} size={12} /></Button><Button size="sm" aria-label="刷新音乐工件" onClick={() => setRefresh((n) => n + 1)}><UiIcon name="rotateCw" size={12} />刷新</Button></div>
    {errors.run && <p role="alert">{errors.run}</p>}
    {expanded && !Object.keys(outputs).length && !errors.run && <p className="nop-fallback-text">成功任务的谱面、计划包和音频会显示在这里。</p>}
    {expanded && Object.entries(outputs).map(([role, id]) => <article className="nop-asr-result" key={role}>
      <header><strong>{MUSIC_ARTIFACT_LABELS[role]}</strong><a className="ds-btn is-sm" href={materialDownloadUrl(id)} download aria-label={`下载${MUSIC_ARTIFACT_LABELS[role]}`}><UiIcon name="download" size={12} />下载</a></header>
      {role === "audio" || role === "original_audio" ? <AudioPlayer  preload="none" src={materialDownloadUrl(id)} aria-label={`${MUSIC_ARTIFACT_LABELS[role]}试听`} /> : MUSIC_TEXT_ARTIFACTS.has(role) ? <Button size="sm" onClick={() => void inspect(role)} aria-label={`检查${MUSIC_ARTIFACT_LABELS[role]}`}><UiIcon name="eye" size={12} />检查内容</Button> : <small>{role.endsWith("bundle") ? "计划包可作为后续渲染输入。" : "数值工件可下载检查。"}</small>}
      {role === "original_audio" && <small>模型完整源音频；与可选截取的交付音频分别保存。</small>}
      {contents[role] !== undefined && <pre>{contents[role]}</pre>}
      {errors[role] && <p role="alert">{errors[role]}</p>}
    </article>)}
  </section>;
}
