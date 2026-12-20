"""Project H3 parser, based on MiniMaxAI's Base and Ref writing guides.

This is not a vendor compiler. Syntax, writing advice and media acceptance are
separate. Offsets are Python Unicode character offsets into the unchanged input.
"""
from __future__ import annotations

import difflib
import math
import re
from typing import Any

VERSION = "h3-guides-ast/2.0"
SOURCES = {
    "base": "https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md",
    "ref": "https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md",
}
BASE_FIELDS = ("integrated_multimodal_description", "overall_soundscape", "non_diegetic_music")
REF_FIELDS = ("subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music")
REF_RE = re.compile(r"<(Subject|Picture|Video|Audio) ([0-9]+)>")
SHOT_RE = re.compile(r"\[Shot ([0-9]+)\]")
SPEAKER_RE = re.compile(r"\(S([0-9]+(?:\s*,\s*S[0-9]+)*)\)")
TASK_TYPES = ("keyframe completion", "reference generation", "video editing", "video continuation", "audio reuse", "audio reference")
VISUAL_MARKERS = ("fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference")
AUDIO_MARKERS = ("fully_copy", "partially_copy", "reference", "weak_reference")
CAMERA_MOTIONS = {
    "Zoom In": r"zoom(?:s|ing)? in", "Zoom Out": r"zoom(?:s|ing)? out",
    "Push In": r"push(?:es|ing)? in", "Pull Out": r"pull(?:s|ing)? out",
    "Pan Left": r"pan(?:s|ning)? left", "Pan Right": r"pan(?:s|ning)? right",
    "Truck Left": r"truck(?:s|ing)? left", "Truck Right": r"truck(?:s|ing)? right",
    "Tilt Up": r"tilt(?:s|ing)? up", "Tilt Down": r"tilt(?:s|ing)? down",
    "Pedestal Up": r"pedestal(?:s|ing)? up", "Pedestal Down": r"pedestal(?:s|ing)? down",
    "Arc Shot": r"arc shot|(?:moves?|moving) in an arc", "Tracking Shot": r"tracking shot|(?:tracks?|tracking) (?:the |a )?",
    "Static Shot": r"static shot", "Shake Slightly": r"shak(?:e|es|ing) slightly",
    "Shake Strongly": r"shak(?:e|es|ing) strongly", "POV": r"POV|point.of.view",
    "Roll Clockwise": r"roll(?:s|ing)? clockwise", "Roll Counterclockwise": r"roll(?:s|ing)? counterclockwise",
}
CAMERA_MODIFIERS = ("with small amplitude", "with large amplitude", "at slow speed", "at fast speed")
CUT_PHRASES = ("the camera cuts to", "the shot cuts to", "the shot transitions to", "the shot changes to", "the shot switches to")
OPTIONAL_TRANSITIONS = ("cross-dissolve", "fade", "wipe")
CONTINUITY_PHRASES = ("continues seamlessly across the cut", "continues uninterrupted into the next shot", "carries over from the previous shot", "remains audible across the transition")
KEYFRAME_PHRASES = ("the shot begins from", "the shot's keyframe corresponds to", "the shot ends on")
VOICEOVER = "says in an off-screen voiceover"
I2VA = "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced."
ALIGN_PREFIX = "How the reference pictures align with the target video — "
STYLE_EXAMPLES = ("Cinematic", "live-action", "2D-animated", "3D CG", "claymation", "watercolor", "vintage film")


