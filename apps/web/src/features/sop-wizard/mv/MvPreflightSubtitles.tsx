import { Card, Button, Select, VideoPlayer } from "../../../design-system/index.ts";
import { useState } from "react";
import { MV_PREFLIGHT_SUBTITLES } from "@acp/contract/subtitle-styles";
import type { MvStoryboardView } from "@acp/contract/video";

import { MediaInfoBadge } from "../../../MediaInfoBadge.tsx";
import { materialDownloadUrl } from "../../../api.ts";
import { defaultMvClient } from "../../mv/mv-client.ts";
import { longestSubtitleFragment } from "../../mv/mv-model.ts";
import { SubtitlePositionEditor } from "../../video/SubtitlePositionEditor.tsx";
import "../../video/subtitle-styles.css";

export function MvPreflightSubtitles({ storyboard, onReady }: { storyboard: MvStoryboardView; onReady: (ready: boolean) => void }): JSX.Element {
  const [shotId, setShotId] = useState(storyboard.shots[0]?.id ?? "");
  const [animation, setAnimation] = useState(0), [size, setSize] = useState<{ width: number; height: number }>();
  const [imageReady, setImageReady] = useState(false), [animationReady, setAnimationReady] = useState(false);
  const shot = storyboard.shots.find(s => s.id === shotId), style = MV_PREFLIGHT_SUBTITLES;
  const text = longestSubtitleFragment(storyboard.shots);
  return <Card as="section" variant="block" className="ds-stack mvw-card" aria-label="首帧字幕实际预览"><h4>首帧字幕实际预览</h4>
    <p>本次使用动态艺术字「软锋圆角」：垂直85%，字号54。逐镜查看人物特写、手部和最长歌词；不是生成模型，不修改首帧原图。</p>
    <Select aria-label="字幕预览镜头" value={shotId} onValueChange={setShotId}>{storyboard.shots.map(s => <option key={s.id} value={s.id}>{s.id} · {s.goal_text}</option>)}</Select>
    <SubtitlePositionEditor aspect={storyboard.aspect} position={style} fontSize={style.font_size} disabled onChange={() => undefined} onFontSizeChange={() => undefined}
      poster={shot?.keyframe ? materialDownloadUrl(shot.keyframe.material_id) : undefined} url={defaultMvClient.subtitlePositionPreviewUrl(style.style_id, storyboard.aspect, text, style)} onPreviewError={failed => { setImageReady(!failed); onReady(!failed && animationReady); }} />
    {shot?.keyframe && <MediaInfoBadge materialId={shot.keyframe.material_id} kind="image" />}
    <Button onClick={() => { setAnimation(n => n + 1); setAnimationReady(false); onReady(false); }}>预览本次动态歌词</Button>
    {animation > 0 && <div className="mvw-preflight-animation"><VideoPlayer key={animation} src={defaultMvClient.subtitlePositionPreviewUrl(style.style_id, storyboard.aspect, text, style, "mp4")} muted autoPlay aria-label="前置验收动态歌词预览"
      onLoadedData={e => { setSize({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight }); setAnimationReady(true); onReady(imageReady); }} onError={() => { setAnimationReady(false); onReady(false); }} />
      <MediaInfoBadge kind="video" browserSize={size} /></div>}
  </Card>;
}
