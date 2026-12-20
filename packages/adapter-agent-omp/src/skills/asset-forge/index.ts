/**
 * Asset Forge Engine
 * 提供服装穿搭规格生成、发型头雕规格生成与人物穿搭融合能力
 */

import {
  ASSET_CARRIERS,
  COMMERCIAL_STUDIO_LIGHTING,
  DEFAULT_ASSET_RENDER_CONTRACT,
  NEGATIVE_PROMPTS,
  PromptAssembler,
} from './prompt-assembler.ts';
import type {
  AssetRenderContract,
  CharacterAnchor,
  CharacterOutfitAssembly,
  CharacterOutfitAssemblyResult,
  HairstyleCategory,
  HairstyleSpec,
  WardrobeCategory,
  WardrobeSpec,
} from './types.ts';

export * from './types.ts';
export * from './prompt-assembler.ts';

/**
 * 意图关键词解析字典
 */
interface StylePreset {
  category: WardrobeCategory;
  fabrics: string[];
  silhouetteAndCut: string[];
  colorPalette: string[];
  details: string[];
  tags: string[];
}

interface HairPreset {
  category: HairstyleCategory;
  hairColor: string;
  curlsAndTexture: string[];
  lengthAndStructure: string[];
  finishQuality: string[];
  tags: string[];
}

export class AssetForgeEngine {
  /**
   * 根据自然语言意图生成服装人台打样规范
   * @param intent 用户自然语言意图（例如：“新中式少女刺绣马面裙”、“高级粗花呢小香风西装”）
   */
  public static generateWardrobeSpec(intent: string, options?: Partial<WardrobeSpec>): WardrobeSpec {
    const preset = this.inferWardrobePreset(intent);

    const name = options?.name || intent.trim();
    const category = options?.category || preset.category;
    const fabrics = options?.fabrics && options.fabrics.length > 0 ? options.fabrics : preset.fabrics;
    const silhouetteAndCut =
      options?.silhouetteAndCut && options.silhouetteAndCut.length > 0
        ? options.silhouetteAndCut
        : preset.silhouetteAndCut;
    const colorPalette =
      options?.colorPalette && options.colorPalette.length > 0 ? options.colorPalette : preset.colorPalette;
    const details = options?.details && options.details.length > 0 ? options.details : preset.details;

    const fullPrompt =
      options?.fullPrompt ||
      PromptAssembler.assembleWardrobePrompt({
        name,
        fabrics,
        silhouetteAndCut,
        colorPalette,
        details,
      });

    const tags = Array.from(new Set([...(options?.tags || []), ...preset.tags]));

    return {
      type: 'costume',
      name,
      category,
      fabrics,
      silhouetteAndCut,
      colorPalette,
      details,
      tags,
      fullPrompt,
      negativePrompt: options?.negativePrompt || NEGATIVE_PROMPTS.COSTUME,
      renderContract: options?.renderContract || { ...DEFAULT_ASSET_RENDER_CONTRACT },
    };
  }

  /**
   * 根据自然语言意图生成发型头雕打样规范
   * @param intent 用户自然语言意图（例如：“冷棕法式慵懒大波浪”、“高颅顶锁骨直发”）
   */
  public static generateHairstyleSpec(intent: string, options?: Partial<HairstyleSpec>): HairstyleSpec {
    const preset = this.inferHairstylePreset(intent);

    const name = options?.name || intent.trim();
    const category = options?.category || preset.category;
    const hairColor = options?.hairColor || preset.hairColor;
    const curlsAndTexture =
      options?.curlsAndTexture && options.curlsAndTexture.length > 0
        ? options.curlsAndTexture
        : preset.curlsAndTexture;
    const lengthAndStructure =
      options?.lengthAndStructure && options.lengthAndStructure.length > 0
        ? options.lengthAndStructure
        : preset.lengthAndStructure;
    const finishQuality =
      options?.finishQuality && options.finishQuality.length > 0 ? options.finishQuality : preset.finishQuality;

    const fullPrompt =
      options?.fullPrompt ||
      PromptAssembler.assembleHairstylePrompt({
        name,
        hairColor,
        curlsAndTexture,
        lengthAndStructure,
        finishQuality,
      });

    const tags = Array.from(new Set([...(options?.tags || []), ...preset.tags]));

    return {
      type: 'hairstyle',
      name,
      category,
      hairColor,
      curlsAndTexture,
      lengthAndStructure,
      finishQuality,
      tags,
      fullPrompt,
      negativePrompt: options?.negativePrompt || NEGATIVE_PROMPTS.HAIRSTYLE,
      renderContract: options?.renderContract || { ...DEFAULT_ASSET_RENDER_CONTRACT },
    };
  }

