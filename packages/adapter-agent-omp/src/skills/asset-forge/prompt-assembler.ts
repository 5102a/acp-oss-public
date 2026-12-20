/**
 * Asset Forge Prompt Assembler
 * 四层物理标准化提示词装配引擎
 * 1. 资产防污染纯净载体层 (杜绝变脸污染)
 * 2. 面料材质与几何剪裁层 (动态发散)
 * 3. 商业摄影棚拍布光层 (Commercial Studio Lighting)
 * 4. 输出契约参数锁定 (9:16, 768x1344, 8 步 Turbo)
 */

import type {
  AssetRenderContract,
  CharacterAnchor,
  CharacterOutfitAssembly,
  CharacterOutfitAssemblyResult,
  HairstyleSpec,
  WardrobeSpec,
} from './types.ts';

/**
 * 资产防污染纯净载体常量
 */
export const ASSET_CARRIERS = {
  /** 服装人台载体：杜绝真人面部与肢体五官污染 */
  COSTUME:
    'displayed on a tailor mannequin dress form, faceless minimalist mannequin, standing pole, 3d draped silhouette',
  /** 发型头雕载体：光滑素体无五官陶瓷头雕 */
  HAIRSTYLE:
    'showcase on a faceless minimalist female mannequin bust, smooth porcelain head sculpt without facial features',
} as const;

/**
 * 商业摄影棚拍布光层常量
 */
export const COMMERCIAL_STUDIO_LIGHTING =
  'studio softbox key light, subtle rim light, specular fabric highlights, clean neutral grey studio backdrop, 8k resolution, masterpiece';

/**
 * 默认渲染契约 (9:16 竖屏, 8 步 Turbo)
 */
export const DEFAULT_ASSET_RENDER_CONTRACT: AssetRenderContract = {
  aspectRatio: '9:16',
  width: 768,
  height: 1344,
  steps: 8,
  cfg: 1.0,
  model: 'krea-turbo',
};

/**
 * 默认防污染负向提示词
 */
export const NEGATIVE_PROMPTS = {
  COSTUME:
    'human face, real model, head, facial features, eyes, mouth, nose, human skin, limbs, hands, fingers, bad drapery, low resolution, blurry, watermark, noisy',
  HAIRSTYLE:
    'human face, eyes, lips, mouth, nose, detailed facial features, real human model, full body, clothing, complex garments, torso, messy background, low resolution, blurry',
  OUTFIT_FUSION:
    'mannequin, dress form, faceless bust, disfigured, distorted, bad anatomy, bad hands, missing fingers, extra limbs, low quality, blurry, watermark',
} as const;

export class PromptAssembler {
  /**
   * 装配服装人台打样提示词
   */
  public static assembleWardrobePrompt(params: {
    name: string;
    fabrics: string[];
    silhouetteAndCut: string[];
    colorPalette: string[];
    details?: string[];
  }): string {
    const carrierLayer = ASSET_CARRIERS.COSTUME;

    // 面料材质与几何剪裁层
    const subjectTokens: string[] = [];
    if (params.name) subjectTokens.push(params.name);
    if (params.colorPalette.length > 0) subjectTokens.push(params.colorPalette.join(', '));
    if (params.silhouetteAndCut.length > 0) subjectTokens.push(params.silhouetteAndCut.join(', '));
    if (params.fabrics.length > 0) subjectTokens.push(params.fabrics.join(', '));
    if (params.details && params.details.length > 0) subjectTokens.push(params.details.join(', '));

    const subjectLayer = subjectTokens.join(', ');
    const lightingLayer = COMMERCIAL_STUDIO_LIGHTING;

    return `${carrierLayer}, ${subjectLayer}, ${lightingLayer}`;
  }

  /**
   * 装配发型头雕打样提示词
   */
  public static assembleHairstylePrompt(params: {
    name: string;
    hairColor: string;
    curlsAndTexture: string[];
    lengthAndStructure: string[];
    finishQuality?: string[];
  }): string {
    const carrierLayer = ASSET_CARRIERS.HAIRSTYLE;

    // 发色与卷度结构层
    const hairTokens: string[] = [];
    if (params.name) hairTokens.push(params.name);
    if (params.hairColor) hairTokens.push(`${params.hairColor} hair`);
    if (params.curlsAndTexture.length > 0) hairTokens.push(params.curlsAndTexture.join(', '));
    if (params.lengthAndStructure.length > 0) hairTokens.push(params.lengthAndStructure.join(', '));
    if (params.finishQuality && params.finishQuality.length > 0) hairTokens.push(params.finishQuality.join(', '));

    const hairLayer = hairTokens.join(', ');
    const lightingLayer = COMMERCIAL_STUDIO_LIGHTING;

    return `${carrierLayer}, ${hairLayer}, ${lightingLayer}`;
  }

  /**
   * 装配人物融合穿戴提示词 (Character Dressing Assembly)
   * 组装公式：
   * 1girl/1boy, [人物外貌与长相特征], [发型卡 prompt_tags 发型发色], wearing [服装卡 prompt_tags 服装与面料], standing in [目标场景背景], cinematic lighting, 8k
   */
  public static assembleCharacterOutfitPrompt(assembly: CharacterOutfitAssembly): CharacterOutfitAssemblyResult {
    const char = assembly.character;
    const parts: string[] = [];

    // 1. 角色主体与特征
    if (char.subject) parts.push(char.subject);
    if (char.loraTriggers && char.loraTriggers.length > 0) parts.push(char.loraTriggers.join(', '));
    if (char.facialFeatures) parts.push(char.facialFeatures);

    // 2. 发型卡特征
    const hairTags: string[] = [];
    if (assembly.hairstyle) {
      if ('tags' in assembly.hairstyle && assembly.hairstyle.tags?.length > 0) {
        hairTags.push(...assembly.hairstyle.tags);
      } else if ('fullPrompt' in assembly.hairstyle && assembly.hairstyle.fullPrompt) {
        hairTags.push(assembly.hairstyle.fullPrompt);
      }
      if (hairTags.length > 0) {
        parts.push(hairTags.join(', '));
      }
    }

    // 3. 服装穿搭特征
    const wardrobeTags: string[] = [];
    if (assembly.wardrobe) {
      if ('tags' in assembly.wardrobe && assembly.wardrobe.tags?.length > 0) {
        wardrobeTags.push(...assembly.wardrobe.tags);
      } else if ('fullPrompt' in assembly.wardrobe && assembly.wardrobe.fullPrompt) {
        wardrobeTags.push(assembly.wardrobe.fullPrompt);
      }
      if (wardrobeTags.length > 0) {
        parts.push(`wearing ${wardrobeTags.join(', ')}`);
      }
    }

    // 4. 场景背景与灯光
    const scene = assembly.sceneBackground || 'in minimalist modern interior, cinematic soft lighting';
    parts.push(scene);

    // 5. 风格后缀
    const styleModifier = assembly.styleModifier || 'cinematic portrait, masterpiece, ultra-detailed, 8k resolution';
    parts.push(styleModifier);

    const prompt = parts.join(', ');
    const aggregatedTags = Array.from(new Set([...hairTags, ...wardrobeTags]));

    return {
      prompt,
      negativePrompt: NEGATIVE_PROMPTS.OUTFIT_FUSION,
      renderContract: { ...DEFAULT_ASSET_RENDER_CONTRACT },
      aggregatedTags,
    };
  }
}
