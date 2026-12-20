"""ACP-owned frozen asset rules for historical receipt verification only.
Migrated source SHA256: 4447805aaa36b49a639e37d2caf88af052a8f3c8eb95a5f119a298e07531dcce
No legacy package imports or generation entry point.
"""
from typing import Optional
import re

PORTRAIT_CARRIER_BASE = (
    "masterpiece ultra clean close-up beauty portrait photography, collarbone and neck clearly visible, "
    "sleek tight pulled-back hair bun, clean neat hairline, ears fully visible, clean sharp jawline, "
    "strictly no bangs, no stray hair covering forehead or face, "
    "wearing minimalist plain seamless tube top, bare shoulders, "
    "authentic skin texture, delicate natural pores, luminous glowing skin, sparkling catchlights in eyes, ultra detailed iris, "
    "pure solid white background, seamless white cyclorama, clean shadowless studio backdrop, softbox beauty flat lighting, "
    "isolated on pure white, 8k resolution, masterpiece"
)

PORTRAIT_NEGATIVE_PROMPT = (
    "messy hair, loose bangs covering forehead, hair covering ears, hair covering eyes, stray hairs, "
    "coat, jacket, thick sweater, patterned shirt, complex clothing, high collar covering neck, "
    "earrings, necklace, jewelry, sunglasses, glasses, hat, headband, "
    "blurry, low quality, distorted, bad eyes, asymmetric eyes, cross-eyed, bad anatomy, "
    "dark background, grey background, colored background, outdoor, complex background, noisy background, shadow"
)

HEAD_PORTRAIT_CARRIER_BASE = (
    "masterpiece ultra high-end commercial beauty headshot portrait, complete gorgeous female head with beautiful hairstyle and stunning face, "
    "impeccably styled hair with voluminous high cranial vault, silky hair strands with specular highlights, "
    "exquisite photorealistic facial features, authentic skin texture with delicate pores, luminous glowing skin, sparkling catchlights in eyes, "
    "wearing minimalist plain seamless tube top, bare shoulders, graceful collarbone and neck clearly visible, "
    "soft commercial high-key beauty studio lighting, softbox illumination, "
    "pure solid white background, seamless white cyclorama, clean shadowless studio backdrop, "
    "isolated on pure white, 8k resolution, masterpiece"
)

HEAD_PORTRAIT_NEGATIVE_PROMPT = (
    "faceless, mannequin, dummy, porcelain head, doll, featureless face, "
    "coat, jacket, thick sweater, patterned shirt, heavy clothing, complex outfit, high collar covering neck, "
    "earrings, necklace, jewelry, sunglasses, glasses, hat, cap, headband, "
    "blurry, low quality, distorted, bad eyes, asymmetric eyes, cross-eyed, bad anatomy, "
    "dark background, grey background, colored background, outdoor, complex background, noisy background, ground shadow"
)

COSTUME_CARRIER_BASE = (
    "displayed on a tailor mannequin dress form, faceless minimalist mannequin, standing pole, "
    "3d draped silhouette, photorealistic fabric texture, high fashion lookbook photography, "
    "soft commercial high-key studio lighting, pure solid white background, seamless white cyclorama, "
    "clean shadowless studio backdrop, isolated on pure white, 8k resolution, masterpiece"
)

HAIRSTYLE_CARRIER_BASE = (
    "showcase on a faceless minimalist female mannequin bust, smooth white porcelain head sculpt without facial features, "
    "crisp individual hair strands, specular highlights, volumetric salon lighting, "
    "strictly hair only, no clothing, no jewelry, no accessories, no sunglasses, "
    "pure solid white background, seamless white cyclorama, clean shadowless studio backdrop, "
    "isolated on pure white, 8k resolution, masterpiece"
)

ACCESSORY_CARRIER_BASE = (
    "high-end luxury jewelry and fashion accessory showcase, displayed on a minimalist white velvet jewelry display stand or white acrylic pedestal, "
    "isolated single accessory item only, strictly no clothing, no full outfit, no shoes, no stockings, no human face, "
    "close-up macro product photography, sparkling specular diamond reflections, razor-sharp metallic luster, "
    "soft commercial studio lighting, pure solid white background, seamless white cyclorama, clean shadowless backdrop, "
    "isolated on pure white, 8k resolution, masterpiece"
)