  /**
   * 人物穿戴融合组装 (Character Dressing Assembly)
   * 将人物长相锚点 + 选定服装卡 + 选定发型卡融合为最终组合生图指令
   */
  public static assembleCharacterOutfit(
    char: CharacterAnchor,
    outfit: {
      wardrobe: WardrobeSpec | { name?: string; tags: string[]; fullPrompt?: string };
      hairstyle?: HairstyleSpec | { name?: string; tags: string[]; fullPrompt?: string };
      sceneBackground?: string;
      styleModifier?: string;
    },
  ): CharacterOutfitAssemblyResult {
    return PromptAssembler.assembleCharacterOutfitPrompt({
      character: char,
      wardrobe: outfit.wardrobe,
      hairstyle: outfit.hairstyle,
      sceneBackground: outfit.sceneBackground,
      styleModifier: outfit.styleModifier,
    });
  }

  /**
   * 启发式解析服装意图
   */
  private static inferWardrobePreset(intent: string): StylePreset {
    const lower = intent.toLowerCase();

    // 新中式 / 国风 / 汉服 / 旗袍 / 马面裙
    if (
      lower.includes('中式') ||
      lower.includes('汉服') ||
      lower.includes('马面') ||
      lower.includes('旗袍') ||
      lower.includes('国风')
    ) {
      return {
        category: '01_新中式与国风汉服',
        fabrics: ['heavy mulberry silk crepe', 'brocade silk with gold embroidery', 'delicate chiffon overlay'],
        silhouetteAndCut: ['mandarin standing collar jacket', 'crisp pleated horse-face skirt', 'loose elegant silhouette'],
        colorPalette: ['deep cyan', 'cloud white', 'gilded gold thread accents'],
        details: ['handcrafted frog frog buttons', 'golden thread crane embroidery', 'side slit panel'],
        tags: ['neo-chinese', 'standing-collar', 'horse-face-skirt', 'mulberry-silk', 'gold-embroidery'],
      };
    }

    // 高级定制 / 晚礼服 / 礼服 / 红毯
    if (lower.includes('高定') || lower.includes('礼服') || lower.includes('晚礼服') || lower.includes('红毯')) {
      return {
        category: '02_高级定制与晚礼服',
        fabrics: ['duchess satin', 'shimmering organza', 'layered tulle'],
        silhouetteAndCut: ['corset bodice', 'flowing mermaid train', 'off-shoulder neckline'],
        colorPalette: ['midnight navy', 'champagne shimmer', 'silver reflections'],
        details: ['intricate beadwork', 'cinched waist', 'cascading floor-length hemline'],
        tags: ['haute-couture', 'evening-gown', 'duchess-satin', 'corset-silhouette', 'beadwork'],
      };
    }

    // 西装 / 职场 / 大衣 / 风衣 / 粗花呢 / 小香风
    if (
      lower.includes('西装') ||
      lower.includes('大衣') ||
      lower.includes('风衣') ||
      lower.includes('职场') ||
      lower.includes('小香风') ||
      lower.includes('粗花呢')
    ) {
      return {
        category: '03_职场精英与西装大衣',
        fabrics: ['tweed bouclé', 'structured virgin wool', 'silk lining'],
        silhouetteAndCut: ['tailored double-breasted blazer', 'wide-leg pleated trousers', 'sharp shoulder pads'],
        colorPalette: ['charcoal grey', 'cream ivory', 'matte brass accents'],
        details: ['peak lapels', 'horn buttons', 'tailored waist darting'],
        tags: ['tailored-blazer', 'tweed-boucle', 'wide-leg-trousers', 'power-suit', 'minimalist-chic'],
      };
    }

    // 机能 / 工装 / 户外
    if (lower.includes('工装') || lower.includes('机能') || lower.includes('户外') || lower.includes('冲锋衣')) {
      return {
        category: '05_机能工装与户外运动',
        fabrics: ['ripstop nylon', 'waterproof gore-tex shell', 'tactical webbing strap'],
        silhouetteAndCut: ['oversized cargo hooded jacket', 'modular utility multi-pocket pants'],
        colorPalette: ['stealth matte black', 'military olive green', 'reflective 3M accents'],
        details: ['quick-release fidlock buckle', 'waterproof taped zippers', 'drawstring hem'],
        tags: ['techwear', 'tactical-cargo', 'ripstop-nylon', 'modular-pockets', 'urban-outdoor'],
      };
    }

    // 默认现代都市潮流
    return {
      category: '04_现代都市与日常潮流',
      fabrics: ['premium combed cotton', 'washed denim twill', 'soft cashmere blend'],
      silhouetteAndCut: ['contemporary relaxed drop-shoulder cut', 'clean straight-leg silhouette'],
      colorPalette: ['neutral oat milk beige', 'soft ash grey', 'washed indigo'],
      details: ['clean minimal seams', 'subtle contrast topstitching'],
      tags: ['urban-chic', 'minimalist-wardrobe', 'relaxed-silhouette', 'premium-fabric'],
    };
  }

