import {useRef} from "react";
import {UiIcon} from "../../UiIcon.tsx";
import { Button } from "../../design-system/index.ts";
import type {SongVersionImportStatus,SongVersionFreshObservation} from "@acp/contract/music";

/** Choosing a file is the sole trigger; mounting this UI never imports or renders. */
export function SongVersionPackageTools({busy,onImport}:{busy:boolean;onImport:(file:File)=>Promise<void>}):JSX.Element {
  const input=useRef<HTMLInputElement>(null);
  return <section aria-label="完整歌曲版本包">
    <div className="nop-music-summary"><Button size="sm" disabled={busy} onClick={()=>input.current?.click()}><UiIcon name="upload" size={12}/>恢复导入版本包</Button>
      <input ref={input} aria-label="选择歌曲版本包" type="file" accept=".json,application/vnd.acp.song-version-package+json" hidden disabled={busy} onChange={(event)=>{const file=event.target.files?.[0];event.target.value="";if(file)void onImport(file);}}/>
    </div>
    <small>完整包保存版本、素材与历史证据。已有项目或版本存在冲突时会停止恢复，不覆盖现有内容。</small>
    <p className="nop-fallback-text">恢复导入仅保留历史记录，不自动选版、定稿或启动推理。历史验收需在当前环境重新核验。</p>
  </section>;
}
export function SongVersionHistoricalNotice({status}:{status:SongVersionImportStatus|undefined}):JSX.Element|null{
  if(!status?.historical_import)return null;
  return <p className="nop-fallback-text">{status.requires_revalidation ? "历史来源 · 仍待当前环境核验。" : "历史来源 · 已完成当前环境重新核验。"}{status.archived_finalized ? "归档时曾定稿；" : status.archived_selected ? "归档时曾选定；" : ""}归档验收不能代替当前核验。复核恢复内容只运行规则检查；重新识别仅在明确点击后执行。</p>;
}
export function SongVersionFreshObservationNotice({observation}:{observation:SongVersionFreshObservation|undefined}):JSX.Element|null{
  if(!observation)return null;
  const label=observation.method==="r2t2"?"语音识别":"原音复核";
  const text=observation.status==="submitting"?`${label}请求仍在处理中，请读取核验状态。`:observation.status==="submission_unknown"?`${label}提交结果未确认，不会自动重发，请读取核验状态。`:observation.status==="failed"?`${label}失败，尚未通过歌词核验。`:`当前环境${label}已完成，歌词是否一致以规则复核结果为准。`;
  return <p role="status" className="nop-fallback-text">{text}</p>;
}
