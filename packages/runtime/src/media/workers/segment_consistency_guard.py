#!/usr/bin/env python3
"""Deterministic gate for AI-drama segment identity, costume, reference and A/V consistency."""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any

SCHEMA = "drama-segment-consistency-v1"
ALLOWED_REF_KINDS = {"storyboard", "character", "scene"}
ALLOWED_DIALOGUE_MODES = {"dialogue", "vo"}


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict):
        raise ValueError("contract root must be an object")
    return data


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def resolve_path(base: Path, raw: Any) -> Path | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    path = Path(raw)
    return path if path.is_absolute() else (base / path).resolve()


def add_error(errors: list[dict[str, str]], code: str, segment: str, message: str) -> None:
    errors.append({"code": code, "segment": segment, "message": message})


def validate_contract(data: dict[str, Any], contract_path: Path, mode: str, check_files: bool,
                      project_root: "Path | None" = None) -> dict[str, Any]:
    errors: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []
    # Path-resolution contract: --project-root MUST be supplied for file-level checks.
    # All relative paths resolve against the project root. With --skip-files there is no file
    # resolution, so --project-root is optional. No silent guessing: if file checks are on and
    # --project-root is missing, hard-error instead of silently using the contract dir.
    base = project_root
    if check_files and project_root is None:
        add_error(errors, "PROJECT_ROOT_REQUIRED", "_contract",
                  "file-level preflight needs --project-root; relative paths must resolve against an explicit project root (do not guess)")

    if data.get("schema") != SCHEMA:
        add_error(errors, "SCHEMA", "_contract", f"schema must be {SCHEMA}")

    registry = data.get("character_registry")
    delivery = data.get("delivery")
    if not isinstance(delivery, dict):
        add_error(errors, "DELIVERY", "_contract", "delivery must be an object")
        delivery = {}
    try:
        source_width = int(delivery.get("source_width"))
        source_height = int(delivery.get("source_height"))
        output_width = int(delivery.get("output_width"))
        output_height = int(delivery.get("output_height"))
    except (TypeError, ValueError):
        source_width = source_height = output_width = output_height = 0
        add_error(errors, "DELIVERY_SIZE", "_contract", "delivery source/output dimensions must be integers")
    if source_width <= 0 or source_height <= 0 or source_width % 32 or source_height % 32:
        add_error(errors, "SOURCE_SIZE", "_contract", "source dimensions must be positive multiples of 32")
    if output_width <= 0 or output_height <= 0:
        add_error(errors, "OUTPUT_SIZE", "_contract", "output dimensions must be positive")
    ratio_text = delivery.get("target_aspect_ratio")
    try:
        ratio_left, ratio_right = (float(part) for part in str(ratio_text).split(":"))
        target_ratio = ratio_left / ratio_right
    except (TypeError, ValueError, ZeroDivisionError):
        target_ratio = 0
        add_error(errors, "ASPECT_RATIO", "_contract", "target_aspect_ratio must look like 9:16")
    resize_policy = delivery.get("resize_policy")
    if resize_policy not in {"none", "crop", "pad"}:
        add_error(errors, "RESIZE_POLICY", "_contract", "resize_policy must be none, crop or pad; stretch is forbidden")
    if delivery.get("sample_aspect_ratio") != "1:1":
        add_error(errors, "SAMPLE_ASPECT_RATIO", "_contract", "sample_aspect_ratio must be 1:1")
    if target_ratio and output_width and output_height:
        if abs((output_width / output_height) - target_ratio) / target_ratio > 0.001:
            add_error(errors, "OUTPUT_ASPECT", "_contract", "output dimensions must match target_aspect_ratio within 0.1%")
    if target_ratio and source_width and source_height:
        source_delta = abs((source_width / source_height) - target_ratio) / target_ratio
        if source_delta > 0.001 and resize_policy == "none":
            add_error(errors, "SOURCE_ASPECT", "_contract", "source aspect differs from target; use explicit crop or pad, never stretch")

    registry = data.get("character_registry")
    if not isinstance(registry, dict) or not registry:
        add_error(errors, "REGISTRY", "_contract", "character_registry must be a non-empty object")
        registry = {}

    for char_id, char in registry.items():
        if not isinstance(char, dict):
            add_error(errors, "CHARACTER", "_contract", f"character {char_id} must be an object")
            continue
        states = char.get("states")
        if not isinstance(states, dict) or not states:
            add_error(errors, "CHARACTER_STATES", "_contract", f"character {char_id} needs states")
        voice_ref = char.get("voice_ref")
        if not isinstance(voice_ref, str) or not voice_ref:
            add_error(errors, "VOICE_REGISTRY", "_contract", f"character {char_id} needs one voice_ref")

    segments = data.get("segments")
    if not isinstance(segments, list) or not segments:
        add_error(errors, "SEGMENTS", "_contract", "segments must be a non-empty array")
        segments = []

    seen_ids: set[str] = set()
    checked_files: set[str] = set()
    for segment in segments:
        if not isinstance(segment, dict):
            add_error(errors, "SEGMENT", "_contract", "each segment must be an object")
            continue
        seg_id = str(segment.get("id") or "_missing")
        if seg_id in seen_ids:
            add_error(errors, "DUPLICATE_SEGMENT", seg_id, "segment id must be unique")
        seen_ids.add(seg_id)

        characters = segment.get("characters")
        speakers = segment.get("speakers")
        states = segment.get("character_states")
        if not isinstance(characters, list) or len(characters) != len(set(characters)):
            add_error(errors, "CHARACTERS", seg_id, "characters must be a unique array")
            characters = []
        if not isinstance(speakers, list) or len(speakers) != len(set(speakers)):
            add_error(errors, "SPEAKERS", seg_id, "speakers must be a unique array")
            speakers = []
        if len(speakers) > 3:
            add_error(errors, "SPEAKER_LIMIT", seg_id, "more than 3 speaking roles; split the segment")
        if not isinstance(states, dict):
            add_error(errors, "STATE_MAP", seg_id, "character_states must be an object")
            states = {}

        for char_id in characters:
            if char_id not in registry:
                add_error(errors, "UNKNOWN_CHARACTER", seg_id, f"unknown visual character: {char_id}")
                continue
            state_id = states.get(char_id)
            char_states = registry.get(char_id, {}).get("states", {})
            if state_id not in char_states:
                add_error(errors, "UNKNOWN_STATE", seg_id, f"{char_id} state {state_id!r} is not registered")
        if set(states) != set(characters):
            add_error(errors, "STATE_COVERAGE", seg_id, "character_states keys must exactly equal characters")
        for speaker in speakers:
            if speaker not in registry:
                add_error(errors, "UNKNOWN_SPEAKER", seg_id, f"unknown speaker: {speaker}")

        dialogue = segment.get("dialogue")
        if not isinstance(dialogue, list):
            add_error(errors, "DIALOGUE", seg_id, "dialogue must be an array")
            dialogue = []
        dialogue_speakers: set[str] = set()
        last_start = -1.0
        duration = float(segment.get("duration_sec") or 0)
        for idx, line in enumerate(dialogue, 1):
            if not isinstance(line, dict):
                add_error(errors, "DIALOGUE_LINE", seg_id, f"dialogue line {idx} must be an object")
                continue
            speaker = line.get("speaker")
            mode_value = line.get("mode")
            text = line.get("text")
            try:
                start = float(line.get("start_sec"))
                end = float(line.get("end_sec"))
            except (TypeError, ValueError):
                add_error(errors, "DIALOGUE_TIME", seg_id, f"dialogue line {idx} needs numeric start_sec/end_sec")
                continue
            if speaker not in speakers:
                add_error(errors, "DIALOGUE_SPEAKER", seg_id, f"line {idx} speaker {speaker!r} missing from speakers")
            if mode_value not in ALLOWED_DIALOGUE_MODES:
                add_error(errors, "DIALOGUE_MODE", seg_id, f"line {idx} mode must be dialogue or vo")
            if mode_value == "dialogue" and speaker not in characters:
                add_error(errors, "ONSCREEN_SPEAKER", seg_id, f"line {idx} dialogue speaker must be on screen")
            if not isinstance(text, str) or not text.strip():
                add_error(errors, "DIALOGUE_TEXT", seg_id, f"line {idx} text is empty")
            if start < 0 or end <= start or (duration > 0 and end > duration + 0.001):
                add_error(errors, "DIALOGUE_RANGE", seg_id, f"line {idx} time range is outside the segment")
            if start < last_start:
                add_error(errors, "DIALOGUE_ORDER", seg_id, "dialogue lines must be time ordered")
            last_start = start
            if isinstance(speaker, str):
                dialogue_speakers.add(speaker)
        if dialogue_speakers != set(speakers):
            add_error(errors, "SPEAKER_COVERAGE", seg_id, "speakers must exactly equal dialogue speakers")

        storyboard = segment.get("storyboard")
        if not isinstance(storyboard, dict):
            add_error(errors, "STORYBOARD", seg_id, "storyboard must be an object")
            storyboard = {}
        panels = storyboard.get("panels")
        if not isinstance(panels, list) or not panels:
            add_error(errors, "PANELS", seg_id, "storyboard.panels must be non-empty")
            panels = []
        panel_characters: set[str] = set()
        panel_speakers: set[str] = set()
        for expected_index, panel in enumerate(panels, 1):
            if not isinstance(panel, dict):
                add_error(errors, "PANEL", seg_id, f"panel {expected_index} must be an object")
                continue
            if panel.get("index") != expected_index:
                add_error(errors, "PANEL_ORDER", seg_id, "panel indexes must start at 1 and be consecutive")
            chars = panel.get("characters")
            panel_states = panel.get("character_states")
            speaking = panel.get("speakers", [])
            if not isinstance(chars, list) or not set(chars).issubset(set(characters)):
                add_error(errors, "PANEL_CHARACTERS", seg_id, f"panel {expected_index} has undeclared characters")
                chars = []
            if not isinstance(panel_states, dict) or set(panel_states) != set(chars):
                add_error(errors, "PANEL_STATES", seg_id, f"panel {expected_index} state keys must match panel characters")
                panel_states = {}
            for char_id in chars:
                if panel_states.get(char_id) != states.get(char_id):
                    add_error(errors, "PANEL_STATE_DRIFT", seg_id, f"panel {expected_index} changes {char_id} state")
            if not isinstance(speaking, list) or not set(speaking).issubset(set(speakers)):
                add_error(errors, "PANEL_SPEAKERS", seg_id, f"panel {expected_index} has undeclared speakers")
                speaking = []
            if not set(speaking).issubset(set(chars)):
                add_error(errors, "PANEL_LIP_OWNER", seg_id, f"panel {expected_index} dialogue speaker is not visually present")
            panel_characters.update(chars)
            panel_speakers.update(speaking)
        if panel_characters != set(characters):
            add_error(errors, "PANEL_CHARACTER_COVERAGE", seg_id, "storyboard panels must cover every visual character")
        visible_dialogue_speakers = {line.get("speaker") for line in dialogue if isinstance(line, dict) and line.get("mode") == "dialogue"}
        if panel_speakers != visible_dialogue_speakers:
            add_error(errors, "PANEL_SPEAKER_COVERAGE", seg_id, "panel speakers must exactly cover on-screen dialogue speakers")

        first_frame = segment.get("first_frame")
        if not isinstance(first_frame, dict):
            add_error(errors, "FIRST_FRAME", seg_id, "first_frame must be an object")
            first_frame = {}
        if first_frame.get("source_panel") != 1:
            add_error(errors, "FIRST_FRAME_SOURCE", seg_id, "first_frame.source_panel must be 1")
        if first_frame.get("source_storyboard") != storyboard.get("image"):
            add_error(errors, "FIRST_FRAME_STORYBOARD", seg_id, "first frame must name the same storyboard image")
        if first_frame.get("panel_export_sha256") != first_frame.get("image_sha256"):
            add_error(errors, "FIRST_FRAME_HASH", seg_id, "first frame hash must equal exported storyboard panel 1 hash")

        scene = segment.get("scene")
        if not isinstance(scene, dict) or not scene.get("id") or not scene.get("reference_image"):
            add_error(errors, "SCENE", seg_id, "scene needs id and reference_image")
            scene = {}

        ref_images = segment.get("ref_images")
        if not isinstance(ref_images, list):
            add_error(errors, "REF_IMAGES", seg_id, "ref_images must be an array")
            ref_images = []
        expected_count = len(characters) + 2
        if len(ref_images) != expected_count:
            add_error(errors, "REF_IMAGE_COUNT", seg_id, f"expected {expected_count} ref images, got {len(ref_images)}")
        slots = [item.get("slot") for item in ref_images if isinstance(item, dict)]
        if slots != list(range(1, len(ref_images) + 1)):
            add_error(errors, "REF_IMAGE_SLOTS", seg_id, "ref image slots must be consecutive from 1")
        if ref_images:
            first = ref_images[0]
            last = ref_images[-1]
            if not isinstance(first, dict) or first.get("kind") != "storyboard" or first.get("path") != storyboard.get("image"):
                add_error(errors, "REF_STORYBOARD", seg_id, "slot 1 must be this segment storyboard")
            if not isinstance(last, dict) or last.get("kind") != "scene" or last.get("path") != scene.get("reference_image"):
                add_error(errors, "REF_SCENE", seg_id, "last slot must be this segment scene reference")
        char_refs = [item for item in ref_images if isinstance(item, dict) and item.get("kind") == "character"]
        ref_characters = [item.get("character") for item in char_refs]
        if ref_characters != characters:
            add_error(errors, "REF_CHARACTER_ORDER", seg_id, "character ref order must exactly equal characters")
        for item in char_refs:
            char_id = item.get("character")
            state_id = item.get("state")
            expected_state = states.get(char_id)
            expected_path = registry.get(char_id, {}).get("states", {}).get(expected_state, {}).get("reference_sheet")
            if state_id != expected_state or item.get("path") != expected_path:
                add_error(errors, "REF_CHARACTER_STATE", seg_id, f"{char_id} ref must use its single registered segment state")
        for item in ref_images:
            if isinstance(item, dict) and item.get("kind") not in ALLOWED_REF_KINDS:
                add_error(errors, "REF_IMAGE_KIND", seg_id, f"unsupported ref image kind: {item.get('kind')}")

        ref_audios = segment.get("ref_audios")
        if not isinstance(ref_audios, list):
            add_error(errors, "REF_AUDIOS", seg_id, "ref_audios must be an array")
            ref_audios = []
        audio_speakers = [item.get("speaker") for item in ref_audios if isinstance(item, dict)]
        if audio_speakers != speakers:
            add_error(errors, "REF_AUDIO_COVERAGE", seg_id, "ref audio order must exactly equal speakers")
        for item in ref_audios:
            if not isinstance(item, dict):
                continue
            speaker = item.get("speaker")
            expected_voice = registry.get(speaker, {}).get("voice_ref")
            if item.get("path") != expected_voice:
                add_error(errors, "REF_AUDIO_MAPPING", seg_id, f"{speaker} must use its unique registered voice_ref")

        if check_files:
            path_fields: list[tuple[str, Any, str | None]] = [
                ("storyboard.image", storyboard.get("image"), None),
                ("first_frame.image", first_frame.get("image"), first_frame.get("image_sha256")),
                ("scene.reference_image", scene.get("reference_image"), None),
                ("prompt_file", segment.get("prompt_file"), None),
            ]
            for item in ref_images:
                if isinstance(item, dict):
                    path_fields.append((f"ref_images[{item.get('slot')}].path", item.get("path"), item.get("sha256")))
            for idx, item in enumerate(ref_audios, 1):
                if isinstance(item, dict):
                    path_fields.append((f"ref_audios[{idx}].path", item.get("path"), item.get("sha256")))
            for field, raw_path, expected_hash in path_fields:
                path = resolve_path(base, raw_path)
                if path is None or not path.is_file():
                    add_error(errors, "FILE_MISSING", seg_id, f"{field} does not exist: {raw_path}")
                    continue
                checked_files.add(str(path))
                if expected_hash and sha256_file(path) != expected_hash:
                    add_error(errors, "FILE_HASH", seg_id, f"{field} sha256 mismatch")

        if mode == "postflight":
            qc = segment.get("post_qc")
            if not isinstance(qc, dict):
                add_error(errors, "POST_QC", seg_id, "postflight requires post_qc")
                continue
            technical = qc.get("technical", {})
            visual = qc.get("visual", {})
            audio = qc.get("audio", {})
            if technical.get("full_decode_pass") is not True or technical.get("geometry_pass") is not True or technical.get("black_frame_pass") is not True:
                add_error(errors, "TECHNICAL_QC", seg_id, "full decode, geometry and black-frame checks must pass")
            if technical.get("width") != output_width or technical.get("height") != output_height:
                add_error(errors, "TECHNICAL_SIZE", seg_id, "decoded dimensions must equal contract output dimensions")
            if technical.get("sample_aspect_ratio") != "1:1":
                add_error(errors, "TECHNICAL_SAR", seg_id, "decoded sample aspect ratio must be 1:1")
            if str(technical.get("resize_policy")) != str(resize_policy):
                add_error(errors, "TECHNICAL_RESIZE", seg_id, "decoded resize policy evidence must match delivery contract")
            required_visual = ("identity_pass", "costume_pass", "anatomy_pass", "storyboard_order_pass")
            if any(visual.get(key) is not True for key in required_visual):
                add_error(errors, "VISUAL_QC", seg_id, "identity, costume, anatomy and storyboard order must pass")
            min_samples = max(10, len(panels) * 2)
            if int(visual.get("sampled_frames") or 0) < min_samples:
                add_error(errors, "VISUAL_COVERAGE", seg_id, f"sample at least {min_samples} frames")
            panel_reviews = visual.get("panel_reviews")
            reviewed_indexes = []
            if isinstance(panel_reviews, list):
                for panel_review in panel_reviews:
                    if not isinstance(panel_review, dict):
                        continue
                    reviewed_indexes.append(panel_review.get("index"))
                    if any(panel_review.get(key) is not True for key in ("identity_pass", "costume_pass", "speaker_face_pass")):
                        add_error(errors, "PANEL_REVIEW", seg_id, f"panel {panel_review.get('index')} did not pass identity/costume/speaker-face review")
            if reviewed_indexes != list(range(1, len(panels) + 1)):
                add_error(errors, "PANEL_REVIEW_COVERAGE", seg_id, "postflight must review every storyboard panel in order")
            if speakers:
                required_audio = ("asr_text_pass", "speaker_voice_pass", "lip_owner_pass", "timing_pass", "subtitle_pass")
                if any(audio.get(key) is not True for key in required_audio):
                    add_error(errors, "AUDIO_QC", seg_id, "ASR, voice, lip owner, timing and subtitle checks must pass")
                if audio.get("detected_speakers") != speakers:
                    add_error(errors, "DETECTED_SPEAKERS", seg_id, "detected_speakers must exactly equal expected speakers")
                try:
                    if float(audio.get("asr_character_error_rate")) > float(audio.get("asr_max_character_error_rate")):
                        add_error(errors, "ASR_THRESHOLD", seg_id, "ASR character error rate exceeds locked threshold")
                    if float(audio.get("max_lip_timing_error_sec")) > float(audio.get("lip_timing_threshold_sec")):
                        add_error(errors, "LIP_THRESHOLD", seg_id, "lip timing error exceeds locked threshold")
                except (TypeError, ValueError):
                    add_error(errors, "AUDIO_METRICS", seg_id, "postflight requires numeric ASR and lip timing metrics with thresholds")
                speaker_scores = audio.get("speaker_similarity")
                speaker_thresholds = audio.get("speaker_similarity_thresholds")
                if not isinstance(speaker_scores, dict) or not isinstance(speaker_thresholds, dict) or set(speaker_scores) != set(speakers) or set(speaker_thresholds) != set(speakers):
                    add_error(errors, "SPEAKER_METRICS", seg_id, "speaker similarity scores and calibrated thresholds must exactly cover speakers")
                else:
                    for speaker in speakers:
                        try:
                            if float(speaker_scores[speaker]) < float(speaker_thresholds[speaker]):
                                add_error(errors, "SPEAKER_THRESHOLD", seg_id, f"speaker similarity below threshold: {speaker}")
                        except (TypeError, ValueError):
                            add_error(errors, "SPEAKER_METRICS", seg_id, f"speaker metrics must be numeric: {speaker}")
            issues = qc.get("open_issues")
            if not isinstance(issues, list) or issues:
                add_error(errors, "OPEN_ISSUES", seg_id, "postflight requires an empty open_issues array")
            evidence = qc.get("evidence")
            if not isinstance(evidence, list) or len(evidence) < 2:
                add_error(errors, "QC_EVIDENCE", seg_id, "postflight requires at least two evidence paths")
            elif check_files:
                for idx, evidence_path in enumerate(evidence, 1):
                    path = resolve_path(base, evidence_path)
                    if path is None or not path.is_file():
                        add_error(errors, "QC_EVIDENCE_FILE", seg_id, f"postflight evidence {idx} missing: {evidence_path}")

    return {
        "schema": SCHEMA,
        "mode": mode,
        "status": "valid" if not errors else "invalid",
        "segment_count": len(segments),
        "checked_file_count": len(checked_files),
        "error_count": len(errors),
        "warning_count": len(warnings),
        "errors": errors,
        "warnings": warnings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--contract", required=True, type=Path)
    parser.add_argument("--mode", choices=("preflight", "postflight"), default="preflight")
    parser.add_argument("--skip-files", action="store_true", help="validate structure without checking referenced files")
    parser.add_argument("--project-root", type=Path, default=None,
                        help="resolve all relative paths against this project root; REQUIRED for file-level (non --skip-files) checks")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    try:
        data = load_json(args.contract)
        root = args.project_root.resolve() if args.project_root else None
        result = validate_contract(data, args.contract.resolve(), args.mode, not args.skip_files, root)
    except Exception as exc:
        result = {"schema": SCHEMA, "mode": args.mode, "status": "error", "error": str(exc)}
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0 if result.get("status") == "valid" else 2


if __name__ == "__main__":
    sys.exit(main())
