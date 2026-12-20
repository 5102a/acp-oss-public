/**
 * Asset Forge Types
 * 虚拟服装人台 (Wardrobe) 与发型头雕 (Hairstyle) 资产规范与人物融合契约
 */

/**
 * 资产类型：服装穿搭 vs 发型头雕
 */
export type AssetType = 'costume' | 'hairstyle';

/**
 * 服装大类分类
 */
export type WardrobeCategory =
  | '01_新中式与国风汉服'
  | '02_高级定制与晚礼服'
  | '03_职场精英与西装大衣'
  | '04_现代都市与日常潮流'
  | '05_机能工装与户外运动'
  | '06_二次元与特种制服'
  | string;

/**
 * 发型分类
 */
export type HairstyleCategory =
  | '01_高光直发与齐肩锁骨发'
  | '02_浪漫大波浪与蛋卷头'
  | '03_慵懒法式卷与木马卷'
  | '04_高马尾与活力编发'
  | '05_复古盘发与新中式发髻'
  | '06_利落短发与中性鲻鱼头'
  | string;

/**
 * 渲染输出契约与生成参数
 */
export interface AssetRenderContract {
  /** 宽高比默认 9:16 */
  aspectRatio: '9:16';
  /** 分辨率宽度，默认 768 */
  width: number;
  /** 分辨率高度，默认 1344 */
  height: number;
  /** 极速采样步数，默认 8 步 Turbo */
  steps: number;
  /** CFG scale，默认 1.0 */
  cfg: number;
  /** 建议模型基模 (Krea 2 Turbo 文生图 / Qwen-Image-2.1 改图) */
  model: string;
}

/**
 * 服装穿搭资产规范定义
 */
export interface WardrobeSpec {
  /** 资产类型：固定 costume */
  type: 'costume';
  /** 服装资产名称（如 黛青立领刺绣马面裙） */
  name: string;
  /** 分类 */
  category: WardrobeCategory;
  /** 面料与材质 (如 mulberry silk crepe, tweed bouclé, acetate satin) */
  fabrics: string[];
  /** 版型与几何剪裁 (如 mandarin standing collar, pleated horse-face skirt, a-line silhouette) */
  silhouetteAndCut: string[];
  /** 颜色搭配 (如 deep cyan, golden thread embroidery, matte black) */
  colorPalette: string[];
  /** 细节装饰 (如 metal buckle, hand-sewn pearl buttons, crisp pleats) */
  details?: string[];
  /** 标准检索与复用标签 (prompt_tags) */
  tags: string[];
  /** 四层组装生成的生图提示词 */
  fullPrompt: string;
  /** 负向提示词 (防面部/防真人模特/防肢体扭曲) */
  negativePrompt: string;
  /** 渲染输出契约 */
  renderContract: AssetRenderContract;
}

/**
 * 发型头雕资产规范定义
 */
export interface HairstyleSpec {
  /** 资产类型：固定 hairstyle */
  type: 'hairstyle';
  /** 发型资产名称（如 冷棕法式慵懒大波浪） */
  name: string;
  /** 分类 */
  category: HairstyleCategory;
  /** 发色 (如 cold brown, honey blonde, espresso black) */
  hairColor: string;
  /** 卷度与纹理 (如 french waves, airy volume, natural beach curls, pin-straight glass hair) */
  curlsAndTexture: string[];
  /** 长度与发型结构 (如 shoulder-length, long hair falling past shoulders, curtain bangs) */
  lengthAndStructure: string[];
  /** 光泽质感 (如 high gloss strands, healthy hair sheen, silky texture) */
  finishQuality?: string[];
  /** 标准检索与复用标签 (prompt_tags) */
  tags: string[];
  /** 四层组装生成的生图提示词 */
  fullPrompt: string;
  /** 负向提示词 (防五官/防躯干服装/防低画质) */
  negativePrompt: string;
  /** 渲染输出契约 */
  renderContract: AssetRenderContract;
}

/**
 * 角色身份锚点
 */
export interface CharacterAnchor {
  /** 角色标识或姓名 */
  idOrName: string;
  /** 性别或主体描述 (如 1girl, 1boy, 1woman) */
  subject: string;
  /** 面部与外貌特征 (如 realistic portrait, 20yo east asian beauty, delicate eyes, natural makeup) */
  facialFeatures: string;
  /** 角色专用 LoRA 或参考图特征绑定（可选） */
  loraTriggers?: string[];
}

/**
 * 角色穿搭与发型融合上下文
 */
export interface CharacterOutfitAssembly {
  /** 目标角色锚点 */
  character: CharacterAnchor;
  /** 选定的服装卡（支持对象规范或标签描述） */
  wardrobe: WardrobeSpec | { name?: string; tags: string[]; fullPrompt?: string };
  /** 选定的发型卡（可选） */
  hairstyle?: HairstyleSpec | { name?: string; tags: string[]; fullPrompt?: string };
  /** 目标场景与环境光 (如 in luxury modern art gallery, warm cinematic lighting) */
  sceneBackground?: string;
  /** 艺术风格与画质后缀 */
  styleModifier?: string;
}

/**
 * 融合生成的完整输出
 */
export interface CharacterOutfitAssemblyResult {
  /** 融合生成提示词 */
  prompt: string;
  /** 负向提示词 */
  negativePrompt: string;
  /** 9:16 输出尺寸契约 */
  renderContract: AssetRenderContract;
  /** 涉及的资产标签汇总 */
  aggregatedTags: string[];
}