def grammar_catalog() -> dict:
    """Machine-readable literals and their scenarios; advice is never an enum ban."""
    return {
        "version": VERSION, "sources": SOURCES, "verified_date": "2026-10-11",
        "fields": {"base": BASE_FIELDS, "ref": REF_FIELDS},
        "prompt_formats": {"standard": "默认：Base/Ref字段、语法与写作建议", "natural_language": "中文或其他自然语言正文，只校验H3标签格式与可选素材数量边界"},
        "labels": {
            "Subject": "可复用可见内容；人物、场景、服饰、风格、动作、表情、姿势，不是文件编号",
            "Picture": "具体首帧、关键帧、尾帧、构图或故事板；纯外观图在Subject定义中引用即可",
            "Video": "整个视频的编辑、续接、运镜、切镜、节奏与时序结构",
            "Audio": "独立音频或已启用的配对音轨；与Video独立编号，不自动从带声视频创建",
        },
        "task_types": dict(zip(TASK_TYPES, (
            "具体帧锚点", "外观、动作、镜头等生成指导", "直接修改源视频", "从源视频继续内容", "直接复用全部或部分信号", "仅参考音色、节奏、内容等而不复制信号"))),
        "relationships": {
            "visual": dict(zip(VISUAL_MARKERS, ("完整保留已定义用途", "部分保留或修改已定义属性", "向另一个可识别目标迁移属性", "仅保留大类、风格、构图等宽泛相似"))),
            "audio": dict(zip(AUDIO_MARKERS, ("源完整信号作为完整最终音轨", "仅片段/声层或复制后增删替换声音", "参考特征/内容而不复制信号", "宽泛类型或氛围相似"))),
        },
        "alignments": {
            "T2VA": "无对齐前缀", "I2VA": I2VA,
            "FL2VA": ALIGN_PREFIX + "Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot N) aligns with the S.SS-second mark of the target video.",
            "L2VA": ALIGN_PREFIX + "<Picture 1> (from [Shot N]) aligns with the S.SS-second mark of the target video.",
        },
        "shots": {"opening": "[Shot 1]", "cut": "[Shot N] At MM:SS.mmm, ...", "rules": "连续编号，首镜无时间戳，后续切点递增并在真实时长内"},
        "camera_motions": list(CAMERA_MOTIONS), "camera_modifiers": CAMERA_MODIFIERS,
        "cuts": CUT_PHRASES, "user_requested_transitions": OPTIONAL_TRANSITIONS,
        "keyframe_phrases": KEYFRAME_PHRASES,
        "speech": {
            "speaker": "(S1) / (S2) / (S1,S2)", "dialogue": "<d>[Language] actual words</d>",
            "voiceover": VOICEOVER, "voiceover_rule": "每段后说明对应可见人物闭嘴",
            "cross_cut": "<scenetrans>", "continuity_phrases": CONTINUITY_PHRASES,
            "cutoff": "<cutoff>", "cutoff_scenario": "发声被视频结束截断，不是普通停顿",
            "unclear": "[unclear]", "unclear_scenario": "参考音频无法辨认的片段，不猜词",
            "audio_cue": "复用BGM/整轨中的词句线索用<Audio N>，没有独立发声者时不新增Sx",
            "base_words": "词语、语言和标点原样保留", "ref_words": "词语和语言保留，标点规范为基本书面标点；完整句尾.?!",
        },
        "visible_text": "English double quotes; preserve original text and punctuation",
        "style_examples_not_closed_enum": STYLE_EXAMPLES,
        "advice": {
            "language": "正文英文，对白/歌词/可见文字保留原语言；中文评审版仅语法检查",
            "ref_detail": "通常350–500英文词，按用户需求和对白时间线调整",
            "style": "Base在首镜起始；Ref在首镜前用一两句建立风格",
            "soundscape": "1–4句连续段落环境/物理/非语言声，完全静音才N/A",
            "music": "1–3句观众配乐，写乐器节奏动态；角色能听到的音乐归正文，无配乐N/A",
            "negative": "可选；文档未规定必须负向提示词、封闭语言枚举、7000字符上限或--截断",
        },
        "scope": "syntax_and_advice_not_vendor_compiler_or_media_acceptance",
    }


def node(kind: str, raw: str, start: int, whole: str, **values: Any) -> dict:
    last = whole.rfind("\n", 0, start)
    return {"node_type": kind, "raw": raw, "start": start, "end": start + len(raw),
            "line": whole.count("\n", 0, start) + 1, "col": start - last, **values}


def mask_ranges(text: str, ranges: list[tuple[int, int]]) -> str:
    chars = list(text)
    for a, b in ranges:
        chars[a:b] = ["\n" if c == "\n" else " " for c in chars[a:b]]
    return "".join(chars)


def tokens(text: str, start: int, whole: str) -> dict:
    ds, quoted = [], []
    # Dialogue and visible literals are opaque to each other: a printed "<d>"
    # is not speech, and quoted words within speech are not on-screen signage.
    for m in re.finditer(r'"([^"\n]*)"|<d>(.*?)</d>', text, re.S):
        if m[1] is not None:
            quoted.append(node("visible_text",m[0],start+m.start(),whole,content=m[1]));continue
        lm = re.match(r"\s*\[([^\]\n]+)\]\s*", m[2])
        payload = m[2][lm.end():] if lm else m[2]
        ds.append(node("dialogue", m[0], start+m.start(), whole,
                       language=lm[1] if lm else None, content=payload,
                       unclear_spans=[x.start() for x in re.finditer(r"\[unclear\]", payload)]))
    dialogue_ranges = [(d["start"]-start, d["end"]-start) for d in ds]
    outside_d = mask_ranges(text, dialogue_ranges)
    opaque = mask_ranges(outside_d, [(q["start"]-start, q["end"]-start) for q in quoted])
    refs = [node("reference", m[0], start+m.start(), whole, label=m[1], index=int(m[2])) for m in REF_RE.finditer(opaque)]
    speakers = [node("speaker", m[0], start+m.start(), whole, ids=[int(x) for x in re.findall(r"\d+", m[1])]) for m in SPEAKER_RE.finditer(opaque)]
    # Special speech markers may be inside a <d> payload, unlike reference labels.
    special_text = mask_ranges(text, [(q["start"]-start, q["end"]-start) for q in quoted])
    special = [node("special_tag", m[0], start+m.start(), whole, tag=m[1]) for m in re.finditer(r"<(scenetrans|cutoff)>", special_text)]
    cams = []
    for name, pattern in CAMERA_MOTIONS.items():
        for m in re.finditer(r"\b(?:" + pattern + r")\b", opaque, re.I):
            cams.append(node("camera_motion", text[m.start():m.end()], start+m.start(), whole, motion=name))
    phrases = []
    for kind, items in (("camera_modifier", CAMERA_MODIFIERS), ("cut", CUT_PHRASES), ("transition", OPTIONAL_TRANSITIONS), ("continuity", CONTINUITY_PHRASES), ("voiceover", (VOICEOVER,))):
        for phrase in items:
            for m in re.finditer(r"\b"+re.escape(phrase)+r"\b", opaque, re.I):
                phrases.append(node(kind, text[m.start():m.end()], start+m.start(), whole, phrase=phrase))
    anchors = []
    for m in re.finditer(r"(?:the shot begins from|the shot's keyframe corresponds to|the shot ends on|begin from)\s+(<Picture ([0-9]+)>)", opaque, re.I):
        anchors.append(node("keyframe_anchor", text[m.start():m.end()], start+m.start(), whole, picture=int(m[2])))
    return {"dialogues": ds, "references": refs, "speakers": speakers, "special_tags": special,
            "visible_text": quoted, "camera_motions": sorted(cams, key=lambda n:n["start"]),
            "phrases": sorted(phrases, key=lambda n:n["start"]), "keyframe_anchors": anchors}


