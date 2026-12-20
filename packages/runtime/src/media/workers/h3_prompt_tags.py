"""Natural-language H3 mode: validate control tags, never prose or story structure."""
import re

from h3_prompt_syntax import REF_RE, SPEAKER_RE, mask_ranges, node, tokens


def validate_natural_prompt(text, *, reference_counts=None, include_ast=False):
    errors = []
    lexical = tokens(text, 0, text)

    def issue(code, message, start=0, raw=""):
        position = node("tag", raw, start, text)
        errors.append({"code": code, "message": message,
                       **{k: position[k] for k in ("line", "col", "start", "end")}})

    counts = {}
    if reference_counts is not None:
        if not isinstance(reference_counts, dict):
            issue("INVALID_REFERENCE_COUNTS", "素材数量须为Picture/Video/Audio对象")
        else:
            for label, value in reference_counts.items():
                if label not in ("Picture", "Video", "Audio") or type(value) is not int or value < 0:
                    issue("INVALID_REFERENCE_COUNTS", f"非法素材数量 {label}")
                else:
                    counts[label] = value

    # Dialogue content and quoted visible text are literals, not material inputs.
    opaque = mask_ranges(text, [(x["start"], x["end"]) for x in lexical["dialogues"] + lexical["visible_text"]])
    speech = mask_ranges(text, [(x["start"], x["end"]) for x in lexical["visible_text"]])
    for match in re.finditer(r"<[^<>\n]*>", opaque):
        tag = match[0]
        if REF_RE.fullmatch(tag) or tag in ("<scenetrans>", "<cutoff>", "<d>", "</d>"):
            continue
        issue("UNKNOWN_OR_MALFORMED_TAG", f"未知或格式错误的标签 {tag}", match.start(), tag)
    for match in re.finditer(r"<(?:Subject|Picture|Video|Audio|d|scenetrans|cutoff)\b[^<>\n]*(?=<|\n|$)", opaque, re.I):
        issue("UNCLOSED_TAG", "标签缺少闭合尖括号", match.start(), match[0])
    for match in re.finditer(r"(?<![<A-Za-z0-9_])(?:Subject|Picture|Video|Audio)\s*[0-9]+>", opaque, re.I):
        issue("MISSING_TAG_OPEN", "引用标签缺少开头的<", match.start(), match[0])
    for match in re.finditer(r"[＜〈](?:Subject|Picture|Video|Audio)\b[^\n]*?[＞〉]", opaque, re.I):
        issue("REFERENCE_FORMAT", "引用标签使用半角尖括号", match.start(), match[0])
    for ref in lexical["references"]:
        if not re.fullmatch(r"<(Subject|Picture|Video|Audio) [1-9][0-9]*>", ref["raw"]):
            issue("REFERENCE_INDEX", "标签编号须为从1起的整数，不带前导零", ref["start"], ref["raw"])
        elif reference_counts is not None and ref["label"] != "Subject" and ref["index"] > counts.get(ref["label"], 0):
            issue("REFERENCE_OUT_OF_RANGE", f"{ref['raw']}超出实际启用素材数量", ref["start"], ref["raw"])

    # Speech tags are optional. If present, only their syntax is checked.
    depth = 0
    for match in re.finditer(r"</?d>", speech):
        depth += 1 if match[0] == "<d>" else -1
        if depth not in (0, 1):
            issue("DIALOGUE_BALANCE", "对白标签嵌套或闭合顺序错误", match.start(), match[0])
    if depth:
        issue("DIALOGUE_BALANCE", "对白标签未成对闭合")
    for dialogue in lexical["dialogues"]:
        if not dialogue["language"] or not dialogue["language"].strip():
            issue("DIALOGUE_LANGUAGE_TAG", "对白标签格式为<d>[Language] ...</d>", dialogue["start"], dialogue["raw"])
    for match in re.finditer(r"\(S[^()\n]*\)", opaque):
        if not SPEAKER_RE.fullmatch(match[0]) or any(not re.fullmatch(r"[1-9][0-9]*", n) for n in re.findall(r"\d+", match[0])):
            issue("SPEAKER_FORMAT", "说话人标签格式为(S1)，编号从1起", match.start(), match[0])

    result = {"validator_version": "h3-natural-tags/1.0", "prompt_format": "natural_language",
              "mode": "natural_language", "passed": not errors, "error_count": len(errors),
              "warning_count": 0, "errors": errors, "warnings": [], "offset_units": "unicode_codepoints",
              "references": lexical["references"], "reference_inventory_checked": reference_counts is not None,
              "prose_checked": False, "scope": "tag_syntax_and_optional_reference_bounds_only",
              "not_checked": ["field_structure", "language", "word_count", "story", "shot_timing",
                              "subject_definition_prose", "dialogue_content", "physical_file_binding", "media_quality"],
              "review_required": ["实际素材文件与插槽接线、生成效果由工作流和真实媒体验收另行核对"]}
    if include_ast:
        result["ast"] = node("natural_language_prompt", text, 0, text,
                             references=lexical["references"], speakers=lexical["speakers"],
                             dialogues=lexical["dialogues"], special_tags=lexical["special_tags"])
    return result