  /**
   * 启发式解析发型意图
   */
  private static inferHairstylePreset(intent: string): HairPreset {
    const lower = intent.toLowerCase();

    // 法式卷 / 慵懒卷 / 木马卷 / 大波浪 / 蛋卷头
    if (
      lower.includes('法式') ||
      lower.includes('慵懒') ||
      lower.includes('波浪') ||
      lower.includes('卷') ||
      lower.includes('蛋卷')
    ) {
      return {
        category: '03_慵懒法式卷与木马卷',
        hairColor: 'cold mocha brown',
        curlsAndTexture: ['relaxed french lazy waves', 'airy volume at the roots', 'natural S-curve curls'],
        lengthAndStructure: ['long hair falling gracefully past shoulders', 'feathered curtain bangs'],
        finishQuality: ['healthy glossy sheen', 'touchable soft hair strands', 'subtle highlights'],
        tags: ['french-waves', 'cold-brown', 'lazy-curls', 'curtain-bangs', 'voluminous'],
      };
    }

    // 直发 / 锁骨发 / 黑长直 / 齐肩
    if (lower.includes('直') || lower.includes('锁骨') || lower.includes('齐肩')) {
      return {
        category: '01_高光直发与齐肩锁骨发',
        hairColor: 'jet obsidian black',
        curlsAndTexture: ['pin-straight glass hair texture', 'flat-ironed smoothness', 'sleek root finish'],
        lengthAndStructure: ['collarbone length bob cut', 'blunt cut ends with subtle face-framing layers'],
        finishQuality: ['mirror-like hair reflection', 'ultra-silky finish', 'zero frizz'],
        tags: ['glass-hair', 'straight-hair', 'collarbone-length', 'obsidian-black', 'sleek'],
      };
    }

    // 马尾 / 编发
    if (lower.includes('马尾') || lower.includes('编发') || lower.includes('活力')) {
      return {
        category: '04_高马尾与活力编发',
        hairColor: 'chestnut warm brown',
        curlsAndTexture: ['textured pony wave', 'clean pulled back roots', 'playful baby hairs'],
        lengthAndStructure: ['sleek high ponytail perched on crown', 'wrapped hair strand around band'],
        finishQuality: ['dynamic movement', 'satin sheen', 'firm hold texture'],
        tags: ['high-ponytail', 'pulled-back', 'chestnut-brown', 'sleek-crown', 'sporty-chic'],
      };
    }

    // 盘发 / 发髻 / 古风盘发
    if (lower.includes('盘发') || lower.includes('发髻') || lower.includes('复古') || lower.includes('新中式')) {
      return {
        category: '05_复古盘发与新中式发髻',
        hairColor: 'deep espresso black',
        curlsAndTexture: ['smooth sculptural twists', 'delicate curved wisps around temples'],
        lengthAndStructure: ['low elegant chignon bun at nape', 'artistic hair loop architecture'],
        finishQuality: ['porcelain glossy shine', 'lacquered smooth finish'],
        tags: ['elegant-chignon', 'low-bun', 'espresso-black', 'vintage-updo', 'sculptural-hair'],
      };
    }

    // 短发 / 鲻鱼头 / 狼尾
    if (lower.includes('短发') || lower.includes('鲻鱼') || lower.includes('狼尾') || lower.includes('pixie')) {
      return {
        category: '06_利落短发与中性鲻鱼头',
        hairColor: 'ash platinum blonde',
        curlsAndTexture: ['textured choppy layers', 'micro fringe', 'tousled feathered crown'],
        lengthAndStructure: ['short pixie cut with elongated tapered nape'],
        finishQuality: ['matte clay texture with subtle separation', 'edgy definition'],
        tags: ['pixie-cut', 'short-hair', 'platinum-ash', 'choppy-layers', 'androgynous'],
      };
    }

    // 默认大波浪
    return {
      category: '02_浪漫大波浪与蛋卷头',
      hairColor: 'caramel amber brown',
      curlsAndTexture: ['romantic cascade waves', 'bouncy spiral curls', 'fluffy side part'],
      lengthAndStructure: ['waist-length flowing tresses', 'soft face-framing fringe'],
      finishQuality: ['luxurious salon blowout finish', 'radiant gloss strands'],
      tags: ['romantic-waves', 'caramel-brown', 'voluminous-curls', 'salon-blowout'],
    };
  }
}