def parse_prompt(text: str) -> dict:
    fields = []
    lexical=tokens(text,0,text)
    header_text=mask_ranges(text,[(n["start"],n["end"]) for n in lexical["dialogues"]+lexical["visible_text"]])
    headers = list(re.finditer(r"(?m)^("+"|".join(dict.fromkeys(BASE_FIELDS+REF_FIELDS))+r")\s*:", header_text))
    for i, h in enumerate(headers):
        end = headers[i+1].start() if i+1<len(headers) else len(text)
        value = text[h.end():end]
        fields.append(node("field", text[h.start():end], h.start(), text, name=h[1], value=value,
                           value_start=h.end(), tokens=tokens(value,h.end(),text)))
    byname = {f["name"]: f for f in fields}
    mode = "ref" if any(f in byname for f in REF_FIELDS[:4]) else "base"
    definitions, retention, shots, tasks = [], [], [], []
    def_field = byname.get("subject_definitions")
    if def_field:
        for m in re.finditer(r"(?m)^[ \t]*(<(Subject|Picture|Video|Audio) ([0-9]+)>)[ \t]+(?:is|are|是)[ \t]*(.*)$", def_field["value"]):
            definitions.append(node("definition", m[0], def_field["value_start"]+m.start(), text,
                                    label=m[2], index=int(m[3]), description=m[4], tokens=tokens(m[4],def_field["value_start"]+m.start(4),text)))
    retention_field = byname.get("retention_analysis")
    if retention_field:
        for m in re.finditer(r"(?m)^[ \t]*(<(Subject|Picture|Video|Audio) ([0-9]+)>)(?:[ \t]*\((.*?)\))?[ \t]*:[ \t]*([A-Za-z_]+)[ \t]*(.*)$", retention_field["value"]):
            retention.append(node("retention_entry", m[0], retention_field["value_start"]+m.start(), text,
                                  label=m[2], index=int(m[3]), scope=m[4] or "", marker=m[5], description=m[6]))
    summary = byname.get("summary")
    if summary:
        m = re.match(r"\s*\[([^\]]+)\]", summary["value"])
        if m:
            cursor=0
            for part in m[1].split("+"):
                leading=len(part)-len(part.lstrip())
                tasks.append(node("task_type",part.strip(),summary["value_start"]+m.start(1)+cursor+leading,text,value=part.strip()))
                cursor+=len(part)+1
    body = byname.get("detailed_description" if mode=="ref" else "integrated_multimodal_description")
    if body:
        bt=body["tokens"]
        masked=mask_ranges(body["value"],[(n["start"]-body["value_start"],n["end"]-body["value_start"]) for n in bt["dialogues"]+bt["visible_text"]])
        # Bracketed shot references in prose are not new shot declarations.
        matches = [m for m in SHOT_RE.finditer(masked) if (not masked[:m.start()].strip() or
                  not masked[masked.rfind("\n",0,m.start())+1:m.start()].strip() or
                  re.match(r"\s*At\b",masked[m.end():]) or (int(m[1])==1 and not re.search(r"\[Shot 1\]",masked[:m.start()]))) ]
        for i,m in enumerate(matches):
            end=matches[i+1].start() if i+1<len(matches) else len(masked)
            raw=body["value"][m.start():end]; tm=re.match(r"\s*At\s+(\d{2}):([0-5]\d)\.(\d{3}),",raw[len(m[0]):])
            timestamp=(int(tm[1])*60+int(tm[2])+int(tm[3])/1000) if tm else None
            time_start=body["value_start"]+m.end()+tm.start() if tm else None
            time_node=node("timestamp",tm[0],time_start,text,seconds=timestamp) if tm else None
            shots.append(node("shot",raw,body["value_start"]+m.start(),text,index=int(m[1]),timestamp_seconds=timestamp,timestamp=time_node,
                              tokens=tokens(raw,body["value_start"]+m.start(),text)))
    prefix = text[:headers[0].start()].strip() if headers else text.strip()
    alignment = None
    if prefix:
        a = node("alignment",prefix,text.find(prefix),text,alignment_type="invalid",anchors=[])
        if prefix==I2VA: a.update(alignment_type="I2VA",anchors=[{"picture":1,"shot":1,"seconds":0.0}])
        else:
            fl=re.fullmatch(re.escape(ALIGN_PREFIX)+r"Picture 1 \(from Shot 1\) aligns with the 0\.00-second mark of the target video; Picture 2 \(from Shot ([1-9]\d*)\) aligns with the (\d+\.\d{2})-second mark of the target video\.",prefix)
            last=re.fullmatch(re.escape(ALIGN_PREFIX)+r"<Picture 1> \(from \[Shot ([1-9]\d*)\]\) aligns with the (\d+\.\d{2})-second mark of the target video\.",prefix)
            if fl:a.update(alignment_type="FL2VA",anchors=[{"picture":1,"shot":1,"seconds":0.0},{"picture":2,"shot":int(fl[1]),"seconds":float(fl[2])}])
            elif last:a.update(alignment_type="L2VA",anchors=[{"picture":1,"shot":int(last[1]),"seconds":float(last[2])}])
        alignment=a
    return node("prompt",text,0,text,version=VERSION,mode=mode,fields=fields,definitions=definitions,
                retention_entries=retention,task_types=tasks,shots=shots,alignment=alignment)


