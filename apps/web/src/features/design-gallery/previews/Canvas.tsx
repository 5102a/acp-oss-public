import { QuickSelect } from "../../../design-system/index.ts";
import React, { useState } from "react";
import { Button, Field, StatusIllustration } from "../../../design-system/index.ts";
import { NodeLibraryPanel } from "../../../NodeLibraryPanel.tsx";
import type { CatalogCategory } from "../../../node-catalog.ts";
import { TemplateGallery, TemplateGrid } from "../../../TemplateGallery.tsx";
import { AsrParameterInput } from "../../node-ops/AsrParameterInput.tsx";
import { MediaGeometryControl, DurationControl } from "../../node-ops/GenerationControls.tsx";
import { PortraitReviewDetails } from "../../node-ops/PortraitReviewDetails.tsx";
import { CanvasContextMenu } from "../../canvas/CanvasContextMenu.tsx";
import type { PreviewProps } from "../business-model.ts";
import { LONG_TEXT, PreviewCase, exampleTitle, usePreviewAction } from "./PreviewCase.tsx";
export default function CanvasPreview({module,state}:PreviewProps):JSX.Element {
 const {action,feedback}=usePreviewAction(),[open,setOpen]=useState(false),[menu,setMenu]=useState<{x:number;y:number}|null>(null),[value,setValue]=useState("zh"),[text,setText]=useState(state==="long"?LONG_TEXT:"");
 const [added,setAdded] = useState(0);
 const addNode = () => { setAdded(value => value + 1); action(); };
 const [geometry,setGeometry]=useState({ratio:"16:9",width:1920,height:1080,count:1}),[seconds,setSeconds]=useState(8);
 const categories:CatalogCategory[]=[{key:"material",label:"素材",items:[{key:"material.text",kind:"material",title:exampleTitle(state,"文本素材"),description:state==="long"?LONG_TEXT:"保存可追溯的文字输入",defaultParams:{},ports:[]},{key:"material.image",kind:"material",title:"图片素材",description:"载入或引用主体参考图像",defaultParams:{},ports:[]}]}];
 if(module==="node-ops") return <><PreviewCase title="参数、画幅与时长" components="AsrParameterInput, QuickSelect, MediaGeometryControl, DurationControl"><div className="biz-preview-stack"><Field label="识别语言"><QuickSelect label="识别语言" value={value} choices={[["zh","中文"],["en","英语"]]} onChange={setValue}/></Field><Field label="上下文"><AsrParameterInput port={{port:"context",label:"上下文",type:"scalar.text",direction:"in",required:false,advanced:false,bind:{kind:"widget",node_id:1,widget_index:0}}} value={text} connected={state==="busy"} onChange={setText}/></Field><div className="biz-preview-actions"><MediaGeometryControl {...geometry} onApply={async next=>{setGeometry(next);action();}}/><DurationControl kind="video" seconds={seconds} onApply={async next=>{setSeconds(next);action();}}/></div></div></PreviewCase><PreviewCase title="评审维度与折叠依据" components="PortraitReviewDetails"><PortraitReviewDetails report={{score_range:[72,80],dimension_scores:[{dimension:"composition",label:"构图与主体",weight:20,points:state==="error"?null:16,ratings:[4,4],disagreement:false}],phases:[{phase:"primary",judgment:{score:80,ratings:{composition:{start_sec:0,end_sec:8,evidence:state==="long"?LONG_TEXT:"主体位置清晰",shortfall:"局部信息仍需检查",improvement:"保留主体边界"}}}}]}}/></PreviewCase>{feedback}</>;
 if(module==="canvas" || module==="shared-business") return <><PreviewCase title="节点库与画布菜单" components="NodeLibraryPanel, CanvasContextMenu"><div className="biz-preview-actions"><Button onClick={()=>setOpen(true)}>打开节点库</Button><Button onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();setMenu({x:rect.left,y:rect.bottom+8});}}>打开画布菜单</Button></div>{open&&<NodeLibraryPanel categories={categories} onAddNode={addNode} onClose={()=>setOpen(false)}/>} <p role="status">本地添加回调：{added} 次</p>{menu&&<CanvasContextMenu {...menu} categories={categories} clipboardAvailable={state!=="busy"} canUndo onAddNode={action} onAction={action} onClose={()=>setMenu(null)}/>}</PreviewCase>{feedback}</>;
 const templates = [{id:"gallery-blank",title:exampleTitle(state,"空白画布"),blurb:state==="long"?LONG_TEXT:"从已有基础节点组装工作流",badge:"基础",icon:"spark" as const,payload:{kind:"blank" as const},case_images:[]},{id:"gallery-image",title:"图片创作",blurb:"保留来源与输入，不启动生成",badge:"图片",icon:"image" as const,payload:{kind:"blank" as const},case_images:[]}];
 return <><PreviewCase title="模板选择与工作流入口" components="TemplateGallery, TemplateGrid"><div className="biz-preview-stack"><TemplateGrid templates={templates} onUse={action}/><Button onClick={()=>setOpen(true)}>查看模板选择弹窗</Button></div></PreviewCase><TemplateGallery open={open} templates={templates} onUse={action} onClose={()=>setOpen(false)}/>{state==="error"&&<StatusIllustration kind="error"/>}{feedback}</>;
}
