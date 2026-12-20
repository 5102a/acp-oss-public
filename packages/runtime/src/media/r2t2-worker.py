"""Invoke the installed T8 nodes and their isolated worker; never synthesize transcripts."""
import importlib.util
import json
import sys
import types
from pathlib import Path


def own_worker_process_tree():
    """Keep only this helper and its children in a kill-on-close Windows job."""
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes
    class Basic(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
            ("flags", wintypes.DWORD), ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t),
            ("process_limit", wintypes.DWORD), ("affinity", ctypes.c_size_t),
            ("priority", wintypes.DWORD), ("scheduling", wintypes.DWORD)]
    class Io(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in ("read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]
    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", Io), ("process_memory", ctypes.c_size_t),
            ("job_memory", ctypes.c_size_t), ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t)]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    handle = kernel.CreateJobObjectW(None, None)
    limits = Extended()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not handle or not kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not kernel.AssignProcessToJobObject(handle, kernel.GetCurrentProcess()):
        raise ctypes.WinError(ctypes.get_last_error())
    # Hold until helper process exits. No foreign service or ComfyUI process is attached.
    return handle


def main():
    owned_job = own_worker_process_tree()
    config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig"))
    root = Path(config["plugin_dir"]).resolve()
    if not (root / "nodes.py").is_file():
        raise RuntimeError("T8 R2T2 nodes.py is not installed")
    package = types.ModuleType("acp_t8_r2t2")
    package.__path__ = [str(root)]
    sys.modules[package.__name__] = package
    spec = importlib.util.spec_from_file_location(package.__name__ + ".nodes", root / "nodes.py")
    nodes = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = nodes
    spec.loader.exec_module(nodes)
    options = config["options"]
    if config.get("operation") == "subtitle_only":
        document = nodes.build_subtitles(config["raw_result"], offset_ms=options["offset_ms"],
            chinese_chars=options["chinese_chars"], english_chars=options["english_chars"],
            allow_partial=options["allow_partial"], whole_audio_draft=False)
        Path(config["result_path"]).write_text(json.dumps({"raw_result": config["raw_result"],
            "srt": nodes.render_subtitle(document, "srt"), "subtitle_document": document}, ensure_ascii=False), encoding="utf-8")
        return
    import numpy as np
    pcm = np.fromfile(config["pcm_path"], dtype="<f4")
    if pcm.size == 0 or not np.isfinite(pcm).all():
        raise ValueError("Input has no finite decoded audio samples")
    gpu_layers = config.get("worker_gpu_layers", -1)
    if type(gpu_layers) is not int or gpu_layers not in (-1, 0):
        raise ValueError("Only default GPU or explicit CPU-only R2T2 execution is supported")
    model = nodes.R2T2GGUFLoader().load(8192, 1024, 8, gpu_layers)[0]
    try:
        values = nodes.R2T2Transcribe().transcribe(
            model, {"waveform": pcm.reshape(1, 1, -1), "sample_rate": 16000},
            options["mode"], options["language"], options["context"], options["hotwords"], "mean",
            auto_gain=options["auto_gain"], stream_chunk_ms=160, subtitle_timings=True,
        )
        raw = json.loads(values[2])
        document = None
        srt = ""
        if options["generate_srt"]:
            # Use the upstream subtitle builder exactly; no fabricated sentence timestamps.
            document = nodes.build_subtitles(raw, offset_ms=options["offset_ms"],
                chinese_chars=options["chinese_chars"], english_chars=options["english_chars"],
                allow_partial=options["allow_partial"], whole_audio_draft=False)
            srt = nodes.render_subtitle(document, "srt")
        Path(config["result_path"]).write_text(json.dumps({"raw_result": raw, "srt": srt,
            "subtitle_document": document}, ensure_ascii=False), encoding="utf-8")
    finally:
        nodes.manager.unload()
        nodes.manager.close()


if __name__ == "__main__":
    main()
