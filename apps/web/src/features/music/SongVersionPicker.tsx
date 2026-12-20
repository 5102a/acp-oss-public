import { Select } from "../../design-system/index.ts";
import { AudioPlayer } from "../../design-system/MediaPlayer.tsx";
import { useEffect, useRef, useState } from "react";
import type { LyricsFidelityResult, Song, SongVersion, SongVersionImportStatus, SongVersionFreshObservation } from "@acp/contract/music";
import { formatApiError, materialDownloadUrl } from "../../api.ts";
import { MusicSongClient } from "./music-song-client.ts";
import { UiIcon } from "../../UiIcon.tsx";
import { Button, Textarea } from "../../design-system/index.ts";
import { candidateLyricsReport, lyricsPassReference, MusicLyricsClient, versionFinalAudio } from "./music-lyrics-client.ts";
import { MusicSongPackageClient, songPackagePermissions, songPackageErrorMessage } from "./music-song-package-client.ts";
import { SongVersionPackageTools, SongVersionHistoricalNotice, SongVersionFreshObservationNotice } from "./SongVersionPackageTools.tsx";
import { LyricsFidelityResults } from "./LyricsFidelityResults.tsx";

const client = new MusicSongClient();
const lyricsClient = new MusicLyricsClient();
const packageClient = new MusicSongPackageClient();
export function SongVersionPicker({ projectId }: { projectId: string }): JSX.Element {
  const [songs, setSongs] = useState<Song[]>([]), [songId, setSongId] = useState("");
  const [versions, setVersions] = useState<SongVersion[]>([]);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [reason, setReason] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [lyricsReports, setLyricsReports] = useState<Record<string, LyricsFidelityResult[]>>({});
  const [checkingVersion, setCheckingVersion] = useState("");
  const [packageStatuses, setPackageStatuses] = useState<Record<string,SongVersionImportStatus>>({});
  const [packageNotice, setPackageNotice] = useState("");
  const [freshObservations,setFreshObservations]=useState<Record<string,SongVersionFreshObservation[]>>({});
  const context = useRef(""); context.current = `${projectId}/${songId}`;
  const reportReads = useRef<Record<string, number>>({});
  const song = songs.find((item) => item.song_id === songId);
  useEffect(() => { setSongs([]); setSongId(""); setVersions([]); setError(""); setExpanded(false); setBusy(false); setCheckingVersion(""); setPackageNotice(""); setPackageStatuses({}); setFreshObservations({}); }, [projectId]);
  useEffect(() => {
    let active = true;
    void client.list(projectId).then((items) => { if (active) { setSongs(items); setSongId((current) => items.some((item) => item.song_id === current) ? current : items[0]?.song_id ?? ""); } }).catch((cause) => { if (active) setError(formatApiError(cause)); });
    return () => { active = false; };
  }, [projectId, refresh]);
  useEffect(() => {
    let active = true; setVersions([]); setReason(""); setLyricsReports({}); setPackageStatuses({}); setFreshObservations({}); setCheckingVersion(""); setBusy(false);
    if (songId) void client.versions(songId).then((items) => { if (active) setVersions(items); }).catch((cause) => { if (active) setError(formatApiError(cause)); });
    return () => { active = false; };
  }, [songId, refresh]);
  useEffect(() => {
    let active=true;
    for(const version of versions) void (async()=>{
      const status=await packageClient.status(songId,version.version_id);
      const ticket=reportReads.current[version.version_id]=(reportReads.current[version.version_id]??0)+1;
      let reports:LyricsFidelityResult[]=[],observations:SongVersionFreshObservation[]=[];
      if(status.historical_import){
        const [review,currentObservation]=await Promise.all([packageClient.readCurrentReview(version,status),packageClient.listFreshObservations(version,status)]);
        reports=review.reports;observations=currentObservation;
      }else if(version.lyrics&&versionFinalAudio(version))reports=await client.lyricsReports(songId,version.version_id);
      if(!active||reportReads.current[version.version_id]!==ticket)return;
      setLyricsReports((current)=>({...current,[version.version_id]:reports}));
      setFreshObservations((current)=>({...current,[version.version_id]:observations}));
      setPackageStatuses((current)=>({...current,[version.version_id]:status}));
    })().catch((cause)=>{if(active)setError(formatApiError(cause));});
    return()=>{active=false;};
  },[songId,versions]);
  const importPackage = async (file:File) => {
    const scopeProject=projectId;
    setBusy(true);setError("");setPackageNotice("");
    try {
      const receipt=await packageClient.importFile(file);
      if (!context.current.startsWith(`${scopeProject}/`)) return;
      if(receipt.status==="failed"){setError("版本包恢复未通过校验，暂不能使用。");return;}
      setPackageNotice(receipt.source_project_id===projectId ? "版本与素材已恢复为历史记录，尚未通过当前环境验收；未自动选版或定稿。" : "版本与素材已恢复到原所属项目。请在项目列表打开恢复项目查看；未自动选版或定稿。");
      if(receipt.source_project_id===projectId)setRefresh((value)=>value+1);
    }catch(cause){if(context.current.startsWith(`${scopeProject}/`))setError(songPackageErrorMessage(cause));}
    finally{if(context.current.startsWith(`${scopeProject}/`))setBusy(false);}
  };
  const downloadPackage = async (version:SongVersion) => {
    const scope=context.current;setBusy(true);setError("");
    try{await packageClient.download(version);}catch(cause){if(context.current===scope)setError(songPackageErrorMessage(cause));}
    finally{if(context.current===scope)setBusy(false);}
  };
  const revalidatePackage = async (version:SongVersion) => {
    const status=packageStatuses[version.version_id];if(!status?.import_id)return;
    const scope=context.current;setBusy(true);setError("");
    try{
      const receipt=await packageClient.revalidate(status.import_id,version.version_id);
      const [fresh,review]=await Promise.all([packageClient.status(songId,version.version_id),packageClient.readCurrentReview(version,status)]);
      if(context.current!==scope)return;
      setPackageStatuses((current)=>({...current,[version.version_id]:fresh}));
      setLyricsReports((current)=>({...current,[version.version_id]:review.reports}));
      setPackageNotice(receipt.revalidation_result.integrity==="failed" ? "恢复版本的完整性检查未通过，暂不能使用。" : fresh.requires_revalidation ? "恢复内容已检查，仍需在当前环境重新核验；历史验收不能直接用于定稿。本次未启动推理。" : "恢复内容已完成规则复核；是否选用或定稿仍需单独确认。本次未启动推理。");
    }catch(cause){if(context.current===scope)setError(songPackageErrorMessage(cause));}
    finally{if(context.current===scope)setBusy(false);}
  };
  const freshLyrics = async (version:SongVersion) => {
    const status=packageStatuses[version.version_id];if(!status||!songPackagePermissions(status).canFreshObserve)return;
    const scope=context.current;reportReads.current[version.version_id]=(reportReads.current[version.version_id]??0)+1;
    setCheckingVersion(version.version_id);setBusy(true);setError("");
    setLyricsReports((current)=>({...current,[version.version_id]:[]}));
    try{
      const checked=await packageClient.freshLyrics(version,status);
      if(context.current!==scope)return;
      setFreshObservations((current)=>({...current,[version.version_id]:checked.observations}));
      setPackageStatuses((current)=>({...current,[version.version_id]:checked.status}));
      setLyricsReports((current)=>({...current,[version.version_id]:checked.reports}));
    }catch(cause){if(context.current===scope)setError("重新识别请求未完成，请读取当前核验状态；不会自动重发。"+formatApiError(cause));}
    finally{if(context.current===scope){setCheckingVersion("");setBusy(false);}}
  };
  const readFreshStatus = async (version:SongVersion) => {
    const status=packageStatuses[version.version_id];if(!status)return;
    const scope=context.current;setBusy(true);setError("");
    try{
      const [observations,currentStatus,review]=await Promise.all([packageClient.listFreshObservations(version,status),packageClient.status(songId,version.version_id),packageClient.readCurrentReview(version,status)]);
      if(context.current!==scope)return;
      setFreshObservations((current)=>({...current,[version.version_id]:observations}));
      setPackageStatuses((current)=>({...current,[version.version_id]:currentStatus}));
      setLyricsReports((current)=>({...current,[version.version_id]:review.reports}));
    }catch(cause){if(context.current===scope)setError(formatApiError(cause));}finally{if(context.current===scope)setBusy(false);}
  };
  const unresolvedFresh = (versionId:string)=>(freshObservations[versionId]??[]).some(item=>["submitting","submission_unknown"].includes(item.status));
  const checkLyrics = async (version: SongVersion) => {
    if(!songPackagePermissions(packageStatuses[version.version_id]).canCheckLyrics){setError("历史恢复版本需先在当前环境重新核验，不能复用归档任务启动识别");return;}
    const scope = context.current;
    reportReads.current[version.version_id] = (reportReads.current[version.version_id] ?? 0) + 1;
    setCheckingVersion(version.version_id); setBusy(true); setError("");
    try {
      const result = await lyricsClient.check(version);
      if (context.current !== scope) return;
      setLyricsReports((current) => ({ ...current, [version.version_id]: [...(current[version.version_id] ?? []), result] }));
    } catch (cause) { if (context.current === scope) setError(formatApiError(cause)); }
    finally { if (context.current === scope) { setCheckingVersion(""); setBusy(false); } }
  };
  const update = async (version: SongVersion, finalize: boolean) => {
    if (!song) return;
    setBusy(true); setError("");
    try {
      const permission=songPackagePermissions(packageStatuses[version.version_id]);
      if(finalize?(!permission.canFinalize||unresolvedFresh(version.version_id)):!permission.canSelect)throw new Error("当前版本尚未通过恢复状态核验，暂不能选用或定稿");
      const audio = versionFinalAudio(version);
      const lyricsReport = lyricsPassReference(version, lyricsReports[version.version_id] ?? []);
      if (finalize && (!audio || !reason.trim())) throw new Error("请先试听当前版本，并填写定稿依据");
      const updated = finalize ? await client.finalize(songId, { version_id: version.version_id, expected_revision: song.revision, acceptance: { kind: "human", reviewer: "当前创作人", reason: reason.trim(), candidate: { material_id: audio!.material_id, sha256: audio!.sha256 }, audio_role: audio!.role === "master" ? "master" : "audio", ...(lyricsReport ? { lyrics_fidelity_report: lyricsReport } : {}) } }) : await client.select(songId, { version_id: version.version_id, expected_revision: song.revision });
      setSongs((current) => current.map((item) => item.song_id === updated.song_id ? updated : item));
    } catch (cause) { setError(formatApiError(cause)); }
    finally { setBusy(false); }
  };
  return <section className="nop-asr-results nop-music-versions" aria-label="歌曲版本选定">
    <div className="nop-music-summary"><Button size="sm" className="nop-music-toggle" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}><UiIcon name="music" size={14} /><span>歌曲版本{song ? ` · ${song.brief.title}` : ""}{versions.length ? ` · ${versions.length} 个` : ""}</span><UiIcon name={expanded ? "chevronUp" : "chevronDown"} size={12} /></Button><Button size="sm" aria-label="刷新歌曲版本" disabled={busy} onClick={() => setRefresh((n) => n + 1)}><UiIcon name="rotateCw" size={12} />刷新</Button></div>
    {error && <p role="alert">{error}</p>}
    {expanded && <><SongVersionPackageTools busy={busy} onImport={importPackage}/>{packageNotice&&<p role="status" className="nop-fallback-text">{packageNotice}</p>}{(!songs.length ? <p className="nop-fallback-text">歌曲入库后，可在这里试听、选版与定稿。</p> : <>
      <Select aria-label="选择歌曲" value={songId} disabled={busy} onValueChange={setSongId}>{songs.map((item) => <option value={item.song_id} key={item.song_id}>{item.brief.title}</option>)}</Select>
      {versions.map((version) => <article className="nop-asr-result" key={version.version_id}>
        <header><strong>v{version.version} · {version.brief.title}</strong><span>{packageStatuses[version.version_id]?.historical_import ? packageStatuses[version.version_id].requires_revalidation ? "历史来源 · 待重新核验" : "历史来源 · 已重新核验" : !version.assets.some((asset) => asset.role === "audio" || asset.role === "original_audio" || asset.role === "master") ? "规划版本 · 尚无音频" : song?.finalized_version_id === version.version_id && song.finalization?.kind === "human" ? "已定稿" : song?.selected_version_id === version.version_id ? "当前选定" : "候选"}</span></header>
        <small>{version.brief.language} · {version.brief.style}</small>
        {version.assets.filter((asset) => asset.role === "audio" || asset.role === "original_audio" || asset.role === "master").map((asset) => <div key={`${asset.role}:${asset.label}`}><strong>{asset.role === "original_audio" || asset.label === "original_audio" ? "完整原始音频" : asset.role === "master" ? "母带" : "交付音频"}</strong><AudioPlayer  preload="none" src={materialDownloadUrl(asset.material_id)} /><a href={materialDownloadUrl(asset.material_id)} download>下载音频</a></div>)}
        <small>{version.assets.length}份工件 · 可随完整版本包保存</small>
        <div className="nop-music-summary"><Button size="sm" disabled={busy} onClick={()=>void downloadPackage(version)}><UiIcon name="download" size={12}/>下载完整版本包</Button>{packageStatuses[version.version_id]?.historical_import&&<Button size="sm" disabled={busy} onClick={()=>void revalidatePackage(version)}><UiIcon name="check" size={12}/>复核恢复内容</Button>}</div>
        <SongVersionHistoricalNotice status={packageStatuses[version.version_id]}/>{(freshObservations[version.version_id]??[]).map(item=><SongVersionFreshObservationNotice key={item.observation_id} observation={item}/>)}
        {version.lyrics && versionFinalAudio(version) && <>
          {packageStatuses[version.version_id]?.historical_import ? <>
            <Button size="sm" disabled={busy || !songPackagePermissions(packageStatuses[version.version_id]).canFreshObserve || unresolvedFresh(version.version_id)} onClick={()=>void freshLyrics(version)}><UiIcon name={checkingVersion===version.version_id?"rotateCw":"audio"} size={12}/>{checkingVersion===version.version_id?"正在重新识别并核验…":"重新识别并核验"}</Button>
            {songPackagePermissions(packageStatuses[version.version_id]).canFreshObserve&&<Button size="sm" disabled={busy} onClick={()=>void readFreshStatus(version)}><UiIcon name="rotateCw" size={12}/>读取核验状态</Button>}
            <small>{packageStatuses[version.version_id]?.can_observe ? "明确点击将执行一次当前环境的新识别，不复用归档识别；未知提交仅查询，不自动重发。" : "此版本尚无可供演唱歌词核验的音频，不会启动识别。"}</small>
          </> : <><Button size="sm" disabled={busy || !songPackagePermissions(packageStatuses[version.version_id]).canCheckLyrics} onClick={() => void checkLyrics(version)}><UiIcon name={checkingVersion === version.version_id ? "rotateCw" : "check"} size={12} />{checkingVersion === version.version_id ? "正在检查歌词…" : "检查歌词"}</Button><small>复用已登记的同音频识别；没有记录时执行真实语音识别。</small></>}
          <LyricsFidelityResults result={candidateLyricsReport(version, lyricsReports[version.version_id] ?? [])} />
        </>}
        <Button size="sm" disabled={busy || !songPackagePermissions(packageStatuses[version.version_id]).canSelect || song?.selected_version_id === version.version_id} onClick={() => void update(version, false)}><UiIcon name="check" size={12} />选用此版本</Button>
        {song?.selected_version_id === version.version_id && song.finalized_version_id !== version.version_id && version.assets.some((asset) => asset.role === "audio" || asset.role === "master") && <><Textarea aria-label="歌曲定稿依据" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="实际试听后，记录歌词、风格、完整收尾和已知问题" /><Button size="sm" disabled={busy || unresolvedFresh(version.version_id) || !songPackagePermissions(packageStatuses[version.version_id]).canFinalize || !reason.trim()} onClick={() => void update(version, true)}><UiIcon name="check" size={12} />确认此版本定稿</Button></>}
      </article>)}
    </>)}</>}
  </section>;
}
