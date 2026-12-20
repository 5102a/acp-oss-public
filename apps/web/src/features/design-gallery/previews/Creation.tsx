import { EditingTimeline } from "../../timeline/EditingTimeline.tsx";
import type { TimelineTrack } from "@acp/contract";
import React, { useState } from "react";
import type { MvStoryboardView, VideoTimelineView } from "@acp/contract/video";
import { Button, MediaFrame, StatusChip } from "../../../design-system/index.ts";
import { StageBar } from "../../music/StageBar.tsx";
import { RejectForm } from "../../music/RejectForm.tsx";
import type { PipelineRejectReason } from "../../music/music-pipeline-client.ts";
import { MvRejectForm } from "../../mv/MvRejectForm.tsx";
import { WizardFooter } from "../../sop-wizard/WizardFooter.tsx";
import { MvTimeline } from "../../sop-wizard/mv/MvTimeline.tsx";
import { effectiveToggles, mergedWarnings } from "../../sop-wizard/mv/mv-wizard-model.ts";
import { TimelineDetails } from "../../video/VideoTimelines.tsx";
import { ImageCandidateCard } from "../../image/ImageCandidateCard.tsx";
import type { PreviewProps } from "../business-model.ts";
import storyboardData from "./storyboard.json";
import { LONG_TEXT, PreviewCase, exampleTitle, usePreviewAction } from "./PreviewCase.tsx";
import "../../music/music-pipeline.css";
import "../../mv/mv-panel.css";
import "../../video/video-workbench.css";
import "../../image/image-workbench.css";
export default function CreationPreview({ module, state }: PreviewProps): JSX.Element {
 const [editTracks, setEditTracks] = useState<TimelineTrack[]>([{ id: "视频轨", kind: "video", clips: [{ id: "镜头一", trim_end_seconds: 4 }, { id: "镜头二", trim_end_seconds: 3 }] }, { id: "字幕轨", kind: "subtitle", clips: [{ id: "字幕", text: "本地布局示例，无媒体请求", at_seconds: 1, duration_seconds: 3 }] }]);
 const busy = state === "busy", { action, feedback } = usePreviewAction();
 const [reasons,setReasons] = useState<PipelineRejectReason[]>([]), [note,setNote] = useState(state === "long" ? LONG_TEXT : "");
 const [draft,setDraft] = useState<Record<string,boolean>>({});
 const storyboard: MvStoryboardView = storyboardData as MvStoryboardView;
 const toggles = effectiveToggles(storyboard,null,draft), warnings = mergedWarnings(storyboard,null,draft);
 if (module === "timeline") return <PreviewCase title="共享剪辑时间轴" components="EditingTimeline, TimelinePreview, Timeline"><EditingTimeline tracks={editTracks} fps={24} locked={state === "busy"} onChange={setEditTracks} /></PreviewCase>;
 if (module === "music") return <><PreviewCase title="制作流水线" components="StageBar, Groove"><StageBar stages={[
 {id:"mastering",label:"母带合成",state:"done",detail:"3 个节点已完成",updated_at:null,owner:"system",last_progress_at:null,stalled:false},
 {id:"model_listening",label:exampleTitle(state,"听审"),state:state === "error" ? "blocked" : "running",detail:state === "error" ? LONG_TEXT : "正在检查发音与音质",updated_at:null,owner:"system",last_progress_at:null,stalled:false},
 {id:"release_package",label:"发行打包",state:"pending",detail:"等待前置阶段完成",updated_at:null,owner:"system",last_progress_at:null,stalled:false}
 ]} /></PreviewCase><PreviewCase title="返修原因表单" components="RejectForm"><RejectForm reasons={reasons} note={note} busy={busy} onToggle={reason=>setReasons(current=>current.includes(reason)?current.filter(item=>item!==reason):[...current,reason])} onNote={setNote} onCancel={()=>{setReasons([]);setNote("");}} onSubmit={action}/></PreviewCase>{feedback}</>;
 if (module === "mv" || module === "sop-wizard") return <><PreviewCase title="镜头、歌词与口型时间轴" components="MvTimeline, MvTimelineLegend, Timeline"><MvTimeline storyboard={storyboard} toggles={toggles} warnings={warnings} readOnly={busy} onToggle={(id,on)=>setDraft(current=>({...current,[id]:on}))}/></PreviewCase><PreviewCase title="镜头返修表单" components="MvRejectForm"><MvRejectForm idPrefix={"gallery-"+module} shots={storyboard.shots.map(shot=>({id:shot.id,hint:state === "long" ? LONG_TEXT : shot.goal_text ?? "镜头内容"}))} busy={busy} submitLabel="提交本地示例" onCancel={action} onSubmit={action}/></PreviewCase>{module === "sop-wizard" && <PreviewCase title="向导步骤操作" components="WizardFooter, ActionBar"><WizardFooter model={{previous:{index:0,label:"制作说明"},readOnly:true,middle:state === "long" ? LONG_TEXT : "只读查看中：没有改变任何东西",primary:{kind:"return_live",label:"返回当前步骤",disabled:false,humanOnly:false},viewNext:null,command:null}} onOpenStep={action} onReturnLive={action}/></PreviewCase>}{feedback}</>;
 if (module === "video") {
 const view: VideoTimelineView = { project_id:"gallery",timeline_id:"gallery-timeline",title:exampleTitle(state,"片段剪辑"),idempotency_key:"gallery",request_sha256:"a".repeat(64),graph_revision:1,
 spec:{width:1920,height:1080,fps:24,duration_seconds:8,audio_mode:"mix",original_song:null,audio_tracks:[],clips:[{position:1,clip_id:"clip1",shot_id:"S1",material_id:"gallery-source",sha256:"a".repeat(64),mime_type:"video/mp4",source:"registered",candidate_node_run_id:null,ownership:"project",selected_at_prepare:false,trim_start_seconds:1,trim_end_seconds:9,timeline_start_seconds:0,source_duration_seconds:10,source_width:1920,source_height:1080,original_audio:"keep",source_audio_seconds:10,frames:null}]},spec_intact:state!=="error",selection_drift:[],export_state:busy?"running":"not_submitted",technical_only:true,notice:"技术导出：选片与导出不代表人类质量认可、定稿或发行授权",exports:[] };
 return <PreviewCase title="时间线与冻结记录" components="TimelineDetails"><TimelineDetails view={view} showEditor={false}/></PreviewCase>;
 }
 return <><PreviewCase title="图片候选与低频记录" components="ImageCandidateCard, ContentCard"><div className="biz-preview-grid">{[0,1].map(index=><ImageCandidateCard key={index} label={exampleTitle(state,"候选 #"+(index+1))} selected={!index} media={<MediaFrame variant="print" ratio="wide"><span className="biz-media-placeholder">本地候选预览</span></MediaFrame>} status={<StatusChip tone={state==="error"?"fail":"done"}>{state==="error"?"生成失败":"生成版本"}</StatusChip>} info={<span className="ds-hint">示例画幅 16:9 · 元数据仅供布局检查</span>} actions={<><Button size="sm" disabled={busy} onClick={action}>继续编辑</Button><Button size="sm" disabled={busy||!index} onClick={action}>设为工作版</Button></>} moreItems={[{key:"reuse",label:"复用提示词与画幅",onSelect:action,disabled:busy}]} details={<p>{LONG_TEXT.repeat(3)}</p>}/>)}</div></PreviewCase>{feedback}</>;
}
