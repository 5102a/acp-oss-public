export type AssetForgeMode = "casting" | "scene" | "combination" | "assembly" | "wardrobe" | "hairstyle";

/** Local planning intent only; never selects a provider or submits a task. */
export function assetForgeMode(text: string): AssetForgeMode {
  const explicit = text.match(/\bmode=(casting|scene|combination|assembly|wardrobe|hairstyle)\b/i)?.[1]?.toLowerCase();
  if (explicit) return explicit as AssetForgeMode;
  if (/随机|搭配|配方|组合清单|锁定人物|固定人物/.test(text)) return "combination";
  if (/选角|候选|挑选人物|挑.{0,10}(?:角色|个|位)|人工保留|训练集|筛选素材/.test(text)) return "casting";
  if (/换装|换发型|换背景|定妆|人物融合|穿上/.test(text)) return "assembly";
  if (/场景|风景|环境素材|空镜/.test(text)) return "scene";
  if (/发型|发色|头雕|发模/.test(text) && !/服装|衣服|穿搭/.test(text)) return "hairstyle";
  return "wardrobe";
}

export const ASSET_FORGE_REFERENCES: Record<AssetForgeMode, string> = {
  casting: "capabilities/04_casting.md", scene: "capabilities/05_scene_planning.md",
  combination: "capabilities/06_combination_planning.md", assembly: "capabilities/03_character_assembly.md",
  wardrobe: "capabilities/01_wardrobe_forge.md", hairstyle: "capabilities/02_hairstyle_forge.md",
};
