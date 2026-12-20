"""Prepare and composite actual Qwen Image Edit output for masked and expanded tools."""

import json
import sys

import cv2
import numpy as np


def read_image(path):
    image = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if image is None or image.ndim != 3 or image.shape[2] not in (3, 4):
        raise ValueError("源图或模型输出不是可解码的 RGB/RGBA 图片")
    return image


def write_image(path, image):
    if not cv2.imwrite(path, image):
        raise ValueError("无法写入 PNG 结果")


def read_mask(path, shape):
    mask = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if mask is None or mask.shape[:2] != shape[:2]:
        raise ValueError("遮罩无法解码，或与源图尺寸不一致")
    if mask.ndim == 3:
        mask = mask[:, :, 3] if mask.shape[2] == 4 else cv2.cvtColor(mask, cv2.COLOR_BGR2GRAY)
    selected = mask > 127
    count = int(np.count_nonzero(selected))
    if count == 0 or count == selected.size:
        raise ValueError("遮罩必须有非空且非全图的选区")
    return selected, count


def align_model_output(generated, shape, channels):
    if generated.shape[:2] != shape[:2]:
        generated = cv2.resize(generated, (shape[1], shape[0]), interpolation=cv2.INTER_CUBIC)
    if generated.shape[2] != channels:
        if channels == 4:
            generated = cv2.cvtColor(generated, cv2.COLOR_BGR2BGRA)
        else:
            generated = cv2.cvtColor(generated, cv2.COLOR_BGRA2BGR)
    return generated


def main():
    mode = sys.argv[1]
    if mode == "validate-mask":
        source = read_image(sys.argv[2])
        _, count = read_mask(sys.argv[3], source.shape)
        print(json.dumps({"width": source.shape[1], "height": source.shape[0], "mask_pixels": count}))
    elif mode == "prepare-green-mask":
        source = read_image(sys.argv[2])
        mask = cv2.imread(sys.argv[3], cv2.IMREAD_UNCHANGED)
        if source.shape[2] == 4 and not np.all(source[:, :, 3] == 255):
            raise ValueError("局部编辑原图必须不透明")
        if mask is None or mask.shape[:2] != source.shape[:2]:
            raise ValueError("局部编辑蒙版尺寸必须与原图一致")
        if mask.ndim == 3:
            if mask.shape[2] == 4 and not np.all(mask[:, :, 3] == 255):
                raise ValueError("二值蒙版必须不透明")
            if not np.all(mask[:, :, :3] == mask[:, :, :1]):
                raise ValueError("蒙版必须是黑白二值图片")
            mask = mask[:, :, 0]
        if not np.all((mask == 0) | (mask == 255)):
            raise ValueError("蒙版必须是黑白二值图片")
        selected = mask == 255
        if not np.any(selected) or np.all(selected):
            raise ValueError("局部编辑选区必须非空且不能覆盖整图")
        marked = source[:, :, :3].copy()
        marked[selected] = [0, 255, 0]
        write_image(sys.argv[4], marked)
        print(json.dumps({"width": source.shape[1], "height": source.shape[0], "mask_pixels": int(np.count_nonzero(selected))}))
    elif mode == "prepare-outpaint":
        source = read_image(sys.argv[2])
        width, height = int(sys.argv[4]), int(sys.argv[5])
        source_height, source_width = source.shape[:2]
        if width < source_width or height < source_height or (width == source_width and height == source_height):
            raise ValueError("目标画幅必须大于原图，且不能裁掉原图")
        if width > 2048 or height > 2048:
            raise ValueError("扩图目标最长边不能超过 2048")
        left = (width - source_width) // 2
        right = width - source_width - left
        top = (height - source_height) // 2
        bottom = height - source_height - top
        # Replicate only the boundary color. Reflection can mirror an object
        # near an edge and teach the edit model to create a duplicate object.
        padded = cv2.copyMakeBorder(source, top, bottom, left, right, cv2.BORDER_REPLICATE)
        write_image(sys.argv[3], padded)
        print(json.dumps({"width": width, "height": height, "source_width": source_width, "source_height": source_height, "x": left, "y": top}))
    elif mode == "composite-mask":
        source = read_image(sys.argv[2])
        selected, count = read_mask(sys.argv[3], source.shape)
        generated = align_model_output(read_image(sys.argv[4]), source.shape, source.shape[2])
        strength = float(sys.argv[6]) if len(sys.argv) > 6 else 0.3
        if not 0.05 <= strength <= 1.0:
            raise ValueError("局部重绘强度必须为 0.05–1.0")
        uint_mask = selected.astype(np.uint8) * 255
        base_rgb = cv2.inpaint(source[:, :, :3], uint_mask, 3, cv2.INPAINT_TELEA)
        base_rgb = cv2.GaussianBlur(base_rgb, (0, 0), 8)
        base = cv2.cvtColor(base_rgb, cv2.COLOR_BGR2BGRA) if source.shape[2] == 4 else base_rgb
        if source.shape[2] == 4:
            base[:, :, 3] = source[:, :, 3]
        distance = cv2.distanceTransform(uint_mask, cv2.DIST_L2, 3)
        # Keep a real model contribution in the edited area, but blend from a
        # locally reconstructed seam. This preserves all unselected pixels.
        weight = np.minimum(distance / 18.0, 1.0) * strength
        output = source.copy()
        mixed = np.clip(base.astype(np.float32) * (1.0 - weight[:, :, None]) + generated.astype(np.float32) * weight[:, :, None], 0, 255).astype(np.uint8)
        output[selected] = mixed[selected]
        write_image(sys.argv[5], output)
        print(json.dumps({"width": source.shape[1], "height": source.shape[0], "mask_pixels": count, "edit_strength": strength, "outside_changed_pixels": int(np.count_nonzero(np.any(output[~selected] != source[~selected], axis=1))), "inside_changed_pixels": int(np.count_nonzero(np.any(output[selected] != source[selected], axis=1)))}))
    elif mode == "composite-outpaint":
        source = read_image(sys.argv[2])
        generated = read_image(sys.argv[3])
        width, height, left, top = map(int, sys.argv[5:9])
        if width < source.shape[1] or height < source.shape[0] or left < 0 or top < 0 or left + source.shape[1] > width or top + source.shape[0] > height:
            raise ValueError("扩图尺寸或原图定位不合法")
        generated = align_model_output(generated, (height, width), source.shape[2])
        baseline = cv2.copyMakeBorder(source, top, height - source.shape[0] - top, left, width - source.shape[1] - left, cv2.BORDER_REPLICATE)
        yy, xx = np.indices((height, width))
        dx = np.maximum(np.maximum(left - xx, xx - (left + source.shape[1] - 1)), 0)
        dy = np.maximum(np.maximum(top - yy, yy - (top + source.shape[0] - 1)), 0)
        weight = np.clip((np.maximum(dx, dy) - 40.0) / 48.0, 0.0, 1.0)[:, :, None]
        output = np.clip(baseline.astype(np.float32) * (1.0 - weight) + generated.astype(np.float32) * weight, 0, 255).astype(np.uint8)
        output[top:top + source.shape[0], left:left + source.shape[1]] = source
        write_image(sys.argv[4], output)
        print(json.dumps({"width": width, "height": height, "source_x": left, "source_y": top, "source_changed_pixels": int(np.count_nonzero(np.any(output[top:top + source.shape[0], left:left + source.shape[1]] != source, axis=2)))}))
    else:
        raise ValueError("未知图片编辑模式")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(2)
