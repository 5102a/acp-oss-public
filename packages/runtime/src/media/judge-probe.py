"""Measure real image/video/audio samples for the Judge Agent."""

import json
import math
import subprocess
import sys

import cv2
import numpy as np


def probe(path):
    completed = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
        capture_output=True, text=True, timeout=20, check=True,
    )
    return json.loads(completed.stdout)


def audio_metrics(path, duration):
    completed = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", path,
         "-t", str(min(max(duration, 1), 30)), "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        capture_output=True, timeout=45, check=True,
    )
    samples = np.frombuffer(completed.stdout, dtype="<i2").astype(np.float32) / 32768.0
    if samples.size == 0:
        raise ValueError("音频解码后没有采样")
    rms = float(np.sqrt(np.mean(samples * samples)))
    peak = float(np.max(np.abs(samples)))
    window = 320
    frames = samples[:samples.size // window * window].reshape(-1, window)
    silence = float(np.mean(np.sqrt(np.mean(frames * frames, axis=1)) < 0.003)) if frames.size else 0.0
    return {"sample_rate": 16000, "analyzed_seconds": round(samples.size / 16000, 3),
            "rms_dbfs": round(20 * math.log10(max(rms, 1e-9)), 2),
            "peak_dbfs": round(20 * math.log10(max(peak, 1e-9)), 2),
            "clipped_fraction": round(float(np.mean(np.abs(samples) >= 0.999)), 6),
            "silent_window_fraction": round(silence, 4)}


def image_metrics(image):
    gray = cv2.cvtColor(image[:, :, :3], cv2.COLOR_BGR2GRAY)
    return {"width": int(image.shape[1]), "height": int(image.shape[0]),
            "mean_luma": round(float(gray.mean()), 2),
            "laplacian_variance": round(float(cv2.Laplacian(gray, cv2.CV_64F).var()), 2),
            "black_pixel_fraction": round(float(np.mean(gray < 10)), 4),
            "alpha": bool(image.shape[2] == 4)}


def video_metrics(path, duration):
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("视频无法由 OpenCV 解码")
    times = np.linspace(0, min(max(duration - 0.05, 0), 30), num=min(8, max(2, int(duration * 2)))).tolist()
    frames = []
    for time in times:
        capture.set(cv2.CAP_PROP_POS_MSEC, time * 1000)
        okay, frame = capture.read()
        if okay and frame is not None:
            frames.append(cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (160, 90)))
    capture.release()
    if not frames:
        raise ValueError("视频没有可解码帧")
    motion = [float(np.mean(np.abs(frames[index].astype(np.float32) - frames[index - 1].astype(np.float32)))) for index in range(1, len(frames))]
    return {"sampled_frames": len(frames), "mean_frame_difference": round(float(np.mean(motion)) if motion else 0.0, 3),
            "sampled_black_fraction": round(float(np.mean([np.mean(frame < 10) for frame in frames])), 4)}


def main():
    path, mime = sys.argv[1], sys.argv[2].lower()
    info = probe(path)
    streams = info.get("streams", [])
    visual = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    audio = next((stream for stream in streams if stream.get("codec_type") == "audio"), None)
    duration = float(info.get("format", {}).get("duration") or 0)
    result = {"mime_type": mime, "duration_seconds": round(duration, 3),
              "video_codec": visual.get("codec_name") if visual else None,
              "audio_codec": audio.get("codec_name") if audio else None,
              "has_audio": bool(audio)}
    if mime.startswith("image/"):
        image = cv2.imread(path, cv2.IMREAD_UNCHANGED)
        if image is None or image.ndim != 3 or image.shape[2] not in (3, 4):
            raise ValueError("图片无法解码")
        result.update(image_metrics(image))
    elif mime.startswith("video/"):
        if not visual or duration <= 0:
            raise ValueError("视频没有可播放画面或时长")
        result.update({"width": int(visual.get("width") or 0), "height": int(visual.get("height") or 0),
                       "fps": visual.get("avg_frame_rate")})
        result.update(video_metrics(path, duration))
    elif mime.startswith("audio/"):
        if not audio or duration <= 0:
            raise ValueError("音频没有可播放音轨或时长")
    else:
        raise ValueError("Judge 只接受图片、视频或音频")
    if audio:
        result.update(audio_metrics(path, duration))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
