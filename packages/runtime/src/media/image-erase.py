"""Remove a mask-defined region from real image pixels with OpenCV inpaint."""

import json
import sys

import cv2
import numpy as np


def fail(message: str) -> None:
    raise ValueError(message)


def main() -> None:
    source_path, mask_path, output_path, report_path, method, radius_text = sys.argv[1:7]
    source = cv2.imread(source_path, cv2.IMREAD_UNCHANGED)
    raw_mask = cv2.imread(mask_path, cv2.IMREAD_UNCHANGED)
    if source is None or raw_mask is None:
        fail("输入图片或遮罩无法解码")
    if source.ndim != 3 or source.shape[2] not in (3, 4):
        fail("输入图片必须是 RGB/RGBA 像素")
    height, width = source.shape[:2]
    if width > 8192 or height > 8192 or width * height > 16_000_000:
        fail("图片尺寸超出图像消除限制")
    if raw_mask.shape[:2] != source.shape[:2]:
        fail("遮罩尺寸必须与原图完全相同")
    if raw_mask.ndim == 2:
        gray = raw_mask
    elif raw_mask.shape[2] == 4 and np.min(raw_mask[:, :, 3]) < np.max(raw_mask[:, :, 3]):
        gray = raw_mask[:, :, 3]
    else:
        gray = cv2.cvtColor(raw_mask[:, :, :3], cv2.COLOR_BGR2GRAY)
    mask = np.where(gray > 127, 255, 0).astype(np.uint8)
    pixels = int(np.count_nonzero(mask))
    if pixels == 0:
        fail("遮罩没有选中任何像素")
    if pixels >= width * height:
        fail("遮罩不能覆盖整张图片")
    radius = float(radius_text)
    if method not in ("telea", "ns") or radius < 1 or radius > 50:
        fail("仅支持 telea/ns 算法及 1–50 的半径")
    rgb = source[:, :, :3]
    algorithm = cv2.INPAINT_TELEA if method == "telea" else cv2.INPAINT_NS
    result = cv2.inpaint(rgb, mask, radius, algorithm)
    # OpenCV preserves unmasked RGB pixels. Keep original alpha bytes as well.
    if source.shape[2] == 4:
        result = np.dstack((result, source[:, :, 3]))
    if not cv2.imwrite(output_path, result):
        fail("无法写出处理后的 PNG")
    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump({"width": width, "height": height, "mask_pixels": pixels, "method": method, "radius": radius}, handle)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, IndexError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
