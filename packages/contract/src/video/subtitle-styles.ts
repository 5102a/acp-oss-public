/** Display-only presets, shared with the local ASS renderer. No schema/runtime imports. */
const CLASSIC_SUBTITLE_STYLES = [
  { id: 'clean', name: '简洁白字', genres: '通用 · 纪录 · 原声', description: '清晰白字，轻描边，短淡入淡出', color: '#f4f4f4', font_size: 60, spacing: 4, outline_px: 2.2, shadow_px: 1.2, fade_in_ms: 80, fade_out_ms: 80 },
  { id: 'lyric', name: '暖光抒情', genres: '抒情 · 民谣 · 慢歌', description: '暖白细字，舒展字距，柔和渐显', color: '#f6e8cf', font_size: 56, spacing: 5, outline_px: 1.8, shadow_px: 1.4, fade_in_ms: 320, fade_out_ms: 240 },
  { id: 'story', name: '电影叙事', genres: '叙事 · 氛围 · 影视', description: '收敛字距与柔和阴影，安静切换', color: '#e9e9e9', font_size: 54, spacing: 2, outline_px: 2.4, shadow_px: 2, fade_in_ms: 160, fade_out_ms: 160 },
  { id: 'pop', name: '明亮流行', genres: '流行 · 青春 · 轻快', description: '淡金大字，轻微由虚到实', color: '#ffe4a3', font_size: 64, spacing: 3, outline_px: 2.8, shadow_px: 1, fade_in_ms: 120, fade_out_ms: 100 },
  { id: 'pulse', name: '节奏律动', genres: '电子 · 摇滚 · 说唱', description: '冰白强调，每句轻微放大入场，不闪烁', color: '#d9f8ff', font_size: 64, spacing: 2, outline_px: 3, shadow_px: 0.8, fade_in_ms: 70, fade_out_ms: 80 },
  { id: 'slide', name: '整句滑入淡出', genres: '通用 · 抒情 · 流行', description: '整句短距离滑入、稳定停留后淡出，不逐字卡点', color: '#f4f4f4', font_id: 'yahei', font_size: 64, spacing: 2, outline_px: 2.2, shadow_px: 1, fade_in_ms: 160, fade_out_ms: 180 },
] as const;
export const SUBTITLE_FONTS = [
  { id: 'hei', name: '黑体 · 厚重', family: 'SimHei', file: 'simhei.ttf' },
  { id: 'kai', name: '楷体 · 手写笔意', family: 'KaiTi', file: 'simkai.ttf' },
  { id: 'song', name: '宋体 · 衬线', family: 'SimSun', file: 'simsun.ttc' },
  { id: 'fang', name: '仿宋 · 细长', family: 'FangSong', file: 'simfang.ttf' },
  { id: 'yahei', name: '雅黑 · 现代', family: 'Microsoft YaHei', file: 'msyh.ttc' },
  { id: 'yahei-bold', name: '雅黑粗体 · 饱满', family: 'Microsoft YaHei', file: 'msyhbd.ttc' },
] as const;
const artBase = { font_size: 68, spacing: 2, outline_px: 3, shadow_px: 0, fade_in_ms: 100, fade_out_ms: 100 };
export const ART_SUBTITLE_STYLES = [
  { ...artBase, id: 'art-comic', name: '漫画撞色', genres: '热血 · 青春 · 流行', description: '胖字、双重粗描边、斜切与硬投影', color: '#ffe247', accent: '#ff5470', font_id: 'hei' },
  { ...artBase, id: 'art-neon', name: '赛博霓虹', genres: '电子 · 夜景 · 迷幻', description: '空心字、双层光晕与霓虹边缘', color: '#e9fcff', accent: '#14dfff', font_id: 'hei' },
  { ...artBase, id: 'art-brush', name: '水墨书写', genres: '国风 · 摇滚 · 史诗', description: '楷书笔意、拉伸斜势与朱砂重影', color: '#fff2d2', accent: '#c32f39', font_id: 'kai' },
  { ...artBase, id: 'art-metal', name: '金属立体', genres: '摇滚 · 史诗 · 力量', description: '宽扁字形、八层立体挤出与金色高光', color: '#fff2bb', accent: '#bf8026', font_id: 'hei' },
  { ...artBase, id: 'art-collage', name: '拼贴怪趣', genres: '独立 · 俏皮 · 实验', description: '双色交替、字形宽窄变化与错落感', color: '#ff95cd', accent: '#b7ff55', font_id: 'song' },
  { ...artBase, id: 'art-glitch', name: '故障重影', genres: '说唱 · 实验 · 赛博', description: '横向变形、红蓝错版与双色重影，不频闪', color: '#f3f4ff', accent: '#00ebdb', font_id: 'yahei-bold' },
] as const;
const letteringBase = { font_size: 76, spacing: 2, outline_px: 0.8, shadow_px: 0, fade_in_ms: 100, fade_out_ms: 100 };
/** Reusable lettering counterparts of the ten approved concept directions. */
export const LETTERING_SUBTITLE_STYLES = [
  { ...letteringBase, id: 'letter-blade', name: '01 · 破锋摇滚', genres: '摇滚 · 热血 · 力量', description: '尖角衬线、斜切笔画与紧凑字势', color: '#fff1d6', accent: '#d64b3c', font_id: 'hei' },
  { ...letteringBase, id: 'letter-dry', name: '02 · 飞白疾书', genres: '民谣 · 国风 · 独立', description: '手写笔意、飞白层次与疾书节奏', color: '#fff3dd', accent: '#b55c42', font_id: 'kai' },
  { ...letteringBase, id: 'letter-paper', name: '03 · 折纸构字', genres: '电子 · 概念 · 实验', description: '折线字形、切面分色与几何结构', color: '#eadcff', accent: '#9a79dc', font_id: 'yahei' },
  { ...letteringBase, id: 'letter-ribbon', name: '04 · 丝带流韵', genres: '抒情 · 流动 · 浪漫', description: '流畅笔势与双色丝带层次', color: '#ddfff2', accent: '#459b9c', font_id: 'kai' },
  { ...letteringBase, id: 'letter-carved', name: '05 · 金石破笔', genres: '叙事 · 史诗 · 摇滚', description: '斜切刻字、断笔留白与朱砂切面', color: '#fff2d5', accent: '#e46847', font_id: 'hei' },
  { ...letteringBase, id: 'letter-ink', name: '06 · 泼墨连锋', genres: '国风 · 豪放 · 高潮', description: '浓墨书写、厚重笔锋与局部朱砂', color: '#fff5e1', accent: '#b83d50', font_id: 'kai' },
  { ...letteringBase, id: 'letter-bands', name: '07 · 折带交错', genres: '流行 · 节奏 · 概念', description: '折面构字、双色分段与短距离叠带', color: '#ffb59f', accent: '#b8424f', font_id: 'yahei' },
  { ...letteringBase, id: 'letter-script', name: '08 · 长锋行书', genres: '国风 · 抒情 · 摇滚', description: '行书连笔、利落出锋，保留正常字高', color: '#e5efff', accent: '#688cb9', font_id: 'kai' },
  { ...letteringBase, id: 'letter-soft', name: '09 · 软锋圆角', genres: '青春 · 轻快 · 俏皮', description: '圆润笔画、饱满而有棱角', color: '#ffc28d', accent: '#a6503d', font_id: 'yahei' },
  { ...letteringBase, id: 'letter-silk', name: '10 · 绸墨交融', genres: '独立 · 氛围 · 浪漫', description: '书写字形与青色错层，连贯而舒展', color: '#f4f0df', accent: '#65b5ad', font_id: 'yahei' },
] as const;
export const SUBTITLE_STYLES = [...CLASSIC_SUBTITLE_STYLES, ...ART_SUBTITLE_STYLES, ...LETTERING_SUBTITLE_STYLES] as const;
export type SubtitleStyleId = typeof SUBTITLE_STYLES[number]['id'];
export type SubtitleAppearance = { font_id?: string; color?: string; accent?: string; position_x?: number; position_y?: number; font_size?: number; font_bold?: boolean };
export const MV_PREFLIGHT_SUBTITLES = { style_id: 'letter-soft', font_id: 'yahei', position_x: 50, position_y: 85, font_size: 54, font_bold: false } as const;
/** Editor defaults; legacy ASS margins remain in the renderer for verification. */
export const SUBTITLE_POSITION_DEFAULTS = {
  '9:16': { position_x: 50, position_y: 80 },
  '16:9': { position_x: 50, position_y: 80 },
} as const;
export const SUBTITLE_APPEARANCE_DEFAULTS = { ...SUBTITLE_POSITION_DEFAULTS['9:16'], font_size: 78, font_bold: true } as const;