def validate_prompt(text: str, *, duration_seconds: float | None=None,
                    reference_counts: dict | None=None, include_ast: bool=False,
                    language_policy: str="review", source_dialogues: list | None=None,
                    prompt_format: str="standard") -> dict:
    if prompt_format == "natural_language":
        from h3_prompt_tags import validate_natural_prompt
        return validate_natural_prompt(text, reference_counts=reference_counts, include_ast=include_ast)
    if prompt_format != "standard":
        raise ValueError("prompt_format须为standard或natural_language")
    ast=parse_prompt(text); errors=[]; warnings=[]; reviews=[]
    def issue(code,message,n=None,severity="error",suggestion=""):
        target=errors if severity=="error" else warnings
        n=n or ast
        target.append({"code":code,"message":message,"line":n["line"],"col":n["col"],"start":n["start"],"end":n["end"],"suggestion":suggestion})
    if duration_seconds is not None and (isinstance(duration_seconds,bool) or not isinstance(duration_seconds,(int,float)) or not math.isfinite(duration_seconds) or duration_seconds<=0):
        issue("INVALID_DURATION","duration_seconds须为正有限数");duration_seconds=None
    counts={}
    if reference_counts is not None:
        if not isinstance(reference_counts,dict):issue("INVALID_REFERENCE_COUNTS","素材数量须为Picture/Video/Audio对象")
        else:
            for k,v in reference_counts.items():
                if k not in ("Picture","Video","Audio") or isinstance(v,bool) or not isinstance(v,int) or v<0:
                    issue("INVALID_REFERENCE_COUNTS",f"非法素材数量 {k}")
                else:counts[k]=v
    if language_policy not in ("review","official_en"):issue("INVALID_LANGUAGE_POLICY","language_policy须为review或official_en")
    fields=ast["fields"]; byname={f["name"]:f for f in fields}; mode=ast["mode"]
    expected=REF_FIELDS if mode=="ref" else BASE_FIELDS
    order=[f["name"] for f in fields]
    for name in expected:
        if name not in byname:issue("MISSING_FIELD",f"缺少字段 {name}")
    if any(order.count(n)>1 for n in order):issue("DUPLICATE_FIELD","字段不能重复，不能被后出现的字段覆盖")
    if [n for n in order if n in expected]!=[n for n in expected if n in order]:issue("FIELD_ORDER","字段顺序与对应官方模式不一致")
    for f in fields:
        if f["name"] not in expected:issue("MIXED_MODE_FIELDS",f"{f['name']}不属于{mode}字段",f)
        if not f["value"].strip():issue("EMPTY_FIELD",f"字段{f['name']}为空",f)
    body=byname.get("detailed_description" if mode=="ref" else "integrated_multimodal_description")
    refs=[r for f in fields for r in f["tokens"]["references"]]
    for f in fields:
        ts=f["tokens"]
        masked=mask_ranges(f["value"],[(d["start"]-f["value_start"],d["end"]-f["value_start"]) for d in ts["dialogues"]+ts["visible_text"]])
        # Do not mistake speech/visible text for control syntax.
        for m in re.finditer(r"<[^<>\n]*>",masked):
            tag=m[0]
            if REF_RE.fullmatch(tag) or tag in ("<scenetrans>","<cutoff>"):continue
            issue("UNKNOWN_OR_MALFORMED_TAG",f"未知或格式错误的标签 {tag}",node("tag",tag,f["value_start"]+m.start(),text))
        for m in re.finditer(r"<(?:Subject|Picture|Video|Audio|d|scenetrans|cutoff)\b[^<>\n]*(?=<|\n|$)",masked):
            issue("UNCLOSED_TAG","控制标签缺少闭合尖括号",node("tag",m[0],f["value_start"]+m.start(),text))
        for m in re.finditer(r"\(S[^()\n]*\)",masked):
            if not SPEAKER_RE.fullmatch(m[0]):issue("SPEAKER_FORMAT",f"说话人格式错误 {m[0]}",node("speaker",m[0],f["value_start"]+m.start(),text))
        # Count using original text to catch unbalanced/nested dialogue tags.
        speech_visible_mask=mask_ranges(f["value"],[(q["start"]-f["value_start"],q["end"]-f["value_start"]) for q in ts["visible_text"]])
        depth=0
        for m in re.finditer(r"</?d>",speech_visible_mask):
            depth+=1 if m[0]=="<d>" else -1
            if depth not in (0,1):issue("DIALOGUE_BALANCE","对白标签嵌套或闭合顺序错误",f)
        if depth:issue("DIALOGUE_BALANCE","对白标签未成对闭合",f)
        for d in ts["dialogues"]:
            if d["language"] is None:issue("DIALOGUE_LANGUAGE","<d>内必须先有[Language]",d)
            if not re.sub(r"<(?:scenetrans|cutoff)>|\[unclear\]","",d["content"]).strip() and "[unclear]" not in d["content"]:issue("EMPTY_DIALOGUE","对白内容为空",d)
            if SPEAKER_RE.search(d["content"]) or REF_RE.search(d["content"]):issue("DIALOGUE_METADATA_INSIDE","说话人和资源标签应放在<d>外",d)
            if re.search(r"<(?!scenetrans>|cutoff>)[^>]+>",d["content"]):issue("DIALOGUE_UNKNOWN_TAG","对白中含未知控制标签",d)
            if f["name"] not in ("integrated_multimodal_description","detailed_description"):issue("DIALOGUE_FIELD","完整对白/歌词只能出现在多模态正文",d)
            if mode=="ref":
                payload=re.sub(r"<(?:scenetrans|cutoff)>","",d["content"]).strip()
                if re.search(r"[~～]|[\U0001f300-\U0001faff]|[•●]|[!?.,]{2,}",payload):issue("REF_DIALOGUE_PUNCTUATION","Ref对白应规范基本标点并去除装饰符",d,"warning")
                if payload and not payload.endswith((".","?","!")) and not d["unclear_spans"] and not re.search(r"<cutoff>|<scenetrans>",d["raw"]):issue("REF_DIALOGUE_END","完整句使用.?!结尾；片段/BGM线索需语义确认",d,"warning")
        prose=re.sub(r'"[^"\n]*"',"",re.sub(r"<d>.*?</d>","",f["value"],flags=re.S))
        if re.search(r"[\u4e00-\u9fff]",prose):issue("BODY_LANGUAGE","官方指南要求英文正文；中文版本可作评审",f,"error" if language_policy=="official_en" else "warning")
    for r in refs:
        if r["index"]<1:issue("REFERENCE_INDEX","标签编号从1开始",r)
        if r["label"] in counts and r["index"]>counts[r["label"]]:issue("REFERENCE_OUT_OF_RANGE",f"{r['raw']}超出真实已启用素材数量",r)
        if mode=="base" and r["label"]!="Picture":issue("BASE_REFERENCE_TYPE","Base不使用Subject/Video/Audio全参考标签",r)
    if mode=="ref":
        defs=ast["definitions"]; defined={(d["label"],d["index"]) for d in defs}
        # A source Picture/Video cited inside a definition is a legitimate asset,
        # even when no standalone entry is needed. Audio must be explicitly enabled.
        declared=defined|{(r["label"],r["index"]) for d in defs for r in d["tokens"]["references"] if r["label"] in ("Picture","Video")}
        if len(defined)!=len(defs):issue("DUPLICATE_DEFINITION","同一标签定义不能重复")
        for r in refs:
            if (r["label"],r["index"]) not in declared:issue("UNDEFINED_REFERENCE",f"未定义或未声明的引用 {r['raw']}",r)
        df=byname.get("subject_definitions")
        if df:
            for line in df["value"].splitlines():
                if line.strip() and not re.match(r"\s*<(Subject|Picture|Video|Audio) [1-9]\d*>\s+(is|are|是)\s*\S",line):issue("DEFINITION_SYNTAX","每项定义一行：<类型 N> is ...",df)
        sf=byname.get("summary"); tasks=[t["value"] for t in ast["task_types"]]
        if sf and not tasks:issue("SUMMARY_TASK_PREFIX","摘要须以[任务类型 + 任务类型]开始",sf)
        if len(tasks)!=len(set(tasks)):issue("DUPLICATE_TASK_TYPE","摘要任务类型不能重复",sf)
        for t in ast["task_types"]:
            if t["value"] not in TASK_TYPES:issue("UNKNOWN_TASK_TYPE",f"未知任务类型 {t['value']}",t)
        if sf and "video editing" in tasks and not re.match(r"\s*\[[^\]]+\]\s+The target video is an edited version of <Video [1-9]\d*>\.",sf["value"]):issue("EDITING_SUMMARY","编辑任务摘要前缀后须使用指定edited version句式",sf)
        for task,label in (("keyframe completion","Picture"),("video editing","Video"),("video continuation","Video"),("audio reuse","Audio"),("audio reference","Audio")):
            if task in tasks and not any(k==label for k,i in declared):issue("TASK_RESOURCE_MISSING",f"{task}没有对应{label}资源",sf)
        rf=byname.get("retention_analysis")
        if rf:
            if rf["tokens"]["speakers"]:issue("RETENTION_SPEAKER_ID","retention_analysis不放(Sx)",rf)
            for line in rf["value"].splitlines():
                if line.strip() and not re.match(r"\s*<(Subject|Picture|Video|Audio) [1-9]\d*>(?:\s*\(.*\))?\s*:\s*[A-Za-z_]+\s*",line):issue("RETENTION_SYNTAX","保留项须绑定标签、可选作用范围、关系标记",rf)
        seen=set()
        for entry in ast["retention_entries"]:
            markers=AUDIO_MARKERS if entry["label"]=="Audio" else VISUAL_MARKERS
            if entry["marker"] not in markers:
                suggestion=difflib.get_close_matches(entry["marker"],markers,n=1)
                issue("RETENTION_MARKER_TYPE",f"{entry['raw'].strip()}：此标签不能使用该关系标记",entry,suggestion=", ".join(suggestion or markers))
            key=(entry["label"],entry["index"],entry["scope"])
            if key in seen:issue("DUPLICATE_RETENTION_SCOPE","同一标签同一范围重复或冲突",entry)
            seen.add(key)
            if (entry["label"],entry["index"]) not in defined:issue("RETENTION_TARGET_UNDEFINED","单独分析的保留标签需要独立定义",entry)
        retained={(e["label"],e["index"]) for e in ast["retention_entries"]}
        for d in defs:
            if (d["label"],d["index"]) not in retained:issue("RETENTION_MISSING",f"定义的<{d['label']} {d['index']}>没有保留关系",d)
        for e in ast["retention_entries"]:
            if e["label"]=="Audio" and e["marker"] in ("fully_copy","partially_copy") and "audio reuse" not in tasks:issue("AUDIO_TASK_MISMATCH","复制信号须在摘要标明audio reuse",e)
            if e["label"]=="Audio" and e["marker"]=="reference" and "audio reference" not in tasks:issue("AUDIO_TASK_MISMATCH","仅参考信号须在摘要标明audio reference",e)
        if body:
            words=len(re.findall(r"\b[\w'-]+\b",body["value"]))
            if "video editing" not in tasks and not 350<=words<=500:issue("REF_DETAIL_GUIDANCE",f"正文{words}词；指南通常建议350–500词，简化提示词可保留",body,"warning")
            if ast["shots"] and not body["value"][:ast["shots"][0]["start"]-body["value_start"]].strip():issue("REF_STYLE_PREAMBLE","Ref建议在首镜前简述整体风格",body,"warning")
    if not ast["shots"]:issue("NO_SHOTS","多模态正文缺少[Shot 1]",body)
    previous=0.0
    for i,s in enumerate(ast["shots"]):
        if s["index"]!=i+1:issue("SHOT_SEQUENCE","镜头编号须从1连续递增",s)
        timestamp=s["timestamp_seconds"]
        if i==0 and re.match(r"\[Shot \d+\]\s*At\s+\d{1,2}:",s["raw"]):issue("FIRST_SHOT_TIMESTAMP","首镜不加时间戳",s)
        if i>0:
            if timestamp is None:issue("SHOT_TIMESTAMP_FORMAT","后续镜头须以At MM:SS.mmm,开始",s)
            elif timestamp<=previous:issue("SHOT_TIMESTAMP_ORDER","切点必须严格递增",s)
            elif duration_seconds is not None and timestamp>=duration_seconds:issue("SHOT_TIMESTAMP_RANGE","切点须在真实视频时长内",s)
            if timestamp is not None:previous=timestamp
        for t in s["tokens"]["special_tags"]:
            if t["tag"]=="cutoff" and i!=len(ast["shots"])-1:issue("CUTOFF_NOT_FINAL","cutoff仅用于视频结束截断的发声",t)
    # Check all shot references, including declarations in definitions/alignment.
    shot_ids={s["index"] for s in ast["shots"]}
    for f in fields:
        opaque=mask_ranges(f["value"],[(n["start"]-f["value_start"],n["end"]-f["value_start"]) for n in f["tokens"]["dialogues"]+f["tokens"]["visible_text"]])
        for m in SHOT_RE.finditer(opaque):
            if int(m[1]) not in shot_ids:issue("UNDEFINED_SHOT",f"未定义镜头 {m[0]}",f)
    alignment=ast["alignment"]
    if alignment:
        if mode=="ref":issue("REF_BASE_ALIGNMENT","Ref以六字段开始，不添加Base对齐前缀",alignment)
        if alignment["alignment_type"]=="invalid":issue("ALIGNMENT_SYNTAX","Base对齐句不符合I2VA/FL2VA/L2VA指定格式",alignment)
        else:
            for a in alignment["anchors"]:
                if a["shot"] not in shot_ids:issue("ALIGNMENT_SHOT","对齐锚点镜号不存在",alignment)
                if "Picture" in counts and a["picture"]>counts["Picture"]:issue("REFERENCE_OUT_OF_RANGE","对齐锚点超出真实图片数量",alignment)
            if alignment["alignment_type"] in ("FL2VA","L2VA"):
                final=alignment["anchors"][-1]
                if final["shot"]!=len(ast["shots"]):issue("ALIGNMENT_FINAL_SHOT","尾帧须绑定实际最后一镜",alignment)
                if final["seconds"]<=0:issue("ALIGNMENT_DURATION","尾帧时间须大于0",alignment)
                if duration_seconds is not None and final["seconds"]!=float(f"{duration_seconds:.2f}"):issue("ALIGNMENT_DURATION","尾帧时间与真实时长两位小数不一致",alignment)
            end=alignment["end"]
            if not re.match(r"\r?\n[ \t]*\r?\n",text[end:]):issue("ALIGNMENT_BLANK_LINE","建议对齐句后留空行；指南案例也存在省略空行的写法",alignment,"warning")
            if alignment["line"]!=1:issue("ALIGNMENT_FIRST_LINE","对齐句必须是首行",alignment)
    if mode=="base":
        available={a["picture"] for a in alignment["anchors"]} if alignment else set()
        for r in refs:
            if r["label"]=="Picture" and r["index"] not in available:issue("BASE_PICTURE_WITHOUT_ANCHOR","Base图片引用须由对应图生模式锚点声明",r)
    # Speaker order comes from actual vocal events, never definition order.
    all_dialogues=body["tokens"]["dialogues"] if body else []
    introduced=[]; bindings={}; source_by_id={}; previous_dialogue_end=body["value_start"] if body else 0
    copied_audio={e["index"] for e in ast["retention_entries"] if e["label"]=="Audio" and e["marker"] in ("fully_copy","partially_copy")}
    for d in all_dialogues:
        shot=next((s for s in ast["shots"] if s["start"]<=d["start"]<s["end"]),None)
        context_start=max(previous_dialogue_end,shot["start"] if shot else previous_dialogue_end)
        context=text[context_start:d["start"]]
        ss=list(SPEAKER_RE.finditer(context)); ids=[int(x) for x in re.findall(r"\d+",ss[-1][1])] if ss else []
        audio_refs=list(re.finditer(r"<Audio ([1-9]\d*)>",context))
        audio_cue=bool(not ids and audio_refs and int(audio_refs[-1][1]) in copied_audio and re.search(r"reaches? the phrase|lyrics?|song|soundtrack|BGM|cue",context,re.I))
        d["speaker_ids"]=ids;d["audio_cue"]=audio_cue
        if shot:
            local=next((n for n in shot["tokens"]["dialogues"] if n["start"]==d["start"]),None)
            if local is not None:local.update(speaker_ids=ids,audio_cue=audio_cue)
        if not ids and not audio_cue:issue("DIALOGUE_SOURCE","对白需实际说话人Sx；复用整轨/BGM线索可仅使用Audio标签",d)
        if len(ids)!=len(set(ids)):issue("DUPLICATE_GROUP_SPEAKER","合声ID不能重复",d)
        for sid in ids:
            if sid<1:issue("SPEAKER_INDEX","说话人编号从1开始",d)
            if sid not in introduced:
                if len(ids)>1:issue("GROUP_SPEAKER_UNDECLARED","合声只组合此前已实际发声的编号",d)
                if sid!=len(introduced)+1:issue("SPEAKER_ORDER","按首次实际发声順序分配Sx",d)
                introduced.append(sid)
        subject_speaker=list(re.finditer(r"<Subject ([1-9]\d*)>\s*\(S([1-9]\d*)\)",context))
        if subject_speaker and ids:
            subject,sid=map(int,subject_speaker[-1].groups())
            if subject in bindings and bindings[subject]!=sid:issue("SUBJECT_SPEAKER_CHANGED","同一Subject的说话人编号发生变化",d)
            if sid in source_by_id and source_by_id[sid]!=subject:issue("SPEAKER_SUBJECT_CHANGED","同一Sx被绑定不同Subject",d)
            bindings[subject]=sid;source_by_id[sid]=subject
        if VOICEOVER in context:
            # Stop at the next dialogue/cut: a later unrelated closed mouth is not proof.
            following=text[d["end"]:];following=re.split(r"<d>|\[Shot [0-9]+\]",following,maxsplit=1)[0]
            if not re.match(r"[\s,.]*(?:while\s+)?(?:his|her|their|the [^.]+?)\s+(?:lips|mouth)\s+(?:remain(?:s)?|stay(?:s)?|is|are)\s+(?:completely\s+)?closed",following,re.I):issue("VOICEOVER_LIPS","每段voiceover对白后须立即说明对应可见人物闭嘴",d)
        previous_dialogue_end=d["end"]
    for definition in ast["definitions"]:
        for speaker in definition["tokens"]["speakers"]:
            if any(i not in introduced for i in speaker["ids"]):issue("DEFINITION_SPEAKER_UNUSED","定义中的Sx须对应正文实际发声，不独立编号",speaker)
        if definition["label"]=="Audio":
            for m in re.finditer(r"<Subject ([1-9]\d*)>\s*\(S([1-9]\d*)\)",definition["description"]):
                subject,sid=map(int,m.groups())
                if subject in bindings and bindings[subject]!=sid:issue("AUDIO_SPEAKER_BINDING","音频定义中的Sx与实际Subject发声编号不一致",definition)
    if body:
        for speaker in body["tokens"]["speakers"]:
            if any(sid not in introduced for sid in speaker["ids"]):issue("SPEAKER_WITHOUT_EVENT","出现Sx但未找到对应实际发声事件，需要确认非语言人声或删去闲置ID",speaker,"warning")
    specials=body["tokens"]["special_tags"] if body else []
    scene=[n for n in specials if n["tag"]=="scenetrans"]
    if len(scene)%2:issue("SCENETRANS_PAIR","跨切镜连接点须在前后两部分成对标记",scene[-1])
    for i in range(0,len(scene)-1,2):
        a,b=scene[i:i+2]
        sa=next((s for s in ast["shots"] if s["start"]<=a["start"]<s["end"]),None)
        sb=next((s for s in ast["shots"] if s["start"]<=b["start"]<s["end"]),None)
        if not sa or not sb or sb["index"]!=sa["index"]+1:issue("SCENETRANS_CUT","成对连接点须跨相邻镜头切点",a)
        elif not any(n["node_type"]=="continuity" for s in (sa,sb) for n in s["tokens"]["phrases"]):issue("SCENETRANS_CONTINUITY","跨镜标记还需明确声音连续的描述",a,"warning")
    for t in specials:
        if not any(abs(d["start"]-t["start"])<160 or d["start"]<=t["start"]<=d["end"] or abs(d["end"]-t["start"])<80 for d in all_dialogues):issue("SPEECH_MARKER_CONTEXT","语音特殊标记不在对白连接/截断附近",t)
    if source_dialogues is not None:
        if not isinstance(source_dialogues,list) or len(source_dialogues)!=len(all_dialogues):issue("SOURCE_DIALOGUE_COUNT","源台词数量须与对白块一致")
        else:
            for source,d in zip(source_dialogues,all_dialogues):
                if not isinstance(source,dict) or not isinstance(source.get("content"),str) or not isinstance(source.get("language"),str):issue("SOURCE_DIALOGUE_SCHEMA","源台词须含language/content字符串",d);continue
                if source["language"]!=d["language"]:issue("SOURCE_LANGUAGE_CHANGED","源台词语言被改写",d)
                actual=re.sub(r"<(?:scenetrans|cutoff)>","",d["content"]).strip()
                normal=lambda s:re.sub(r"[^\w\s\[\]']","",s).split()
                if (source["content"].strip()!=actual if mode=="base" else normal(source["content"])!=normal(actual)):issue("SOURCE_WORDS_CHANGED","源台词被改写；Base逐字标点，Ref核对词语",d)
    for name,limit in (("overall_soundscape",4),("non_diegetic_music",3)):
        f=byname.get(name)
        if not f:continue
        val=f["value"].strip()
        if val=="N/A":
            if name=="overall_soundscape":reviews.append("确认用户要求整片完全静音，才使用overall_soundscape:N/A")
        elif len(re.findall(r"[.!?](?:\s|$)",val))>limit or "\n\n" in val:issue("AUDIO_PARAGRAPH_GUIDANCE",f"{name}建议单段1–{limit}句",f,"warning")
    reviews.extend([
        "标签实际文件、配对音频接线与空闲端口需另做工作流绑定校验；数量不能证明文件身份",
        "原声1:1、动作/运镜遵循、人物背景保持及说话人语义须核验真实媒体",
        "自然语言角色、visible-text引号、运镜意图与cutoff结束语义不能仅靠AST证明",
    ])
    if source_dialogues is None and all_dialogues:reviews.append("未提供source_dialogues，不能证明对白原文保真；仅检查语法")
    if duration_seconds is None:reviews.append("未提供duration_seconds，无法确认切点上限/尾帧时长")
    if reference_counts is None:reviews.append("未提供reference_counts，无法确认引用是否超出真实启用素材数量")
    result={"validator_version":VERSION,"offset_units":"unicode_codepoints","mode":mode,"passed":not errors,"error_count":len(errors),"warning_count":len(warnings),
            "field_order":order,"shot_count":len(ast["shots"]),"alignment":alignment["alignment_type"] if alignment else None,
            "errors":errors,"warnings":warnings,"review_required":reviews,"scope":"syntax_and_advice_not_media_acceptance", "sources":SOURCES}
    def count_nodes(v):
        if isinstance(v,dict):return int("node_type" in v)+sum(count_nodes(x) for x in v.values())
        if isinstance(v,list):return sum(count_nodes(x) for x in v)
        return 0
    result["ast_node_count"]=count_nodes(ast)
    if include_ast:result["ast"]=ast
    return result


class H3ASTParser:
    def __init__(self,text):self.text=text
    def parse(self):return parse_prompt(self.text)


class H3ASTValidator:
    def __init__(self,ast,**options):self.ast=ast;self.options=options
    def validate(self):return validate_prompt(self.ast["raw"],**self.options)["errors"]