FOOTWEAR_CARRIER_BASE = (
    "luxury footwear showcase, a matching pair of shoes, two shoes standing together side by side, left shoe and right shoe, complete matched pair, "
    "displayed on a minimalist white display block, strictly no legs, no feet, no stockings, no socks, no human body, "
    "isolated footwear commercial lookbook product photography, authentic leather and fabric texture, subtle ambient studio lighting, "
    "pure solid white background, seamless white cyclorama, clean shadowless backdrop, isolated on pure white, 8k resolution, masterpiece"
)

HOSIERY_CARRIER_BASE = (
    "luxury hosiery legwear showcase, displayed on a pair of smooth white porcelain mannequin legs form, "
    "both legs standing together as a matched pair, stockinged feet only, sheer stockings completely covering feet and toes, "
    "strictly no shoes, no high heels, no boots, no pumps, no footwear, bare stockinged feet on white floor, "
    "ultra-delicate sheer fabric texture, subtle sheen and elasticity, soft commercial studio lighting, "
    "pure solid white background, seamless white cyclorama, clean shadowless backdrop, isolated on pure white, 8k resolution, masterpiece"
)

DEFAULT_NEGATIVE_PROMPT = (
    "real human face, facial features, eyes, nose, mouth, skin pores, blurry, low quality, "
    "cartoon, flat lay, wrinkles, distorted, ugly, bad anatomy, grey background, dark background, "
    "colored background, outdoor, complex background, gradient background, noisy background, ground shadow"
)

CATEGORY_SPECIFIC_NEGATIVES = {
    "hosiery": (
        "shoes, high heels, heels, pumps, boots, sandals, sneakers, slippers, loafers, footwear, "
        "leather shoes, shoe soles, red sole, buckles, straps on feet, clothes, dress, skirt, pants, jeans, "
        "shorts, underwear, bra, top, torso, arms, head, face, one leg, single leg, missing leg, cut off leg"
    ),
    "footwear": (
        "single shoe, only one shoe, half pair, missing shoe, odd shoes, one foot, human legs, legs, feet, toes, "
        "mannequin legs, human body, torso, model, stockings, socks, pantyhose, hosiery, pants, dress, skirt, jeans, trousers, face"
    ),
    "accessory": (
        "full clothing, dress, jacket, coat, pants, full outfit, body, model, face, shoes, stockings, boots, human hands"
    ),
    "hairstyle": (
        "clothing, dress, shirt, jacket, necklace, earrings, jewelry, hair clips, accessories, sunglasses, glasses, shoes, stockings, human face, realistic facial features, eyes, nose, mouth"
    ),
    "costume": (
        "human head, human face, eyes, nose, mouth"
    )
}

def build_negative_prompt(asset_type: str, custom_neg: Optional[str] = None) -> str:
    if asset_type == "portrait":
        return custom_neg if custom_neg else PORTRAIT_NEGATIVE_PROMPT
    if asset_type == "head":
        return custom_neg if custom_neg else HEAD_PORTRAIT_NEGATIVE_PROMPT
    base = custom_neg if custom_neg else DEFAULT_NEGATIVE_PROMPT
    specific = CATEGORY_SPECIFIC_NEGATIVES.get(asset_type, "")
    if specific:
        return f"{base}, {specific}"
    return base

def sanitize_name(name: str) -> str:
    """清理文件名中的非法字符"""
    cleaned = re.sub(r'[\\/*?:"<>|]', "_", name.strip())
    return re.sub(r"\s+", "_", cleaned)

def build_asset_prompt(asset_type: str, user_prompt: str, camera_angle: str = "") -> str:
    """自动将用户对服装/发型/配饰/鞋履/丝袜的描述、最佳展示角度与专业纯白底无影棚拍载体词融合"""
    parts = [user_prompt.strip().rstrip(",")]
    if camera_angle and camera_angle.strip():
        parts.append(camera_angle.strip().rstrip(","))
    if asset_type == "costume":
        parts.append(COSTUME_CARRIER_BASE)
    elif asset_type == "hairstyle":
        parts.append(HAIRSTYLE_CARRIER_BASE)
    elif asset_type == "accessory":
        parts.append(ACCESSORY_CARRIER_BASE)
    elif asset_type == "footwear":
        parts.append(FOOTWEAR_CARRIER_BASE)
    elif asset_type == "hosiery":
        parts.append(HOSIERY_CARRIER_BASE)
    elif asset_type == "portrait":
        parts.append(PORTRAIT_CARRIER_BASE)
    elif asset_type == "head":
        parts.append(HEAD_PORTRAIT_CARRIER_BASE)
    return ", ".join(parts)
