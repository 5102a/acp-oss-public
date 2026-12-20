import { AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import { useEffect, useState } from "react";
import { UiIcon } from "../../UiIcon.tsx";
import { materialDownloadUrl } from "../../api.ts";
import { readMusicArtifactPreview } from "./music-artifacts.ts";

export function MusicNodePreview({ abcMaterialId, audioMaterialId }: { abcMaterialId?: string; audioMaterialId?: string }): JSX.Element {
  const [abc, setAbc] = useState("");
  useEffect(() => {
    const controller = new AbortController(); setAbc("");
    if (abcMaterialId) void fetch(materialDownloadUrl(abcMaterialId), { signal: controller.signal }).then(readMusicArtifactPreview).then((content) => {
      if (!controller.signal.aborted) setAbc(content.split(/\r?\n/).slice(0, 7).join("\n"));
    }).catch(() => { /* The full artifact remains available in the inspector. */ });
    return () => controller.abort();
  }, [abcMaterialId]);
  return <div className="comfy-music-preview" aria-label={audioMaterialId ? "歌曲结果" : "原创计划预览"}>
    <div className="comfy-music-preview-heading"><UiIcon name="music" size={24} /><span>{audioMaterialId ? "歌曲版本" : "ABC谱面"}</span></div>
    {abc ? <pre aria-label="ABC谱面预览">{abc}</pre> : <span className="comfy-music-preview-hint">{abcMaterialId ? "已登记谱面 · 打开工件检查" : "运行后查看谱面与计划包"}</span>}
    {audioMaterialId && <AudioPlayer className="nodrag nopan"  preload="none" aria-label="歌曲试听" src={materialDownloadUrl(audioMaterialId)} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} />}
  </div>;
}
