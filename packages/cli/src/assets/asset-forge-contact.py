"""Render extracted still-image assets without cropping; never touches originals."""
import argparse
import hashlib
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8-sig"))
    if manifest.get("schema") != "asset-forge-extract-v1" or not manifest.get("assets"):
        raise ValueError("需要 asset-forge extract 产生的非空 manifest")
    # Validate every source before writing any contact sheets.
    for asset in manifest["assets"]:
        path = Path(asset["path"])
        if hashlib.sha256(path.read_bytes()).hexdigest() != asset["sha256"]:
            raise ValueError("提取素材 SHA 已改变：" + asset["candidate_id"])
        with Image.open(path) as image:
            image.verify()
    out = Path(args.out_dir).resolve()
    out.mkdir(parents=True, exist_ok=False)
    font_path = next((p for p in [Path("C:/Windows/Fonts/msyh.ttc"), Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")] if p.exists()), None)
    font = ImageFont.truetype(str(font_path), 22) if font_path else ImageFont.load_default()
    small = ImageFont.truetype(str(font_path), 17) if font_path else ImageFont.load_default()
    outputs = []
    for offset in range(0, len(manifest["assets"]), 5):
        canvas = Image.new("RGB", (1700, 800), "#f6f2ed")
        draw = ImageDraw.Draw(canvas)
        for i, asset in enumerate(manifest["assets"][offset:offset + 5]):
            with Image.open(asset["path"]) as original:
                image = ImageOps.exif_transpose(original).convert("RGB")
                image.thumbnail((328, 640))
                canvas.paste(image, (i * 340 + (340 - image.width) // 2, 12 + (640 - image.height) // 2))
            draw.text((i * 340 + 12, 667), asset["name"][:19], font=font, fill="#22252b")
            draw.text((i * 340 + 12, 701), asset["candidate_id"][:30], font=small, fill="#696969")
            label = "人工保留" if asset.get("manual_keep") else "本地素材"
            if asset.get("score") is not None:
                label += f" | 偏好分 {asset['score']:.4f}"
            draw.text((i * 340 + 12, 733), label, font=small, fill="#486252")
            draw.text((i * 340 + 12, 765), asset.get("framing", "unknown")[:23], font=small, fill="#696969")
        path = out / f"contact_{offset // 5 + 1:02d}.jpg"
        canvas.save(path, quality=95)
        outputs.append(str(path))
    print(json.dumps({"count": len(manifest["assets"]), "sheets": outputs, "originals_changed": False}, ensure_ascii=False))


if __name__ == "__main__":
    main()
