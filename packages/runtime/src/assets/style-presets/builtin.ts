import type { StylePresetDefinitionInput } from '@acp/contract';
import { ACCENT_ENHANCE_TEMPLATE, CANDIDATE_MEDIUMS, REAL_PERSON_DESIGNER_NOTE_ZH, REAL_PERSON_MOLE_CLAIMED, REAL_PERSON_MOLE_CLAIMED_ZH, REAL_PERSON_MOLE_OFFER, REAL_PERSON_MOLE_OFFER_ZH, REAL_PERSON_TEXTURE, REAL_PERSON_TEXTURE_ZH, REAL_SKIN_ENHANCE_TEMPLATE, SKIN_MARKS } from '../candidate-style.ts';

/**
 * The built-in 风格预设 catalog: the ONE data file for the first batch (docs/plans/style-preset-library-20261108.md, first batch list from the coordinator, 2026-11-08).
 * Replacing the batch means editing this array only; nothing else in the code names a preset except the 真人质感 alias (`REALISM_PRESET_ID`).
 *
 * Field rules for an entry (the service validates every definition with `StylePresetDefinition` at load, a bad entry stops the Runtime from starting):
 * - `preset_id` is `builtin.<dimension>.<name>` with the dimension of the definition; ids never change; the first batch is revision 1. Changing the TEXT of an
 *   existing preset needs a higher `revision` (a batch keeps the revision it froze).
 * - `dimension` is one of the registry (contract STYLE_DIMENSIONS); `applies_to` must be a subset of what that dimension allows.
 * - `prompt.en` goes to the Krea 2 prompt, `prompt.zh` to the Qwen edit and the design writer. `lead_en` / `lead_zh` open the line ("Necklace:"); a preset with
 *   `variants` uses the variant text after its lead and `prompt` only as the fallback; `by_category` swaps the whole fragment per category.
 * - `provides` / `requires` / `excludes` / `claims` / `needs_visible` use the closed trait list of the contract; they drive conflicts, locking, placement
 *   hand-over (`claims`) and the shot that shows every accent (`needs_visible`).
 * - `post_pass` (a paid single-image edit per candidate) is allowed for built-in presets only. Several presets with a post-pass in one batch merge into ONE edit per candidate:
 *   a preset with `marks` (真人质感) brings the whole-image skin template, a mark preset (美人痣, 泪痣, 面部亮片) brings `placements`, one edit sentence per variant.
 * - `ui.hint` ≤160 characters, `summary` ≤80, `name` ≤24; a variant has `label` ≤24 (shown as the candidate tag), `en` ≤240, `zh` ≤160.
 */
export type BuiltinStylePreset = { preset_id: string; revision: number; verified_at: string | null; definition: StylePresetDefinitionInput };

const PERSON = ['person'] as const, ALL = ['person', 'animal', 'object', 'scene', 'general'] as const, OTHERS = ['animal', 'object', 'scene', 'general'] as const;
/**
 * The calibration sentences of the genre, tone and colour presets (trial review 2026-11-08, design doc section 11): a photograph stays a photograph, a colour grade changes
 * colours only. They go before the adult sentence of a preset that has one.
 */
const STAY_EN = 'stay in the render medium the rest of the prompt sets (a photograph stays a photograph)', STAY_ZH = '保持其余描述设定的画风（照片仍是照片）';
const GRADE_EN = 'a color grade only, it does not change the place or the objects', GRADE_ZH = '只调颜色，不改变地点和物件';
/**
 * Round-3 calibration (second trial review, 2026-11-08, design doc section 11): the first batch's genre, light and colour texts say the medium both ways, because the
 * review caught illustration baselines turning into photographs as often as the other way round. `LIGHT_*` is the short form for the lighting presets (stack budget).
 */
const STAY_BOTH_EN = 'stay in the render medium the rest of the prompt sets (a photograph stays a photograph, an illustration stays an illustration)', STAY_BOTH_ZH = '保持其余描述设定的画风（照片仍是照片，插画仍是插画）';
const LIGHT_EN = 'lighting only; photo stays photo, drawing stays drawing', LIGHT_ZH = '只改光线；照片仍是照片，画作仍是画作';
const GRADE_MEDIUM_EN = 'a color grade only, the place, the objects and the render medium stay as set (photo stays photo, drawing stays drawing)', GRADE_MEDIUM_ZH = '只调颜色，地点、物件和画风保持原样（照片仍是照片，画作仍是画作）';
/**
 * 美人痣, 泪痣 and 面部亮片 (round 4, user decision 2026-11-08): the text-to-image model (Krea 2) ignored these three in three rounds of trials whatever the wording, so they are
 * added by a local edit AFTER the image is generated (a post-pass like the 真人质感 skin pass; every post-pass preset of a batch merges into ONE edit per candidate). The generation
 * text is therefore minimal: it only keeps the skin of the place plain and the face in frame, so the picture does not fight the edit. The edit sentences are Chinese (the Qwen
 * edit): the exact place by the person's OWN left and right, dark brown for a mole, the size told against the face, "清楚可见", the count for gems.
 */
const moleZh = (place: string, name: string, size: string) => `在${place}添加一颗清楚可见的深棕色圆形${name}（位置以人物自己的左右为准，不是画面的左右）：直径约为脸宽的${size}，比雀斑大一圈，和眉毛一样深，边缘清晰，一眼就能看到，只加这一颗`;
const SIDE_ZH = '（位置以人物自己的左右为准，不是画面的左右）';
const placement = (variant_id: string, zh: string) => ({ variant_id, zh });
const markPass = (label_zh: string, placements: ReturnType<typeof placement>[]) => ({ kind: 'qwen_edit' as const, label_zh, edit_zh: ACCENT_ENHANCE_TEMPLATE, marks: [], placements });
/** A text edit that must hit: the claim override of 真人质感 is the texture text with one phrase swapped, and a texture text that drifts away from the phrase must stop the Runtime, not silently drop the swap. */
const swapped = (text: string, from: string, to: string): string => { if (!text.includes(from)) throw new Error(`built-in style preset: phrase not found: ${from}`); return text.replace(from, () => to); };
const variant = (id: string, label: string, en: string, zh: string) => ({ id, label, en, zh });
const entry = (preset_id: string, definition: Omit<StylePresetDefinitionInput, 'format'>, verified_at: string | null = null, revision = 1): BuiltinStylePreset => ({ preset_id, revision, verified_at, definition: { format: 1, ...definition } });

/** The four media of the old rotation and the two new ones: one fragment per category (person text for people, the plain text for everything else). */
const medium = (id: string, name: string, summary: string, zh: string, provides: StylePresetDefinitionInput['provides'], person: string, other: string, applies: readonly ('person' | 'animal' | 'object' | 'scene' | 'general')[] = ALL, hint = summary, revision = 1, otherZh = zh) => {
  const fragment = (en: string, text = zh) => ({ en, zh: text, lead_en: 'Render medium:', lead_zh: '画风：' });
  return entry(`builtin.medium.${id}`, { name, summary, dimension: 'medium', applies_to: [...applies], provides, replaces: ['medium_rotation'], prompt: fragment(person),
    by_category: Object.fromEntries(OTHERS.filter(category => applies.includes(category)).map(category => [category, fragment(other, otherZh)])), ui: { hint } }, null, revision);
};

type RotatingStyle = readonly [id: string, label: string, en: string, zh: string];
/**
 * A preset whose every candidate wears another style of the same family (hair, outfit, accessories with several forms). A candidate gets ONLY its style's text, so each style
 * repeats the direction and carries the adult sentence itself when the preset has one: `adult` for looks that suggest youth, `glamour` for the 性感 presets (adult, no nudity,
 * excludes the youthful and Q-version looks).
 */
const rotating = (preset_id: string, o: { name: string; summary: string; dimension: 'hair' | 'outfit' | 'face' | 'accessory'; leadEn: string; leadZh: string; en: string; zh: string; hint: string;
  styles: readonly RotatingStyle[]; visible?: StylePresetDefinitionInput['needs_visible']; adult?: boolean; glamour?: boolean; provides?: StylePresetDefinitionInput['provides']; claims?: StylePresetDefinitionInput['claims']; revision?: number }) => {
  const tailEn = o.glamour ? '; the subject is an adult, no nudity' : o.adult ? '; the subject is an adult' : '', tailZh = o.glamour ? '；人物是成年人，不裸露' : o.adult ? '；人物是成年人' : '';
  return entry(preset_id, { name: o.name, summary: o.summary, dimension: o.dimension, applies_to: [...PERSON],
    provides: [...o.provides ?? [], ...o.glamour ? ['glamour' as const] : []], claims: o.claims ?? [], needs_visible: o.visible ?? [], excludes: o.glamour ? ['youthful_campus', 'chibi'] : [],
    prompt: { lead_en: o.leadEn, lead_zh: o.leadZh, en: `${o.en}${tailEn}`, zh: `${o.zh}${tailZh}` },
    variants: o.styles.map(([id, label, en, zh]) => variant(id, label, `${o.en}, ${en}${tailEn}`, `${o.zh}，${zh}${tailZh}`)), ui: { hint: o.hint } }, null, o.revision ?? 1);
};

export const BUILTIN_STYLE_PRESETS: readonly BuiltinStylePreset[] = [
  // ---- skin: 真人质感 carries the existing, measured texts and the paid skin pass; its texts are the code constants, not copies.
  entry('builtin.skin.real-person', {
    name: '真人质感', summary: '真实拍摄的真人皮肤：毛孔、绒毛、自然肤色，不磨皮不美颜', dimension: 'skin', applies_to: [...PERSON],
    provides: ['photographic'], requires: ['photographic'], excludes: ['semi-real', 'anime', '3d', 'painterly', 'illustrated'], replaces: ['casting', 'medium_rotation'],
    prompt: { en: REAL_PERSON_TEXTURE, zh: REAL_PERSON_TEXTURE_ZH },
    // A chosen mole is this person's mark: the texture text stops offering one and says that the placed mark is the only mole (round 3: the placed mark wins).
    claim_overrides: [{ when: 'mole', prompt: {
      en: swapped(REAL_PERSON_TEXTURE, REAL_PERSON_MOLE_OFFER, REAL_PERSON_MOLE_CLAIMED),
      zh: swapped(REAL_PERSON_TEXTURE_ZH, REAL_PERSON_MOLE_OFFER_ZH, REAL_PERSON_MOLE_CLAIMED_ZH) } }],
    designer_note_zh: REAL_PERSON_DESIGNER_NOTE_ZH,
    post_pass: { kind: 'qwen_edit', label_zh: '质感增强（只加皮肤细节）', edit_zh: REAL_SKIN_ENHANCE_TEMPLATE, marks: SKIN_MARKS.map(zh => ({ zh, claims: /痣/.test(zh) ? ['mole' as const] : ['freckle' as const],
      fallback_zh: zh.includes('；') ? zh.split('；').filter(part => !/痣/.test(part)).join('；') || undefined : undefined })) },
    ui: { hint: '整批是真实拍摄的真人照片：看得见毛孔和细小绒毛，肤色有自然深浅，每人带一两处自己的小特征，不磨皮、不美颜；固定写实摄影，生成后每张再做一次质感增强。',
      confirm_zh: '真人质感：已勾选。每张都是真实拍摄的真人照片，保留毛孔与细小绒毛，每人带一两处自己的小痣或淡雀斑，皮肤年轻紧致，不磨皮、不美颜。', cost_note: '约 39 币/张，2026-11-07 实测' },
  }, null, 5),
  // Round 3: the glow was only a lighting difference on a smooth baseline. It is now a named satin highlight on four places, and the medium stays whatever the rest of the prompt sets.
  entry('builtin.skin.soft-glow', {
    name: '柔光细腻', summary: '皮肤柔和透亮、细腻，额头、鼻梁、颧骨有一层看得见的缎面光泽', dimension: 'skin', applies_to: [...PERSON],
    // Round 4: still weak on a single image. The sheen is now a named bright stripe on the top of both cheekbones, the nose bridge, the center of the forehead and the chin, plus a wet-looking glow on the cheek apples.
    prompt: { en: 'Dewy, luminous young skin with a strong, clearly visible satin sheen: a bright highlight stripe along the top of both cheekbones, down the nose bridge and across the center of the forehead and the chin, and a soft wet-looking glow on the cheek apples that reads at a glance; smooth, plump and even, with no wrinkles, forehead lines, nasolabial folds or under-eye bags; a satin finish, no heavy retouching; keep the render medium the rest of the prompt sets.',
      zh: '年轻、水润透亮的皮肤，带一层强而清楚可见的缎面光泽：两侧颧骨高处、鼻梁、额头中央和下巴各有一道明亮的高光，苹果肌上是一层湿润透亮的光泽，一眼就能看到；饱满光滑、肤色均匀，没有皱纹、抬头纹、法令纹和眼袋；缎面质感，不过度修图；保持其余描述设定的画风。' },
    ui: { hint: '比真人质感更柔和的细腻肤质，不额外花钱，也不限定写实摄影。' },
  }, null, 4),

  // ---- face accents: the seven 点缀 of the adornments branch. Revision 2 (trial review 2026-11-08): moles were invisible ("tiny", "faint"), eye makeup and glitter
  // too heavy. Revision 3 (second review): the moles and the sparkle were still invisible and the eye accent too faint; every form now says what it is, how big, where, how many
  // and that it is clearly visible. The English words (Krea 2) are terse on purpose - place, color, size and visibility stay, the repeated boilerplate went - because a stack
  // of eight presets has to fit the 2000-character cap (tests/style-presets-rules.test.ts); the Chinese words (Qwen edit, design writer) have no such cap and stay full.
  entry('builtin.face.eye-accent', {
    name: '眼妆点缀', summary: '眼周的彩色眼影、细眼线或珠光，每张换一款', dimension: 'face', applies_to: [...PERSON], provides: ['face-paint'], claims: ['face-paint'], needs_visible: ['face', 'eyes'],
    prompt: { lead_en: 'Eye accent:', lead_zh: '眼妆点缀：', en: 'a clearly visible, sheer, tasteful eye makeup accent on a small area, no dark rim around the eyes', zh: '清楚可见但轻薄克制的小面积眼妆点缀，比整张脸的妆更淡，眼周不出现深色一圈' },
    // Round 3 (medium): round 1 was heavy (dark magenta, a theatrical wing), round 2 nearly invisible. Each style names color, place and both eyes, and says it reads at a glance.
    variants: [
      variant('rose-wash', '眼尾玫瑰晕染', 'a light pale-rose eyeshadow tint on the outer corners of both upper lids, softly blended into the skin, never bold; none under the eyes, no redness', '两只眼睛的上眼睑外眼角各有一抹很浅的玫瑰色眼影，晕开到和肤色融在一起，只是淡淡一层，不浓；眼下不上色，不泛红'),
      variant('champagne-shimmer', '眼睑香槟细闪', 'a bright champagne-gold metallic shimmer over the whole upper lid of both eyes up to the crease, glinting, a golden sheen you see at a glance; nothing under the eyes', '两只眼睛的整个上眼睑到眼窝各有一层明亮的香槟金金属珠光，会反光，是一眼就看得见的金色光泽；只在眼皮上，眼下不上色'),
      variant('brown-wing', '浅棕细眼线', 'a clearly visible thin soft-brown eyeliner on both upper lash lines with a short upward flick; no heavy wing', '两只眼睛的上睫毛根各有一条清楚的细浅棕眼线，眼尾带一小段上扬，一眼就看得见；不画粗眼线'),
      variant('coral-lower', '下睫珊瑚色', 'a clearly visible thin coral-orange eyeliner along the lower lash line of both eyes from the middle to the outer corner, a warm line you see at a glance; none on the upper lid', '两只眼睛的下睫毛根各有一条清楚的细珊瑚橘色眼线，从中间画到外眼角，是一眼就看得见的暖色细线；上眼睑不画'),
      variant('plum-smoky', '眼窝梅子透色', 'a light sheer plum-pink shadow only in the lid crease of both upper lids, pale and softly blended; nothing on the eyeballs, irises stay natural dark brown', '两只眼睛的上眼睑褶皱处各有一层很淡的梅子粉色眼影，浅而柔和地晕开；只在眼皮上，眼球和虹膜保持自然的深棕色，不画烟熏'),
    ],
    ui: { hint: '眼周一抹清楚可见的彩色眼影、细眼线或珠光，精致不夸张；每张自动换一款，各款出现的次数均衡。需要看清眼周，会用胸像近景。' },
  }, null, 4),
  entry('builtin.face.face-sparkle', {
    name: '面部亮片', summary: '生成后用图片编辑贴上数量明确的亮片或水钻，每张换一款', dimension: 'face', applies_to: [...PERSON], provides: ['glitter'], claims: ['glitter'], needs_visible: ['face'],
    // Round 4: added by a local edit after the image exists (Krea 2 dropped the sparkle in three rounds). The generation text only keeps the place plain; the edit sentence of each
    // style names the item, the exact place, the count, the size against the face and that each piece glints.
    prompt: { en: 'Natural, bare skin on the cheekbones and temples', zh: '颧骨和太阳穴的皮肤自然干净' },
    designer_note_zh: '面部亮片在生成后用图片编辑添加，不由 prompt 生成：prompt 里不要写亮片、水钻或闪粉，颧骨、眼尾、太阳穴的皮肤保持干净自然。',
    variants: [
      variant('rhinestones-eye', '眼尾三颗水钻', 'Natural, bare skin under the eyes', '眼下皮肤自然干净'),
      variant('silver-cheek', '颧骨银色亮粉', 'Natural, bare skin on the cheekbones', '颧骨皮肤自然干净'),
      variant('pearl-gems', '颧骨珍珠贴钻', 'Natural, bare skin on the cheekbones', '颧骨皮肤自然干净'),
      variant('temple-sequins', '太阳穴幻彩亮片', 'Natural, bare skin at the temples', '太阳穴皮肤自然干净'),
    ],
    post_pass: markPass('添加面部亮片（生成后局部编辑）', [
      placement('rhinestones-eye', `在人物自己的左眼外眼角正下方的皮肤上贴恰好三颗圆形透明水钻${SIDE_ZH}，排成一条短斜线，每颗直径约为脸宽的三十分之一，每颗都有一个明亮的白色高光点，一眼就能看到；右眼下面不加`),
      placement('silver-cheek', '在两侧颧骨高处各撒一片银色亮粉，每侧约二十颗细小而独立的亮点，每颗都有明亮的反光，清楚可见，一眼就能看出是闪亮的亮粉；不要涂成一片灰色，不要把皮肤修成油光'),
      placement('pearl-gems', `在人物自己的左侧颧骨上贴恰好五颗圆形珍珠白贴钻${SIDE_ZH}，排成整齐的弧线，每颗约豌豆粒大小（直径约为脸宽的二十分之一），每颗都有白色高光，一眼就能看到；右脸颊上不加`),
      placement('temple-sequins', `在人物自己的左侧太阳穴旁贴一簇整齐的七片幻彩小亮片${SIDE_ZH}，每片都反光，一眼就能看到；脸上其他地方不加`),
    ]),
    ui: { hint: '生成后用图片编辑贴上数量明确、一眼看得见的亮片与水钻（颧骨、眼尾或太阳穴），不成片；每张自动换一款。每张多一次云端图片编辑，和真人质感等带编辑的预设合并为同一次。', cost_note: '约 39 币/张，同批合并为一次编辑' },
  }, null, 4),
  entry('builtin.face.beauty-mark', {
    name: '美人痣', summary: '生成后用图片编辑在嘴边加一颗清楚可见的深棕色痣，每张换一个位置', dimension: 'face', applies_to: [...PERSON], claims: ['mole'], needs_visible: ['face'],
    // Round 4: Krea 2 dropped the mark in three rounds whatever the wording, so a local edit adds it after the image exists. The generation text only keeps the skin around the mouth
    // plain; the edit sentence of each style says the exact place (the person's own left and right), dark brown, the size against the face, clearly visible, one mole.
    prompt: { en: 'Clear, even skin around the mouth', zh: '嘴边的皮肤干净均匀' },
    designer_note_zh: '美人痣在生成后用图片编辑添加，不由 prompt 生成：prompt 里不要写这颗痣，也不要写嘴边其他的痣或斑点，嘴边的皮肤保持干净。',
    variants: [
      variant('lip-left', '上唇左侧', 'Clear, even skin around the mouth', '嘴边的皮肤干净均匀'),
      variant('mouth-right', '右嘴角下方', 'Clear, even skin around the mouth', '嘴边的皮肤干净均匀'),
      variant('cheek-right', '右脸颊近唇线', 'Clear, even skin on the cheeks and around the mouth', '脸颊和嘴边的皮肤干净均匀'),
      variant('chin-left', '下唇偏左下方', 'Clear, even skin on the chin and around the mouth', '下巴和嘴边的皮肤干净均匀'),
    ],
    post_pass: markPass('添加美人痣（生成后局部编辑）', [
      placement('lip-left', moleZh('人物自己的左侧嘴角正上方、上唇外缘', '美人痣', '二十分之一')),
      placement('mouth-right', moleZh('人物自己的右侧嘴角正下方一点的皮肤上', '美人痣', '二十分之一')),
      placement('cheek-right', moleZh('人物自己的右侧脸颊上、离唇线外侧约一指宽的位置', '美人痣', '二十分之一')),
      placement('chin-left', moleZh('下唇正下方、偏人物自己左侧的下巴上', '美人痣', '二十分之一')),
    ]),
    ui: { hint: '生成后用图片编辑，在人物自己的嘴边加一颗一眼看得见的深棕色痣，每张位置不同；每张多一次云端图片编辑，和真人质感等带编辑的预设合并为同一次；和真人质感一起选时，以这颗痣为准，不再另加痣。', cost_note: '约 39 币/张，同批合并为一次编辑' },
  }, null, 4),
  entry('builtin.face.tear-mole', {
    name: '泪痣', summary: '生成后用图片编辑在眼尾下方加一颗清楚可见的深棕色泪痣，每张换一个位置', dimension: 'face', applies_to: [...PERSON], claims: ['mole'], needs_visible: ['face', 'eyes'],
    // Round 4: same as 美人痣 - added by a local edit, exact place under the eye by the person's own left and right, dark brown, the size against the face, clearly visible.
    prompt: { en: 'Clear, even skin under the eyes', zh: '眼下的皮肤干净均匀' },
    designer_note_zh: '泪痣在生成后用图片编辑添加，不由 prompt 生成：prompt 里不要写这颗痣，也不要写眼下其他的痣或斑点，眼下的皮肤保持干净。',
    variants: [
      variant('left-outer', '左眼尾下方', 'Clear, even skin under the eyes', '眼下的皮肤干净均匀'),
      variant('right-outer', '右眼下近眼尾', 'Clear, even skin under the eyes', '眼下的皮肤干净均匀'),
      variant('left-cheekbone', '左颧骨高处', 'Clear, even skin on the cheekbones under the eyes', '眼下颧骨的皮肤干净均匀'),
    ],
    post_pass: markPass('添加泪痣（生成后局部编辑）', [
      placement('left-outer', moleZh('人物自己的左眼外眼角正下方、下睫毛线下面的皮肤上', '泪痣', '二十五分之一')),
      placement('right-outer', moleZh('人物自己的右眼外眼角正下方、下睫毛线下面的皮肤上', '泪痣', '二十五分之一')),
      placement('left-cheekbone', moleZh('人物自己的左眼下方、颧骨高处（离下睫毛线约一指宽）', '泪痣', '二十五分之一')),
    ]),
    ui: { hint: '生成后用图片编辑，在眼尾下方加一颗一眼看得见的深棕色小泪痣，每张位置不同；每张多一次云端图片编辑，和真人质感等带编辑的预设合并为同一次；和真人质感一起选时以这颗痣为准；需要看清眼周，会用胸像近景。', cost_note: '约 39 币/张，同批合并为一次编辑' },
  }, null, 4),
  entry('builtin.face.bare-makeup', {
    name: '伪素颜清透', summary: '看起来几乎没化妆的清爽妆面：薄透底妆、自然眉、淡淡红润', dimension: 'face', group: 'makeup-look', applies_to: [...PERSON], needs_visible: ['face'],
    // Round 3: the blush was barely there. It is now a named peach-rose patch over the apples of both cheeks that reads at a glance.
    // Round 4: the blush was still only partly there. It is now a palm-sized peach-rose patch on the apple of each cheek, noticeably pinker than the forehead and nose.
    prompt: { en: 'A fresh "no-makeup" makeup look: a luminous sheer base, a clearly visible peach-rose blush patch about palm-sized on the apple of each cheek, noticeably pinker than the forehead and nose and fading softly at the edges, a rosy-pink gradient tint on the lips, softly groomed natural brows, defined natural lashes; the face looks fresh, youthful and real.',
      zh: '伪素颜妆：透亮的薄底妆，两侧苹果肌上各有一片约手掌大小、一眼就看得见的蜜桃玫瑰色红晕，明显比额头和鼻子更粉，边缘柔和地晕开，嘴唇带玫瑰粉渐变，自然梳理的眉毛，睫毛根根分明；看起来清爽、年轻、真实。' },
    ui: { hint: '整体妆面类，同类只能选一个；和真人质感很合拍。' },
  }, null, 4),

  // ---- jewelry
  entry('builtin.accessory.necklace', {
    name: '项链', summary: '颈部的细链、珍珠或颈链，每张换一款', dimension: 'accessory', applies_to: [...PERSON], provides: ['necklace'], claims: ['necklace'], needs_visible: ['neck'],
    prompt: { lead_en: 'Necklace:', lead_zh: '项链：', en: 'a delicate necklace resting at the collarbone', zh: '锁骨处一条精致的项链' },
    variants: [
      variant('gold-pendant', '细金链小吊坠', 'a delicate fine gold chain necklace with a tiny pendant', '一条细金链项链，挂一枚小吊坠'),
      variant('pearl-strand', '淡水珍珠串', 'a single strand of small freshwater pearls', '一串小颗淡水珍珠项链'),
      variant('silver-choker', '贴颈银色细链', 'a thin silver choker sitting close to the neck', '一条贴颈的细银色颈链'),
      variant('layered-chains', '双层细链叠戴', 'two layered fine chains at different lengths', '两条长短不同的细链叠戴'),
      variant('cord-jade', '黑绳玉珠', 'a slim black cord necklace with a small jade bead', '一条细黑绳项链，穿一颗小玉珠'),
    ],
    ui: { hint: '锁骨链、珍珠、颈链等；每张自动换一款。需要看清颈部，会用胸像近景。' },
  }),
  entry('builtin.accessory.earrings', {
    name: '耳饰', summary: '耳钉、耳环、耳坠或耳骨夹，每张换一款', dimension: 'accessory', applies_to: [...PERSON], provides: ['earrings'], claims: ['earrings'], needs_visible: ['ears'],
    prompt: { lead_en: 'Earrings:', lead_zh: '耳饰：', en: 'a pair of refined earrings, clearly visible', zh: '一对清楚可见的精致耳饰' },
    variants: [
      variant('gold-hoops', '小金圈耳环', 'small gold hoop earrings', '一对小金色圈形耳环'),
      variant('pearl-studs', '珍珠耳钉', 'single pearl stud earrings', '一对单颗珍珠耳钉'),
      variant('crystal-drops', '水晶细耳坠', 'long fine drop earrings with a tiny crystal', '一对带小水晶的细长耳坠'),
      variant('ear-cuff', '耳骨夹配耳钉', 'a silver ear cuff on one ear and a small stud on the other', '一侧银色耳骨夹，另一侧小耳钉'),
      variant('star-moon', '星月不对称耳钉', 'tiny asymmetric star and moon studs', '一对不对称的小星月耳钉'),
    ],
    ui: { hint: '耳钉、耳坠、耳骨夹等；每张自动换一款，露出耳朵。' },
  }),
  entry('builtin.accessory.hair-ornament', {
    name: '发饰', summary: '发夹、发簪、缎带或小花夹，每张换一款', dimension: 'accessory', applies_to: [...PERSON], provides: ['hair-ornament'], claims: ['hair-ornament'], needs_visible: ['hair'],
    prompt: { lead_en: 'Hair ornament:', lead_zh: '发饰：', en: 'a small refined hair accessory worn visibly in the hair', zh: '发间一件清楚可见的精致小发饰' },
    variants: [
      variant('pearl-clip', '珍珠发夹', 'a slim pearl hair clip above one ear', '一侧耳上一枚细长珍珠发夹'),
      variant('gold-pin', '小金簪', 'a small gold hairpin with a visible straight metal stem and a tiny decorative head, pushed into the hair near the crown', '一支看得见簪杆的小金簪，簪头小巧，插在头顶附近的发间'),
      variant('satin-ribbon', '细缎带', 'a narrow satin ribbon tied in the hair', '发间系一条细缎带'),
      variant('bar-clips', '金属一字夹', 'a pair of minimalist metal bar clips', '一对简洁的金属一字发夹'),
      variant('flower-clip', '小花发夹', 'a tiny flower-shaped hair clip', '一枚小花形发夹'),
    ],
    ui: { hint: '发夹、发簪、缎带等；每张自动换一款，不被头发挡住。' },
  }, null, 2),

  // ---- medium: the first four are the old rotation's own texts (golden), the last two are new.
  // Round 3: photo and anime go beyond the old rotation text (the rotation itself stays as it is): the photograph looked 24-28, the anime came out grayscale and about 30.
  medium('photo', '写实摄影', '真实摄影的画风，皮肤清透年轻', '写实摄影：自然电影感人像，皮肤清透年轻、质感细腻，面容清新年轻。', ['photographic'],
    `${CANDIDATE_MEDIUMS[0][1]}, a fresh-faced good-looking young adult with dewy youthful skin`, CANDIDATE_MEDIUMS[0][2], ALL, undefined, 3, '写实摄影'),
  medium('semi-real', '半写实', '半写实数字绘画的画风', '半写实数字绘画', ['semi-real', 'painterly'], CANDIDATE_MEDIUMS[1][1], CANDIDATE_MEDIUMS[1][2]),
  medium('anime', '日系动漫', '日系动漫插画的画风，全彩', '日系动漫插画：全彩鲜艳配色，肤色、色彩丰富并带高光的头发、彩色上衣和彩色背景，线条干净，赛璐璐上色克制，大而明亮的眼睛，年轻好看的成年人的清新五官；不是单色、灰度或黑白漫画页。', ['anime', 'illustrated'],
    '2D anime character illustration in full vivid color, with a warm skin tone, hair in a rich color with soft highlights, a colored top and a colored background, elegant clean linework, restrained cel shading, large bright eyes and fresh youthful features of a good-looking young adult; never monochrome, grayscale or a black-and-white manga page',
    '2D anime illustration in full vivid color, clean linework, restrained cel shading; never monochrome or grayscale', ALL, undefined, 3, '日系动漫插画，全彩，线条干净；不是单色或灰度'),
  medium('3d', '3D 渲染', '风格化三维动画渲染的画风', '风格化三维动画渲染', ['3d'], CANDIDATE_MEDIUMS[3][1], CANDIDATE_MEDIUMS[3][2]),
  entry('builtin.medium.anime-figure', {
    name: '二次元拟真手办', summary: '二次元拟真3D画风：平滑抛光树脂质感、清楚的局部亮面反光与连续体积明暗', dimension: 'medium', applies_to: [...ALL],
    provides: ['3d', 'semi-real'], replaces: ['medium_rotation'],
    prompt: { lead_en: 'Render medium:', lead_zh: '画风：',
      en: 'Semi-realistic anime 3D rendering with a smooth polished resin-figure finish, clearly visible localized glossy highlights and curved reflection bands, soft volumetric shadows and material-specific reflections, subtle fine surface detail, minimal outlines and no visible brushstrokes, coherent spatial depth throughout; change only the rendering style, preserving the specified subjects, appearance, clothing, setting, proportions, composition and colors.',
      zh: '二次元拟真3D渲染，平滑细腻的抛光树脂质感，清楚可见的局部亮面高光和沿曲面延伸的反光亮带，暗部保留柔和体积，各材质反射有区别，细微表面纹理不抢眼，弱线稿、无明显笔触，整体空间纵深统一；只改变渲染画风，保留输入指定的主体、外观、服装、场景、比例、构图和配色。' },
    ui: { hint: '只设定二次元拟真与手办渲染质感，不附加人物、服装、场景、底座或固定构图。' },
  }, null, 2),
  // Round 3 (claymation): the hair was clay but the face and clothes came out glossy and CG-smooth - the whole figure, face included, is one matte clay surface with the same fingerprints.
  medium('claymation', '黏土定格', '手作黏土定格动画质感', '手作黏土定格动画质感：整个形象连同脸、皮肤和衣服都用哑光橡皮泥捏成一个成年角色，造型简化、年轻可爱，圆润的脸颊和简洁的大眼睛，脸颊、头发和衣服上都留有指纹和工具压痕，没有照片式毛孔和皱纹，也没有光亮的塑料感；微缩布景灯光。', ['3d'],
    'Handmade claymation stop-motion look: the whole figure, including the face, skin and clothes, is sculpted from matte non-glossy plasticine as an adult character with a smooth simplified youthful face, rounded cheeks and large simple eyes; visible fingerprints and tool marks on the cheeks, hair and clothes alike; no photographic pores or wrinkles, nothing glossy or CG-smooth; miniature set lighting.',
    'Handmade claymation stop-motion look: soft plasticine forms with visible fingerprints and tool marks, slightly uneven surfaces, miniature set lighting.', ALL, undefined, 4,
    '手作黏土定格动画质感：柔软的橡皮泥造型，留有指纹和工具压痕，表面略不平整，微缩布景灯光。'),
  // Round 3 (toy figure): both pictures were chest-up busts. The text now demands the full standing figure, legs and feet, on the pedestal, over any close framing.
  // Round 4 (still too weak): the full-length wide shot now opens the text, with the empty space around the figure, and the chibi proportions are stronger (head about half the height).
  medium('toy-figure', '潮玩手办', '潮玩手办质感，像产品照一样拍摄', '潮玩手办：全身远景，一个成年角色的完整小搪胶公仔，从头到脚完整入画，能看到双腿和双脚，站在简洁底座上，四周留出大片空白（不是半身像，也不在胸口处截断），Q 版比例，头几乎和身体一样大（约占身高一半），光亮的大眼睛和小巧的鼻子嘴巴，光滑的搪胶质感，涂装细节干净利落，像产品照一样拍摄。', ['3d'],
    'Full-length wide shot of a collectible designer-toy figure of an adult character: a COMPLETE small standing vinyl figure shown from head to toe with visible legs and feet on a clean pedestal with empty space all around, the camera pulled far back over any close or waist-up framing (not a bust, not cut off at the chest), chibi proportions with a hugely oversized head (about half of its height), huge round glossy painted eyes, a tiny nose and mouth, smooth glossy vinyl finish, crisp painted details, photographed as a product.',
    'Collectible designer-toy figure: smooth vinyl or resin finish, slightly enlarged head and simplified proportions, crisp painted details, photographed as a product on a clean pedestal.', ['person', 'animal', 'object'], undefined, 4,
    '潮玩手办：光滑的搪胶或树脂质感，头身比略夸张、造型简化，涂装细节干净利落，像产品照一样放在简洁底座上拍摄。'),
  medium('3d-semi-real', '3D 半写实', '次世代游戏 CG 风格的 3D 半写实渲染，一看就是 CG', '次世代游戏 CG 风格的 3D 半写实渲染：比例接近真人、五官略加美化，皮肤和布料有真实的物理材质，发丝细致，电影感柔光；一看就是 CG，而不是照片。', ['3d', 'semi-real'],
    'Semi-realistic 3D character render in the style of high-end game cinematics: lifelike proportions with subtly idealized features, physically based skin and fabric shading, detailed hair strands, soft cinematic lighting; clearly a CG render, not a photograph.',
    'Semi-realistic 3D character render in the style of high-end game cinematics: lifelike proportions with subtly idealized features, physically based skin and fabric shading, detailed hair strands, soft cinematic lighting; clearly a CG render, not a photograph.'),
  medium('guoman', '国漫', '当代国漫画风：精致线条或三渲二，东方审美的主视觉构图', '当代国漫画风：线条精致或三渲二质感，东方审美的角色设计，明亮饱和的色彩，发丝和衣袂随风飘动，像动画主视觉的构图。', ['anime', 'illustrated'],
    'Contemporary Chinese animation (guoman) look: refined linework or polished 3D-anime shading, elegant East Asian character design, luminous saturated colors, dramatic wind-swept hair and flowing fabric, cinematic key-visual composition.',
    'Contemporary Chinese animation (guoman) look: refined linework or polished 3D-anime shading, elegant East Asian character design, luminous saturated colors, dramatic wind-swept hair and flowing fabric, cinematic key-visual composition.'),

  // ---- lighting. Round 3: all four turned an illustration baseline into a photograph in the review, so each says it is a lighting treatment only (short form, the stack budget is tight).
  entry('builtin.lighting.soft-natural', {
    name: '柔和自然光', summary: '侧面大窗的柔和自然光，阴影过渡柔和', dimension: 'lighting', applies_to: [...ALL],
    prompt: { en: `Soft natural daylight from a large side window, gentle fill, true-to-life color; outdoors use soft overcast sky light, not low warm sun; ${LIGHT_EN}.`,
      zh: `侧面大窗洒入的柔和自然光，光线包裹均匀，阴影过渡柔和，色温真实；户外用柔和的阴天天光，不用低角度暖阳；${LIGHT_ZH}。` },
    ui: { hint: '大窗自然光，最不挑主体的打光。' },
  }, null, 2),
  entry('builtin.lighting.golden-backlight', {
    name: '黄昏逆光', summary: '黄昏低角度金色逆光，轮廓有暖色勾边', dimension: 'lighting', applies_to: [...ALL], provides: ['warm'],
    prompt: { en: `Low golden-hour sun behind the subject: warm rim light outlining hair and edges, gentle lens flare, a soft warm haze, the front softly lit by bounced light; ${LIGHT_EN}.`,
      zh: `黄昏低角度的金色阳光从主体身后照来：发丝和轮廓有暖色勾边，带轻微镜头光晕和柔和暖雾，正面由反射光柔和补亮；${LIGHT_ZH}。` },
    ui: { hint: '金色逆光、暖色勾边和轻微光晕。' },
  }, null, 2),
  entry('builtin.lighting.neon-night', {
    name: '霓虹夜色', summary: '夜晚彩色霓虹照亮，洋红与青色的光斑', dimension: 'lighting', applies_to: [...ALL], provides: ['neon'],
    prompt: { en: `Night scene lit by colored neon signs: magenta and cyan light spilling across the subject, glossy reflections on wet surfaces, deep shadows between the light pools; ${LIGHT_EN}.`,
      zh: `夜晚由彩色霓虹招牌照亮：洋红和青色的光洒在主体上，潮湿地面有光亮反射，光斑之间是深沉的暗部；${LIGHT_ZH}。` },
    ui: { hint: '洋红与青色的霓虹夜景，对比强。' },
  }, null, 2),
  entry('builtin.lighting.direct-flash', {
    name: '直闪快照', summary: '机顶直闪的随手抓拍感，2000 年代初的闪光快照', dimension: 'lighting', applies_to: [...ALL],
    prompt: { en: `On-camera direct flash snapshot: bright frontal flash, crisp hard shadow just behind the subject, slightly darker background falloff, candid early-2000s snapshot feel; ${LIGHT_EN}.`,
      zh: `机顶直闪快照：明亮的正面闪光，主体身后贴着一道清晰的硬阴影，背景略暗，像 2000 年代初随手抓拍的闪光快照；${LIGHT_ZH}。` },
    ui: { hint: '正面硬闪光和贴墙的硬阴影，随手抓拍的怀旧感。' },
  }, null, 2),

  // ---- colour grade. Round 3: the film and cinema words named a medium ("film photography", "indie-film still") and pulled illustrations into photographs; they are colour-grade
  // words now ("film-like color grade"), and each grade says it keeps the place, the objects and the render medium. 日系胶片 also loses the word "Japanese": it moved a European street to Japan.
  entry('builtin.color.japanese-film', {
    name: '日系胶片', summary: '通透略过曝、暗部带柔和青绿的低对比胶片色', dimension: 'color', applies_to: [...ALL],
    prompt: { en: 'Soft analog film-like color grade: airy slightly overexposed highlights, soft cyan-green shadows, low contrast, fine grain; ' + GRADE_MEDIUM_EN + '.',
      zh: '柔和的胶片感色调：通透略过曝的亮部，暗部带一点柔和的青绿，低对比，细腻的胶片质感颗粒；' + GRADE_MEDIUM_ZH + '。' },
    ui: { hint: '通透、低对比、轻微青绿的胶片色。' },
  }, null, 3),
  entry('builtin.color.hk-retro', {
    name: '港风复古', summary: '九十年代港片的暖琥珀与金棕，红色只做小面积点缀，略褪色、颗粒明显', dimension: 'color', applies_to: [...ALL], provides: ['warm'],
    prompt: { en: '1990s Hong Kong cinema color grade: warm amber and golden-brown tones dominate the frame, red appears only as a small accent such as a lipstick, a neon sign or one garment, covering a small part of the frame, and the background is never a red wall; moderate, slightly faded saturation, natural skin tones, soft glow around highlights, visible film-like grain; ' + GRADE_MEDIUM_EN + '.',
      zh: '九十年代港片色调：暖琥珀色和金棕色占据画面的绝大部分，红色只是小面积点缀（一抹口红、一块霓虹招牌或一件衣物），背景绝不是大片红墙；饱和度适中略带褪色，肤色自然，高光有柔和光晕，胶片质感颗粒明显；' + GRADE_MEDIUM_ZH + '。' },
    ui: { hint: '暖琥珀和金棕为主，红色只做小点缀，高光带光晕和颗粒。' },
  }, null, 3),
  entry('builtin.color.muted-cinema', {
    name: '低饱和电影感', summary: '降低饱和、黑位微提、对比克制的安静电影调色', dimension: 'color', applies_to: [...ALL],
    prompt: { en: 'Muted cinematic color grade: gently desaturated natural colors, soft lifted blacks, restrained contrast, a quiet understated mood; the exposure stays bright enough and the face is softly and evenly lit, no murky shadows on it; a color grade only, the render medium stays as set (photo stays photo, drawing stays drawing).',
      zh: '低饱和电影调色：自然色彩适度降低饱和，黑位微微提亮，对比克制，整体安静内敛；曝光保持足够明亮，脸部柔和均匀受光，不压暗、不发闷；只调颜色，画风保持原样（照片仍是照片，画作仍是画作）。' },
    ui: { hint: '安静克制的电影感调色。' },
  }, null, 3),
  entry('builtin.color.creamy-pastel', {
    name: '奶油柔光', summary: '奶白、柔粉、浅蓝与薄荷绿的明亮粉彩色调', dimension: 'color', applies_to: [...ALL], provides: ['high-key'],
    prompt: { en: 'Creamy pastel color grade: milky whites, soft blush pink, baby blue and mint accents in the light, the clothes and the background, bright gentle exposure, a light dreamy softness; hair keeps its natural color; a color grade only, stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '奶油粉彩色调：光线、衣服和背景里带奶白、柔粉、浅蓝和薄荷绿，明亮柔和的曝光，带一点轻盈的梦幻感；发色保持自然；只调颜色，保持其余描述设定的画风（照片仍是照片）。' },
    ui: { hint: '明亮柔和的奶油粉彩。' },
  }, null, 2),

  // ---- genre
  entry('builtin.genre.new-chinese', {
    name: '新中式国风', summary: '现代造型融入立领、盘扣、刺绣、水墨与窗格纹样，配色雅致克制', dimension: 'genre', applies_to: [...ALL],
    prompt: { en: 'New Chinese style: modern pieces with clearly visible traditional Chinese elements, such as mandarin collars, frog buttons, silk and fine embroidery, ink-wash and lattice motifs, used sparingly; a soft, restrained palette; the wearer is a fresh-faced young adult; stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '新中式国风：现代造型融入清楚可见的中式元素，例如立领、盘扣、丝绸与精细刺绣、水墨和窗格纹样，点到为止；配色柔和克制；穿着者是清新的年轻成年人；保持其余描述设定的画风（照片仍是照片）。' },
    ui: { hint: '现代造型加传统中式元素，柔和克制。' },
  }, null, 3),
  entry('builtin.genre.xianxia', {
    name: '古风仙侠', summary: '汉服飘逸、薄雾与飘花、云雾山峦的清冷出尘', dimension: 'genre', applies_to: ['person', 'scene'],
    prompt: { en: 'Chinese xianxia fantasy: flowing layered hanfu in silk and gauze that replaces any everyday top, jade and silver hair ornaments that suit the hairstyle, ethereal mist and floating petals, distant misty mountains or pavilions, a serene immortal aura; the face stays large and readable; stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '古风仙侠：层层飘逸的汉服，丝绸和薄纱，替换掉日常上衣，与发型相配的玉石或银质发饰，仙气缭绕的薄雾和飘落的花瓣，远处是云雾山峦或亭台楼阁，整体清冷出尘；脸部保持清楚易读；保持其余描述设定的画风（照片仍是照片）。' },
    by_category: { scene: { en: 'Chinese xianxia fantasy: ethereal mist and floating petals, misty mountains, pavilions and flowing silk banners, a serene immortal aura; stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '古风仙侠：仙气缭绕的薄雾和飘落的花瓣，云雾山峦、亭台楼阁和飘动的丝绸幡帐，整体清冷出尘；保持其余描述设定的画风（照片仍是照片）。' } },
    ui: { hint: '汉服、薄雾、飘花和云雾山峦，清冷出尘。' },
  }, null, 2),
  entry('builtin.genre.japanese', {
    name: '日系', summary: '温柔通透、不刻意的日常生活感', dimension: 'genre', applies_to: [...ALL],
    prompt: { en: 'Japanese everyday aesthetic: gentle, airy and understated; natural relaxed styling, soft muted film-like colors, and a quiet slice-of-life setting clearly visible around the subject, such as a sunlit room with a window onto a residential street, a train window or a quiet lane; stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '日系生活感：温柔、通透、不刻意；造型自然放松，色彩柔和低调带胶片感，主体周围看得清安静的日常场景，例如窗外是住宅小街的阳光房间、电车窗边或安静的小巷；保持其余描述设定的画风（照片仍是照片）。' },
    ui: { hint: '安静的日常场景和放松自然的造型。' },
  }, null, 2),
  entry('builtin.genre.korean', {
    name: '韩系', summary: '偶像杂志感：精致、干净、时髦的清透妆面', dimension: 'genre', applies_to: [...ALL],
    // Round 3: an illustration baseline came out as a photograph, so the medium sentence (both ways) and the adult sentence join the text.
    prompt: { en: `Korean idol-editorial aesthetic: polished, clean and trendy; glass-clear yet natural skin finish, gradient lips, soft straight brows, sleek styling, a bright minimal studio or city backdrop unless another preset sets the scene; ${STAY_BOTH_EN}; the subject is an adult.`,
      zh: `韩系偶像杂志感：精致、干净、时髦；清透但自然的底妆，咬唇妆，平直柔和的眉形，利落的造型，明亮极简的影棚或城市背景（别的预设指定了场景时以那个场景为准）；${STAY_BOTH_ZH}；人物是成年人。` },
    ui: { hint: '偶像杂志式的干净精致造型。' },
  }, null, 2),
  entry('builtin.genre.sweet-girl', {
    name: '甜妹', summary: '粉色与奶油色的元气甜美风，人物是成年人', dimension: 'genre', applies_to: [...PERSON], provides: ['youthful_campus'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    // Round 3: an illustration baseline came out as a photograph - the sentence now says it both ways.
    prompt: { en: `Sweet girly style: playful cute expression, soft pink and cream palette, ribbons, frills or knit details, a clearly visible soft rosy peach-pink blush across both cheeks, a cheerful youthful mood; ${STAY_BOTH_EN}; the subject is an adult.`,
      zh: `甜妹风：俏皮可爱的表情，粉色和奶油色为主，蝴蝶结、荷叶边或针织细节，两颊有一片看得见的柔和蜜桃粉红晕，整体活泼元气；${STAY_BOTH_ZH}；人物是成年人。` },
    ui: { hint: '粉色和奶油色、蝴蝶结与荷叶边，活泼元气；人物始终是成年人。' },
  }, null, 3),
  entry('builtin.genre.western-fantasy', {
    name: '西幻真人剧', summary: '欧美魔幻真人剧剧照：中世纪服装与厚重布景，电影级写实', dimension: 'genre', applies_to: ['person', 'scene'],
    // Round 3: twice a stacked two-panel picture (the plain portrait on top, the fantasy scene below) because the plain backdrop of the shared prompt and the fantasy setting were
    // both obeyed. The text now describes ONE scene in which the portrait happens, replacing any plain backdrop, and keeps the no-panels sentence; "live-action" and "cinematic realism"
    // are gone because they name a photograph, the medium sentence says it both ways.
    prompt: { en: `Western epic fantasy drama still: ONE single full-frame image only, never stacked, split or collaged into panels; one continuous scene whose setting replaces any plain backdrop: the single fresh-faced young-adult subject stands in a candlelit stone hall, a misty highland beyond a tall window behind, medieval costume of leather, wool and worked metal, braided hair, moody production design, the face large and readable; ${STAY_BOTH_EN}.`,
      zh: `欧美魔幻剧剧照：只有一整张完整画面，绝不上下堆叠、分格或拼贴；整个画面是同一个连续场景，场景取代任何素色背景：唯一的清新年轻成年主体站在烛光照亮的石砌大厅里，身后高窗外是雾气弥漫的高地，中世纪风格服装，皮革、羊毛与锻造金属，编发，布景厚重有氛围，电影感布光，脸部大而清楚；${STAY_BOTH_ZH}。` },
    by_category: { scene: { en: `Western epic fantasy drama still: one single continuous frame, candlelit stone halls or wild misty highlands, banners and worked metal, rich moody production design; ${STAY_BOTH_EN}.`,
      zh: `欧美魔幻剧剧照：一整张连续画面，烛光照亮的石砌大厅或雾气弥漫的荒原，旗帜和锻造金属，布景厚重有氛围；${STAY_BOTH_ZH}。` } },
    ui: { hint: '皮革、羊毛、金属的中世纪服装和厚重布景，整张是同一个场景；可以和真人质感同用。' },
  }, null, 5),
  entry('builtin.genre.fresh-jk', {
    name: '清新 JK', summary: '百褶裙、水手领与明亮校园的清新风，人物是成年人', dimension: 'genre', applies_to: [...PERSON], provides: ['youthful_campus'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    prompt: { en: 'Fresh Japanese school-uniform (JK) style: pleated skirt, sailor collar or blazer with a ribbon tie, white socks and loafers, a bright campus, a sunlit corridor or riverside setting, an innocent breezy mood; half-body or knee-up framing with the face large and readable; stay in the render medium the rest of the prompt sets (a photograph stays a photograph); the subject is an adult, university age, with adult facial features.',
      zh: '清新 JK 风：百褶裙，水手领或西装外套配领结，白袜乐福鞋，明亮的校园、洒满阳光的走廊或河堤，整体清新纯净；半身或膝上景别，脸部清楚易读；保持其余描述设定的画风（照片仍是照片）；人物是成年人，大学生年纪，五官是成年人的样子。' },
    ui: { hint: '百褶裙、水手领和明亮校园，清新纯净；人物始终是成年人。' },
  }, null, 2),
  entry('builtin.genre.cosplay', {
    name: 'Cosplay', summary: '原创角色服装的专业 cos 正片摄影，不照搬已有角色', dimension: 'genre', applies_to: [...PERSON],
    prompt: { en: 'High-quality cosplay photoshoot: the person wears an unmistakable, well-made original character costume (for example ornate fantasy armor pieces, a cape or a layered stylized uniform) that replaces any everyday clothes, a clearly visible colored wig, stylized character makeup and a themed prop held fully in frame, against a themed set backdrop, not a plain wall; the costume is the main visual element and an original design, not a copy of any existing character.',
      zh: '高质量 Cosplay 正片：人物穿一套一眼就看得出的、做工精良的原创角色服装（例如华丽的幻想风盔甲部件、披风或层次丰富的风格化制服），替换掉日常衣服，戴着清楚可见的彩色假发，化角色妆，手里拿着完整入画的主题道具，背景是主题布景而不是素墙；服装是画面主角，是原创设计，不照搬任何已有角色。' },
    ui: { hint: '原创角色服装、假发和道具的 cos 正片；可以和真人质感同用。' },
  }, null, 2),
  entry('builtin.genre.anime-girl', {
    name: '二次元', summary: '理想化五官、大眼睛与鲜明发色的二次元角色感，人物是成年人', dimension: 'genre', applies_to: [...PERSON], provides: ['youthful_campus'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    // Round 3: a real photograph still turned into a drawing. The anime look is now carried by styling (hair color, contact lenses, makeup, accessory, outfit, pose); when the rest of
    // the prompt is a photograph it says so in plain words, and an illustration stays an illustration.
    prompt: { en: 'Anime-character aesthetic carried by styling: idealized youthful features with large expressive eyes, a vivid dyed hair color such as pastel pink, lavender or teal, oversized colored contact lenses, glossy lips, a signature accessory such as hair clips, a ribbon or a choker, a cute character-like pose; keep exactly the render medium the rest of the prompt sets: a photograph stays a real photograph with real skin, fabric and hair wearing this anime-inspired styling, never turned into a drawing or a cel-shaded image; an illustration stays that illustration; the subject is an adult.',
      zh: '靠造型体现的二次元角色感：理想化的年轻五官和大而灵动的眼睛，鲜明的染发色（例如淡粉、薰衣草紫或青绿渐变），放大的彩色美瞳，水润的唇，一件标志性配饰（发夹、缎带或颈链），可爱的角色感姿态；严格保持其余描述设定的画风：照片仍是真人真实拍摄的照片，有真实的皮肤、布料和头发，只是造型、妆容、发色和服装有二次元感，绝不变成画、描边或赛璐璐图；插画仍是那幅插画；人物是成年人。' },
    ui: { hint: '大眼睛、鲜明发色和标志性配饰；照片里是二次元风造型而不是画；人物始终是成年人。' },
  }, null, 4),
  entry('builtin.genre.fresh', {
    name: '小清新', summary: '明亮通透的日光、柔和的绿与白、花草绿植的轻松氛围', dimension: 'genre', applies_to: [...ALL],
    prompt: { en: 'Fresh light aesthetic: bright airy daylight, soft greens and whites, simple casual styling, flowers or greenery kept fully inside the frame, a breezy relaxed mood; stay in the render medium the rest of the prompt sets (a photograph stays a photograph).',
      zh: '小清新：明亮通透的日光，柔和的绿色和白色，简单随性的造型，花草绿植完整入画，轻松惬意的氛围；保持其余描述设定的画风（照片仍是照片）。' },
    ui: { hint: '明亮通透、绿与白、花草绿植。' },
  }, null, 2),
  entry('builtin.genre.pure', {
    name: '清纯', summary: '干净自然的淡妆面容、温柔腼腆的笑，人物是成年人', dimension: 'genre', applies_to: [...PERSON], provides: ['youthful_campus'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    // Round 3 (too weak): the smile, the tilted head, the lowered eyes, the blush, the collar and the pale pastel backdrop are now each named.
    prompt: { en: `Pure innocent look: a clean, fresh natural face with a clearly visible shy smile, the head tilted slightly and the eyes soft and slightly lowered, a visible soft pink blush on the cheeks, a soft white blouse with a delicate collar or small ribbon, a pale pastel backdrop with soft diffused light; ${STAY_BOTH_EN}; the subject is an adult.`,
      zh: `清纯：干净清新的自然面容，带着看得见的腼腆微笑，头微微偏一点，眼神柔和并略微低垂，脸颊有看得见的淡粉红晕，柔和的白色上衣配精致的小领口或小缎带，浅粉彩色的背景和柔和散射光；${STAY_BOTH_ZH}；人物是成年人。` },
    ui: { hint: '腼腆的笑、微偏的头、低垂的眼神和淡粉红晕，柔和散射光；人物始终是成年人。' },
  }, null, 4),
  entry('builtin.genre.campus-belle', {
    name: '校花', summary: '大学校园里出众又自然的美，人物是大学年龄的成年人', dimension: 'genre', applies_to: [...PERSON], provides: ['youthful_campus'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    prompt: { en: 'Campus-belle charm: a striking yet natural beauty with a university setting clearly visible behind, such as library shelves, a tree-lined campus path or a sports field, simple stylish casual wear and a confident bright smile; stay in the render medium the rest of the prompt sets (a photograph stays a photograph); the subject is a university-age adult.',
      zh: '校花气质：出众又自然的美，身后清楚可见大学校园场景，比如图书馆书架、校园林荫道或操场，简单时髦的便装，自信明亮的笑容；保持其余描述设定的画风（照片仍是照片）；人物是大学年龄的成年人。' },
    ui: { hint: '大学校园、简单时髦的便装和自信的笑容；人物始终是成年人。' },
  }, null, 2),
  entry('builtin.genre.idol-singer', {
    name: '偶像歌手', summary: '精致明星造型、舞台与演唱会灯光，专辑封面级人像', dimension: 'genre', applies_to: [...PERSON],
    // Round 3: twice a stacked two-panel picture (plain portrait on top, stage below). The text now describes ONE place where the portrait happens - the singer in front of a live
    // concert stage, the spotlights and bokeh filling the whole background and replacing any plain backdrop - and keeps the no-panels sentence.
    prompt: { en: `Idol singer album-cover portrait, one single continuous full-frame image, never split or collaged into panels: a young-adult singer stands in front of a live concert stage, colorful spotlight beams and concert bokeh lights filling the entire background, replacing any plain backdrop; a sparkly stage outfit, camera-ready makeup, a confident expression, one microphone held near the chin, microphone and hand fully inside the frame; the face large and readable; ${STAY_BOTH_EN}.`,
      zh: `偶像歌手专辑封面人像，一整张连续的完整画面，绝不分格或拼贴：年轻的成年歌手站在现场演唱会舞台前，彩色追光束和虚化的演唱会光斑铺满身后整个背景，取代任何素色背景；闪亮的舞台服装，上镜妆容，自信的神情，一只手在下巴附近握着话筒，话筒和手完整入画；脸部大而清楚；${STAY_BOTH_ZH}。` },
    ui: { hint: '明星造型、话筒与舞台灯光，整张是同一个舞台场景，专辑封面感。' },
  }, null, 3),

  // =====================================================================================================================================================
  // Phase 2 batch (docs/plans/style-preset-library-20261108.md 8.3; list from the coordinator, .workbench/style-presets/phase2-presets.md, 2026-11-08). The first batch above is
  // not touched. Written for the trial calibration of the first batch: positive observable wording, at most two negations per piece, every rotating variant says the whole thing
  // (a candidate only gets the variant's own text), and every look that suggests youth or glamour states in EVERY variant that the subject is an adult.
  // =====================================================================================================================================================

  // ---- hair (direction only; every candidate gets another style of the same family)
  rotating('builtin.hair.long-straight', { name: '黑长直', summary: '顺滑有光泽的长直发，每张换一种刘海或分法：齐刘海、中分、空气刘海、别耳后', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Long sleek straight hair with natural shine', zh: '顺滑有光泽的长直发', hint: '长直发的方向，每张自动换一种刘海或分法；会用肩部以上的近景看清发型。', visible: ['hair'], styles: [
      ['blunt-bangs', '齐刘海', 'blunt bangs', '齐刘海'], ['middle-part', '中分', 'a clean middle part', '中分'], ['see-through-bangs', '空气刘海', 'light see-through bangs', '空气刘海'], ['tucked-ear', '一侧别耳后', 'one side tucked behind the ear', '一侧别在耳后']] }),
  rotating('builtin.hair.soft-waves', { name: '浪漫大波浪', summary: '蓬松柔和的大波浪，每张换一款：水波纹、复古大卷、半扎、八字刘海', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Voluminous soft romantic waves', zh: '蓬松柔和的浪漫大波浪', hint: '大波浪的方向，每张自动换一款卷法；会用肩部以上的近景看清发型。', visible: ['hair'], styles: [
      ['mermaid-waves', '松散水波纹', 'loose mermaid waves', '松散的水波纹'], ['retro-curls', '复古侧分大卷', 'retro side-part curls', '复古侧分大卷'], ['half-up-waves', '半扎波浪', 'worn half-up', '半扎起来'], ['curtain-bangs', '八字刘海配卷发', 'framed by curtain bangs', '配八字刘海']] }),
  rotating('builtin.hair.short-chic', { name: '干练短发', summary: '利落有型的短发，每张换一款：齐下巴波波头、精灵短发、狼尾、微卷短发', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Chic short haircut with a clean shape', zh: '利落有型的短发', hint: '短发的方向，每张自动换一款剪法；会用肩部以上的近景看清发型。', visible: ['hair'], styles: [
      ['jaw-bob', '齐下巴波波头', 'a jaw-length bob', '齐下巴的波波头'], ['pixie-cut', '精灵短发', 'a pixie cut', '精灵短发'], ['wolf-cut', '狼尾短发', 'a layered wolf cut', '层次感的狼尾短发'], ['wavy-bob', '微卷短发', 'a wavy short bob', '微卷的短波波']] }),
  rotating('builtin.hair.braids-updo', { name: '编发盘发', summary: '精致的编发或盘发，每张换一款：双麻花、丸子头、皇冠编发、缎带低盘发', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'An intricate braid or a neat updo on a fresh-faced young adult', zh: '年轻成年人的精致编发或整洁盘发', hint: '编发盘发的方向，每张自动换一款；会用肩部以上的近景看清发型。', visible: ['hair'], revision: 2, styles: [
      ['twin-braids', '双麻花辫', 'twin braids over the shoulders', '双麻花辫垂在肩前'], ['messy-bun', '慵懒丸子头', 'a relaxed messy bun', '慵懒的丸子头'], ['crown-braid', '皇冠编发', 'a crown braid', '皇冠编发'], ['ribbon-chignon', '缎带低盘发', 'a low chignon tied with a ribbon', '缎带系起的低盘发']] }),
  rotating('builtin.hair.twin-tails', { name: '双马尾', summary: '俏皮的双马尾，每张换一款：高双马尾、低双马尾、双丸子头、编发双马尾；人物是成年人', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Playful twin tails', zh: '俏皮的双马尾', adult: true, provides: ['youthful_campus'], hint: '双马尾的方向，每张自动换一款扎法；人物始终是成年人。', visible: ['hair'], styles: [
      ['high-twin-tails', '高双马尾', 'worn high on the head', '扎在头顶高处'], ['low-twin-tails', '低双马尾', 'worn low at the nape', '扎在颈后低处'], ['twin-buns', '双丸子头', 'wrapped into two buns', '盘成两个丸子头'], ['braided-twin-tails', '编发双马尾', 'braided before tying', '先编成辫再扎']] }),
  rotating('builtin.hair.color-dye', { name: '挑染彩发', summary: '时髦的挑染彩发，每张换一款：银白、粉色渐变、内层挂耳蓝、蜂蜜棕挑染', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Fashion hair color with dye accents', zh: '时髦的挑染彩发', hint: '挑染彩发的方向，每张自动换一种发色；会用肩部以上的近景看清发型。', visible: ['hair'], styles: [
      ['silver-white', '银白色', 'in silver-white', '银白色'], ['pink-gradient', '粉色渐变', 'with a pink gradient', '粉色渐变'], ['hidden-blue', '内层挂耳蓝', 'with a hidden blue underlayer', '内层挂耳蓝'], ['honey-highlights', '蜂蜜棕挑染', 'with honey brown highlights', '蜂蜜棕挑染']] }),
  rotating('builtin.hair.ancient-updo', { name: '古风发髻', summary: '中式古风发髻与发簪，每张换一款：双环髻、高髻玉簪、半披发、编发盘髻', dimension: 'hair', leadEn: 'Hairstyle:', leadZh: '发型：',
    en: 'Traditional Chinese hairstyle with buns and hairpins on a fresh-faced young adult', zh: '年轻成年人的中式古风发髻与发簪', hint: '古风发髻的方向，每张自动换一款；会用肩部以上的近景看清发型。', visible: ['hair'], revision: 2, styles: [
      ['double-loop', '双环髻', 'styled as double-loop buns', '梳成双环髻'], ['jade-pin', '高髻配玉簪', 'a high bun with a jade pin', '高髻配一支玉簪'], ['half-up-strands', '半披发', 'half up with flowing side strands', '半披发，留着垂落的鬓发'], ['braided-crown', '编发盘髻', 'a braided crown bun', '编发盘成的发髻']] }),

  // ---- outfit style (direction only; a different style of the family on every candidate)
  rotating('builtin.outfit.new-chinese', { name: '新中式', summary: '现代新中式服装，每张换一款：改良旗袍、马面裙配短衫、刺绣外套、立领盘扣上衣', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    en: 'A modern Chinese-inspired outfit', zh: '现代新中式服装', hint: '新中式的方向，每张自动换一款服装；不指定具体某一件。', styles: [
      ['qipao-dress', '改良旗袍', 'a qipao-inspired dress', '改良旗袍'], ['mamian-skirt', '马面裙配短衫', 'a mamian skirt with a short jacket', '马面裙配短衫'], ['embroidered-jacket', '刺绣丝绸外套', 'an embroidered silk jacket', '刺绣丝绸外套'], ['mandarin-blouse', '立领盘扣上衣', 'a mandarin-collar blouse with frog buttons', '立领盘扣上衣']] }),
  rotating('builtin.outfit.hanfu', { name: '汉服', summary: '飘逸丝绸与薄纱的汉服，每张换一制：唐制、宋制、明制、魏晋大袖', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    // Round 4 (the Tang style read as an ordinary skirt): the ruqun is named - a short cross-collar jacket, the skirt tied high just under the bust with a wide sash at chest level (not at the waist), a pale silk shawl over the arms.
    en: 'Traditional hanfu in flowing silk and gauze', zh: '飘逸的丝绸与薄纱汉服', revision: 2, hint: '汉服的方向，每张自动换一个朝代的形制；唐制是齐胸襦裙，宽腰带系在胸下。', styles: [
      ['tang-ruqun', '唐制齐胸襦裙', 'Tang-style ruqun: a short cross-collar jacket, the skirt tied high under the bust with a wide sash at chest level (not at the waist), a pale silk shawl over the arms, dusty-rose and celadon', '唐制齐胸襦裙：交领短襦，长裙在胸下高高系起，宽腰带系在胸口位置而不是腰上，手臂上搭一条浅色丝绸披帛，灰玫瑰粉和青瓷色'], ['song-beizi', '宋制褙子', 'Song-style beizi', '宋制褙子'], ['ming-aoqun', '明制袄裙', 'Ming-style aoqun', '明制袄裙'], ['wei-jin-sleeves', '魏晋大袖衫', 'Wei-Jin style wide sleeves', '魏晋风大袖衫']] }),
  rotating('builtin.outfit.lolita', { name: '洛丽塔', summary: '撑裙洛丽塔装，每张换一系：甜系、古典系、哥特系、中华风；人物是成年人', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    // Round 4 (too weak): the garments are named - a frilled blouse with a flat rounded collar, a full petticoat skirt with bows, a lace headdress or bow headband - on a fresh-faced young adult.
    // (Review fix-up: the collar is described, not named after a character - "Peter Pan" is on the naming list.)
    en: 'Lolita fashion on a fresh-faced young adult: frilled blouse with a flat rounded collar, full petticoat skirt with bows, lace headdress or bow headband', zh: '年轻成年人的洛丽塔装：荷叶边圆领衬衫，蓬松撑裙配蝴蝶结，蕾丝头饰或蝴蝶结发带', adult: true, provides: ['youthful_campus'], revision: 3, hint: '洛丽塔的方向，每张自动换一系；荷叶边衬衫、撑裙和蕾丝头饰；人物始终是成年人。', styles: [
      ['sweet-pastel', '甜系粉彩', 'sweet pastel colors with bows', '甜系粉彩，配蝴蝶结'], ['classic-muted', '低饱和古典系', 'classic style in muted tones', '低饱和的古典系'], ['gothic-lace', '黑色蕾丝哥特系', 'gothic style in black lace', '黑色蕾丝的哥特系'], ['qi-lolita', '中华风洛丽塔', 'qi-lolita with Chinese motifs', '带中式纹样的中华风']] }),
  rotating('builtin.outfit.idol-stage', { name: '女团舞台装', summary: '韩系女团舞台装，每张换一款：亮片短上衣配百褶裙、链条西装、皮质束腰、粉彩粗花呢', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    en: 'A K-pop idol stage outfit', zh: '韩系女团舞台装', hint: '舞台装的方向，每张自动换一款。', styles: [
      ['sequin-pleated', '亮片短上衣配百褶裙', 'a sparkling crop top with a pleated skirt', '亮片短上衣配百褶裙'], ['chain-suit', '链条装饰西装套装', 'a tailored suit set with chains', '带链条装饰的西装套装'], ['leather-corset', '皮质束腰配长靴', 'a leather corset top with boots', '皮质束腰上衣配长靴'], ['pastel-tweed', '粉彩粗花呢套装', 'a pastel tweed set', '粉彩粗花呢套装']] }),
  rotating('builtin.outfit.campus', { name: '校园制服', summary: '校园制服风，每张换一款：水手服、西装外套配领结、针织马甲、DK 风；人物是成年人', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    en: 'Campus uniform styling', zh: '校园制服风', adult: true, provides: ['youthful_campus'], hint: '校园制服的方向，每张自动换一款；人物始终是成年人。', styles: [
      ['sailor', '水手服', 'a sailor uniform', '水手服'], ['blazer-ribbon', '西装外套配领结', 'a blazer with a ribbon tie', '西装外套配领结'], ['knit-vest', '针织马甲配衬衫', 'a knit vest over a shirt', '针织马甲配衬衫'], ['dk-style', 'DK 风衬衫长裤', 'a DK-style shirt with slacks', 'DK 风的衬衫配长裤']] }),
  rotating('builtin.outfit.y2k-spicy', { name: 'Y2K 甜酷', summary: 'Y2K 甜酷街头风，每张换一款：短 T 低腰工装裤、金属短裙、毛绒外套、运动套装', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    en: 'Y2K sweet-cool streetwear', zh: 'Y2K 甜酷街头风', hint: 'Y2K 的方向，每张自动换一款。', styles: [
      ['baby-tee', '短 T 配低腰工装裤', 'a baby tee with low-rise cargo trousers', '短 T 配低腰工装裤'], ['metallic-skirt', '金属感短裙', 'a metallic mini skirt', '金属感短裙'], ['furry-jacket', '毛绒外套配蝴蝶夹', 'a furry jacket with butterfly clips', '毛绒外套配蝴蝶发夹'], ['tracksuit', '运动套装配厚底鞋', 'a tracksuit with platform sneakers', '运动套装配厚底鞋']] }),
  rotating('builtin.outfit.fantasy-armor', { name: '西幻服饰', summary: '西方奇幻服饰，每张换一款：精灵长裙、游侠皮甲、华丽板甲、天鹅绒贵族装', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    en: 'Western fantasy costume', zh: '西方奇幻服饰', hint: '西幻服饰的方向，每张自动换一款。', styles: [
      ['elven-gown', '叶纹刺绣精灵长裙', 'an elven gown with leaf embroidery', '叶纹刺绣的精灵长裙'], ['ranger-gear', '游侠皮甲', 'leather ranger gear', '游侠皮甲'], ['plate-armor', '华丽板甲', 'ornate plate armor', '华丽的板甲'], ['velvet-noble', '天鹅绒贵族装', 'velvet noble attire', '天鹅绒贵族装']] }),
  rotating('builtin.outfit.office', { name: '职场通勤', summary: '利落的职场通勤装，每张换一款：西装套装、真丝衬衫阔腿裤、风衣、针织连衣裙', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    // Round 4 (the casual knit read as everyday wear): every style names concrete garments - a blazer, a shirt collar, tailored trousers or a pencil skirt - on a fresh-faced young adult.
    // (Review fix-up: the English words are shorter so that a stack of four with 真人质感 stays under the 2000-character cap; the garments are the same.)
    en: 'Office workwear on a fresh-faced young adult', zh: '年轻成年人的利落职场通勤装', revision: 3, hint: '通勤装的方向，每张自动换一款；西装外套、衬衫领、西裤或铅笔裙。', styles: [
      ['blazer-set', '西装套装', 'a fitted blazer over a collared shirt, with trousers or a pencil skirt', '修身西装外套配挺括的有领衬衫，下身是西裤或铅笔裙'], ['silk-blouse', '真丝衬衫配阔腿裤', 'a silk collared blouse tucked into wide-leg trousers', '真丝有领衬衫扎进阔腿西裤'],
      ['trench-coat', '风衣', 'a belted trench coat over a collared shirt and trousers', '系腰带的风衣，里面是有领衬衫和西裤'], ['knit-dress', '针织连衣裙', 'a fitted knit dress with a shirt collar at the neckline', '修身针织连衣裙，领口露出衬衫领']] }),
  rotating('builtin.outfit.gown', { name: '高定礼服', summary: '高定晚礼服，每张换一款：露肩缎面、钉珠鱼尾、薄纱蓬裙、极简廓形', dimension: 'outfit', leadEn: 'Outfit:', leadZh: '服装：',
    // Round 4: the person looked 28-32 in a gown; the text names a fresh-faced young adult.
    en: 'A couture evening gown on a fresh-faced young adult', zh: '年轻成年人的高定晚礼服', revision: 2, hint: '礼服的方向，每张自动换一款；全身或半身的构图看得更清楚。', styles: [
      ['off-shoulder-satin', '露肩缎面', 'in off-shoulder satin', '露肩缎面'], ['beaded-mermaid', '钉珠鱼尾', 'a beaded mermaid silhouette', '钉珠的鱼尾廓形'], ['tulle-ball', '薄纱蓬裙', 'a tulle ball gown', '薄纱蓬裙'], ['sculptural-minimal', '极简廓形', 'a sculptural minimal silhouette', '极简的雕塑感廓形']] }),

  // ---- genre (up to two)
  entry('builtin.genre.dunhuang', {
    name: '敦煌', summary: '飞天飘带、矿物颜料色、鎏金饰物和古旧壁画肌理', dimension: 'genre', applies_to: ['person', 'scene'],
    prompt: { en: 'Dunhuang mural aesthetic: flying-apsaras ribbons, mineral pigments of malachite green, lapis blue and ochre, gilded ornaments, aged fresco texture in the backdrop; ' + STAY_EN + '.',
      zh: '敦煌壁画美学：飞天飘带，石绿、青金和赭石等矿物颜料色，鎏金饰物，背景带古旧壁画的肌理；' + STAY_ZH + '。' },
    // Round 4: the person looked a little older than the others; the person text names a fresh-faced young adult in a gilded headdress and a malachite-green ribbon.
    by_category: { person: { en: 'Dunhuang mural aesthetic: a fresh-faced young adult in a gilded Dunhuang-style headdress, a thin flowing flying-apsaras ribbon in malachite green draped across the shoulders, mineral pigments of lapis blue and ochre, gilded ornaments, aged fresco texture in the backdrop; ' + STAY_EN + '.',
      zh: '敦煌壁画美学：清新的年轻成年人戴着鎏金的敦煌式头饰，一条细长飘逸的石绿色飞天飘带搭在肩上，青金和赭石等矿物颜料色，鎏金饰物，背景带古旧壁画的肌理；' + STAY_ZH + '。' } },
    ui: { hint: '飞天飘带、石绿青金赭石色和壁画肌理。' },
  }, null, 2),
  entry('builtin.genre.tang-song', {
    name: '唐宋雅韵', summary: '典雅宫廷造型、团扇、水墨屏风、荷塘与木构亭台', dimension: 'genre', applies_to: ['person', 'scene'],
    // Round 4 (too weak: only a prop changed): the person text dresses the subject in a Tang-style ruqun and a hair ornament, puts the fan in a visible hand and the screen, lotus pond and
    // pavilion behind (replacing any plain wall); the default text keeps the scenery for the other categories.
    prompt: { en: 'Tang and Song dynasty look: silk fans, ink-painted screens, lotus ponds and wooden pavilions, a calm, quiet mood; ' + STAY_EN + '.',
      zh: '唐宋雅韵：团扇，水墨屏风，荷塘与木构亭台，安静的氛围；' + STAY_ZH + '。' },
    by_category: { person: { en: 'Tang and Song dynasty look: the single young-adult subject wears a Tang-style silk ruqun with wide sleeves and a hair ornament, holds a painted silk fan in a visible hand fully inside the frame, and stands before an ink-painted screen with a lotus pond and a wooden pavilion behind, replacing any plain wall; the face large and readable; ' + STAY_EN + '.',
      zh: '唐宋雅韵：唯一的年轻成年主体穿着唐式丝绸襦裙，袖子宽大，头上有发饰，一只手清楚地拿着绘花团扇并完整入画，身后是水墨屏风、荷塘和木构亭台，取代任何素色墙面；脸部大而清楚；' + STAY_ZH + '。' } },
    ui: { hint: '襦裙、发饰、团扇、水墨屏风和荷塘亭台，安静的氛围。' },
  }, null, 2),
  entry('builtin.genre.wuxia', {
    name: '武侠江湖', summary: '衣袂翻飞的侠客、长剑斗笠、竹林与雨中屋檐', dimension: 'genre', applies_to: ['person', 'scene'],
    // Round 4: stacked two-panel picture (a plain portrait above, the martial-arts scene below). The person text is ONE scene in ONE frame, the portrait happens inside the setting.
    prompt: { en: 'Wuxia martial-arts world: flowing robes in motion, swords and bamboo hats, bamboo forests, rain over rooftops, a heroic wandering spirit; ' + STAY_EN + '.',
      zh: '武侠江湖：衣袂翻飞，长剑与斗笠，竹林、雨中屋檐，侠客行走江湖的气概；' + STAY_ZH + '。' },
    by_category: { person: { en: `Wuxia martial-arts world: ONE single full-frame image only, never stacked, split or collaged into panels; the whole frame is one continuous scene where the setting replaces any plain backdrop: the single young-adult swordsman, the subject of the portrait, stands in a bamboo forest in light rain, flowing wuxia robes in motion, a bamboo hat and a sword in hand, old rooftops in the mist behind, a heroic wandering spirit, the face large and readable; ${STAY_EN}.`,
      zh: `武侠江湖：只有一整张完整画面，绝不上下堆叠、分格或拼贴；整个画面是同一个连续场景，场景取代任何素色背景：唯一的年轻成年侠客站在细雨中的竹林里，衣袂翻飞，戴斗笠、手持长剑，身后是雾气中的老屋檐，侠客行走江湖的气概，脸部大而清楚；${STAY_ZH}。` } },
    ui: { hint: '衣袂翻飞、长剑斗笠、竹林与雨中屋檐，整张是同一个场景。' },
  }, null, 2),
  entry('builtin.genre.cyberpunk', {
    name: '赛博朋克', summary: '密集霓虹都市、全息招牌、机能服与机械义体、雨夜湿街', dimension: 'genre', applies_to: [...ALL],
    // Round 4 (not applied on a plain-wall portrait): the person text puts the whole background in a rain-soaked neon street (replacing any plain wall), colored neon light on the face and
    // hair, a black tech-wear jacket with a glowing collar line and a small implant at the temple; the default text is the same city for the other categories.
    prompt: { en: 'Cyberpunk future: a rain-soaked neon night city filling the whole frame, magenta and cyan neon signs and holographic ads, colored neon light on every surface, tech-wear and cybernetic details, glossy wet streets, a high-tech low-life mood; ' + STAY_EN + '.',
      zh: '赛博朋克：雨夜的霓虹都市铺满整个画面，洋红和青色的霓虹招牌与全息广告，彩色霓虹光洒在所有表面上，机能服与机械义体细节，湿亮的街道，高科技低生活的氛围；' + STAY_ZH + '。' },
    by_category: { person: { en: `Cyberpunk future: a rain-soaked neon night street filling the entire background and replacing any plain wall: magenta and cyan neon signs and holographic ads, colored neon light falling on the face and hair; a black tech-wear jacket with a glowing collar line and a small cybernetic implant at the temple; the subject is a fresh-faced young adult; ONE single full-frame image; ${STAY_EN}.`,
      zh: `赛博朋克：雨夜的霓虹街道铺满整个背景，取代任何素色墙面：洋红和青色的霓虹招牌与全息广告，彩色霓虹光洒在脸和头发上；黑色机能夹克带发光的领口线，太阳穴处有一枚小小的机械义体；人物是清新的年轻成年人；只有一整张完整画面；${STAY_ZH}。` } },
    ui: { hint: '霓虹街道铺满背景、全息招牌、机能夹克和太阳穴的义体，雨夜湿街。' },
  }, null, 2),
  entry('builtin.genre.gothic', {
    name: '暗黑哥特', summary: '黑色蕾丝与天鹅绒、烛光、教堂尖拱、玫瑰与银饰', dimension: 'genre', applies_to: [...ALL],
    // Round 4 (too weak: only candles and roses appeared): the person text changes the wardrobe and the place - a black lace and velvet gown, a silver cross necklace, a candlelit cathedral
    // with pointed arches behind - and puts the candles and roses beside the body; the default text is the same mood for the other categories.
    prompt: { en: 'Dark gothic: black lace and velvet, candlelight, cathedral arches, roses and silver crosses, a beautiful melancholic mood; ' + STAY_EN + '.',
      zh: '暗黑哥特：黑色蕾丝与天鹅绒，烛光，教堂尖拱，玫瑰与银饰，美丽而忧郁；' + STAY_ZH + '。' },
    by_category: { person: { en: 'Dark gothic: the single fresh-faced young-adult subject wears a black lace and velvet gown and a silver cross necklace, in a candlelit cathedral with pointed arches behind, candles and black roses placed beside the body and never in front of it, a beautiful melancholic mood; one single full-frame image; ' + STAY_EN + '.',
      zh: '暗黑哥特：唯一的清新年轻成年主体穿着黑色蕾丝与天鹅绒长裙，戴银色十字架项链，身后是烛光中的教堂尖拱，蜡烛和黑玫瑰放在身体旁边而不是身前，美丽而忧郁；只有一整张完整画面；' + STAY_ZH + '。' } },
    ui: { hint: '黑色蕾丝天鹅绒长裙、银十字项链、烛光教堂和黑玫瑰，美丽而忧郁。' },
  }, null, 2),
  entry('builtin.genre.elf-fantasy', {
    name: '精灵奇境', summary: '尖耳、发光的森林、荧光植物与漂浮光点、银色月光色调', dimension: 'genre', applies_to: ['person', 'scene'], needs_visible: ['ears'],
    // Round 4 (too weak): the person text replaces the backdrop with a luminous moonlit forest, names matched pointed ears on both sides and says the subject is a young-adult elf in ONE frame.
    prompt: { en: 'High-fantasy elven realm: pointed ears, luminous forest, glowing flora and floating light motes, silver and moonlight tones; ' + STAY_EN + '.',
      zh: '精灵奇境：尖耳，发光的森林，荧光植物与漂浮的光点，银色和月光色调；' + STAY_ZH + '。' },
    by_category: { person: { en: 'High-fantasy elven realm: a luminous moonlit forest with glowing flora and silver mist behind the subject, replacing any plain backdrop, floating light motes, delicate matched pointed elf ears on both sides of the head, a young-adult elf, one single full-frame image; ' + STAY_EN + '.',
      zh: '精灵奇境：身后是发光的月光森林，荧光植物和银色薄雾，取代任何素色背景，漂浮的光点，头部两侧各有一只精致对称的尖耳，一位年轻成年的精灵，只有一整张完整画面；' + STAY_ZH + '。' } },
    ui: { hint: '尖耳、发光的月光森林和漂浮的光点，银色月光调；会露出耳朵。' },
  }, null, 2),
  entry('builtin.genre.vampire', {
    name: '吸血鬼贵族', summary: '苍白肌肤配深红唇色、维多利亚天鹅绒服装、烛光城堡', dimension: 'genre', applies_to: ['person', 'scene'],
    // Round 4: stacked two-panel picture and a different face than the baseline. The person text is ONE scene in ONE frame (the portrait happens inside the castle hall) and keeps the subject's own face.
    prompt: { en: 'Vampire aristocrat: pale porcelain skin with a crimson lip, Victorian velvet attire, candlelit castle interior, a dangerous allure; ' + STAY_EN + '.',
      zh: '吸血鬼贵族：苍白肌肤配深红唇色，维多利亚式天鹅绒服装，烛光城堡内景，危险的魅力；' + STAY_ZH + '。' },
    by_category: { person: { en: `Vampire aristocrat: ONE single continuous full-frame image, never stacked or split into panels; the single young-adult subject, with pale porcelain skin and a crimson lip, wears black Victorian velvet and stands inside a candlelit castle hall that replaces any plain backdrop, a dangerous allure, the subject keeps their own facial features, the face large and readable; ${STAY_EN}.`,
      zh: `吸血鬼贵族：只有一整张连续的完整画面，绝不上下堆叠或分格；唯一的年轻成年主体苍白肌肤配深红唇色，身穿黑色维多利亚式天鹅绒，站在烛光照亮的城堡大厅里，大厅取代任何素色背景，危险的魅力，人物保持自己的五官，脸部大而清楚；${STAY_ZH}。` } },
    ui: { hint: '苍白肌肤、深红唇色和烛光城堡，危险的魅力，整张是同一个场景。' },
  }, null, 2),
  entry('builtin.genre.harajuku', {
    name: '原宿', summary: '大胆叠穿的撞色、俏皮配饰与徽章、热闹的东京街头', dimension: 'genre', applies_to: [...PERSON],
    // Round 4 (too weak): the whole look is explicit - mismatched bright layers with badges, decora clips and bracelets - and the lively street replaces any plain wall.
    prompt: { en: 'Harajuku street fashion: a colorful layered outfit of mismatched bright pieces with badges and pins, decora hair clips and bracelets, a lively Tokyo Harajuku street with shop signs and banners replacing any plain wall, one single full-frame image, a playful smile, a fresh-faced young adult; ' + STAY_EN + '.',
      zh: '原宿街头风：色彩鲜艳、撞色叠穿的服装，配徽章和别针，彩色小发夹和手链，热闹的东京原宿街头，有店招和旗帜，取代任何素色墙面，只有一整张完整画面，俏皮的笑容，清新的年轻成年人；' + STAY_ZH + '。' },
    ui: { hint: '撞色叠穿、徽章、彩色发夹和手链，热闹的东京街头取代素墙。' },
  }, null, 2),
  entry('builtin.genre.pure-allure', {
    name: '纯欲', summary: '干净清新的五官配含情眼神，衣着完整、分寸得体，人物是成年人', dimension: 'genre', applies_to: [...PERSON], excludes: ['youthful_campus', 'chibi'],
    // The adult sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    prompt: { en: 'Pure yet alluring mood: clean fresh natural features with a soft alluring gaze, light dewy makeup, delicate fabrics, soft backlight; tasteful and fully clothed; ' + STAY_EN + '; the subject is an adult.',
      zh: '纯欲感：干净清新的五官配柔和含情的眼神，轻薄水润的妆面，细腻的面料，柔和逆光；分寸得体、衣着完整；' + STAY_ZH + '；人物是成年人。' },
    ui: { hint: '干净的五官配含情的眼神，薄透妆面和柔和逆光；衣着完整，人物始终是成年人；不能和校园青春类预设同用。' },
  }),
  entry('builtin.genre.idol-stage', {
    name: '女团舞台', summary: '演唱会舞台灯与烟雾、自信的表演神情、舞台妆造和 LED 大屏', dimension: 'genre', applies_to: [...PERSON],
    // Round 4: stacked two-panel picture (the baseline portrait above, the stage below). The text is ONE scene in ONE frame: the performer stands on the stage, which replaces any plain backdrop.
    prompt: { en: `Idol stage performance: ONE single continuous full-frame image, never stacked, split or collaged into panels; the single young-adult performer stands on a concert stage under stage lights and haze with LED screens behind, the stage replacing any plain backdrop, a confident performance expression, styled hair and stage makeup, the face large and readable; ${STAY_EN}.`,
      zh: `女团舞台：只有一整张连续的完整画面，绝不上下堆叠、分格或拼贴；唯一的年轻成年表演者站在演唱会舞台上，舞台灯与烟雾，身后是 LED 大屏，舞台取代任何素色背景，自信的表演神情，造型发型和舞台妆，脸部大而清楚；${STAY_ZH}。` },
    ui: { hint: '舞台灯、烟雾、自信的表演神情和 LED 大屏，整张是同一个舞台场景。' },
  }, null, 2),
  entry('builtin.genre.japanese-magazine', {
    name: '日系杂志', summary: '柔和自然光、放松的抓拍姿态、层次分明的休闲穿搭，画面里没有文字', dimension: 'genre', applies_to: [...PERSON],
    // Round 4 (too weak): the layered outfit and the candid moment are named - an oversized knit cardigan over a white tee with a scarf, natural window light across a pale wall, a mid-laugh glance off-camera.
    prompt: { en: 'Japanese fashion-magazine shoot: a layered casual outfit, an oversized knit cardigan over a white tee with a scarf, natural window light falling across a pale wall, a candid mid-laugh moment glancing off-camera, a clean editorial feel without any text, the face large and readable, a fresh-faced young adult; ' + STAY_EN + '.',
      zh: '日系杂志大片：层次分明的休闲穿搭，宽松针织开衫套在白T恤外，配围巾，自然的窗光洒在浅色墙面上，抓拍到笑到一半、目光看向镜头外的瞬间，干净的杂志感构图，但画面里不出现文字，脸部大而清楚，清新的年轻成年人；' + STAY_ZH + '。' },
    ui: { hint: '针织开衫叠穿、窗边自然光、笑到一半的抓拍瞬间，杂志感构图，不出现文字。' },
  }, null, 2),
  entry('builtin.genre.game-cg', {
    name: '手游立绘', summary: '动态姿势、繁复服装细节、武器或法术光效、干净有张力的背景', dimension: 'genre', applies_to: ['person', 'animal'],
    // Round 4: stacked two-panel picture, and a photograph turned into an illustration. The text is ONE scene in ONE frame and locks the render medium both ways; the person text says a photograph
    // stays a real photograph (a real young-adult wearing the game-style costume), never an illustration, a painting or a CG render.
    prompt: { en: `Mobile-game character key art: ONE single full-frame image only, never stacked, split or collaged into panels; the whole frame is one continuous scene: the single character in a dynamic pose, elaborate costume details, glowing effects around weapons or magic, a clean dramatic background; ${STAY_EN}.`,
      zh: `手游角色立绘：只有一整张完整画面，绝不上下堆叠、分格或拼贴；整个画面是同一个连续场景：唯一的角色摆着动态姿势，繁复的服装细节，武器或法术周围有光效，干净而有张力的背景；${STAY_ZH}。` },
    by_category: { person: { en: 'Mobile-game character key art: ONE single full-frame image only, never stacked, split or collaged into panels; the whole frame is one continuous scene: the single young-adult subject in an elaborate game-style costume strikes a dynamic pose, glowing magical effects around the weapon, a clean dramatic backdrop; keep exactly the render medium the rest of the prompt sets: a photograph stays a real photograph with real skin and fabric, never turned into an illustration, a painting or a CG render; an illustration stays an illustration.',
      zh: '手游角色立绘：只有一整张完整画面，绝不上下堆叠、分格或拼贴；整个画面是同一个连续场景：唯一的年轻成年主体穿着繁复的游戏风服装，摆着动态姿势，武器周围有魔法光效，干净而有张力的背景；严格保持其余描述设定的画风：照片仍是真人真实拍摄的照片，有真实的皮肤和布料，绝不变成插画、绘画或 CG 渲染；插画仍是插画。' } },
    ui: { hint: '动态姿势、繁复细节和光效，干净有张力的背景，整张是同一个场景，照片仍是照片。' },
  }, null, 2),
  entry('builtin.genre.shonen', {
    name: '少年热血', summary: '坚定的表情、风势与速度感、能量气场、低机位的英雄时刻', dimension: 'genre', applies_to: [...PERSON],
    // Round 4: stacked two-panel picture (an unrelated calm portrait above, the action below). The text is ONE continuous action scene in ONE frame, the face large and the hair off the eyes.
    prompt: { en: `Hot-blooded battle-anime action mood: ONE single full-frame image only, never stacked, split or collaged into panels; the whole frame is one continuous action scene: the single young-adult hero with a determined expression, the face large and readable and the hair not covering the eyes, wind and motion lines, an energy aura, a dramatic low-angle hero moment; ${STAY_EN}; the subject is a young adult.`,
      zh: `热血战斗动漫的氛围：只有一整张完整画面，绝不上下堆叠、分格或拼贴；整个画面是同一个连续的动作场景：唯一的年轻成年主角表情坚定，脸部大而清楚，头发不遮住眼睛，风势与速度感，能量气场，低机位的英雄时刻；${STAY_ZH}；人物是年轻的成年人。` },
    ui: { hint: '坚定的表情、风势和能量气场，低机位的英雄时刻，整张是同一个场景；人物始终是成年人。' },
  }, null, 2),
  entry('builtin.genre.forest', {
    name: '森系', summary: '大地色亚麻与棉布、野花、林间斑驳阳光，安静自然', dimension: 'genre', applies_to: [...ALL],
    // Round 4: the person looked mature (28-32); the person text names a fresh-faced young adult with smooth dewy skin, the other categories keep the plain text.
    prompt: { en: 'Forest-inspired aesthetic: linen and cotton in earthy tones, wildflowers, dappled sunlight through trees, a calm natural mood; ' + STAY_EN + '; the subject is a fresh-faced young adult with smooth, dewy skin.',
      zh: '森系：大地色的亚麻与棉布，野花，林间斑驳的阳光，安静自然的气息；' + STAY_ZH + '；人物是清新的年轻成年人，皮肤光滑水润。' },
    // The adult sentence is for the person; an animal, an object or a scene gets the plain text (a sentence about "a person" would put one into an empty scene).
    by_category: Object.fromEntries(OTHERS.map(category => [category, { en: 'Forest-inspired aesthetic: linen and cotton in earthy tones, wildflowers, dappled sunlight through trees, a calm natural mood; ' + STAY_EN + '.',
      zh: '森系：大地色的亚麻与棉布，野花，林间斑驳的阳光，安静自然的气息；' + STAY_ZH + '。' }])),
    ui: { hint: '亚麻棉布、野花和林间斑驳的阳光；人物始终是成年人。' },
  }, null, 2),

  // ---- medium
  medium('retro-anime', '复古赛璐璐', '九十年代复古赛璐璐动画质感', '九十年代复古赛璐璐动画：手绘赛璐璐质感，柔和胶片颗粒，略带褪色的复古色彩，粗线条描边。', ['anime', 'illustrated'],
    'Retro 1990s cel animation look: hand-painted cels, soft film grain, slightly muted vintage colors, bold outlines.', 'Retro 1990s cel animation look: hand-painted cels, soft film grain, slightly muted vintage colors, bold outlines.'),
  medium('ink-watercolor', '水墨水彩', '水墨与水彩画的流动晕染和留白', '水墨水彩画：流动的晕染，柔和的水渍边缘，可见纸张纹理，大量留白。', ['painterly', 'illustrated'],
    'Traditional ink and watercolor painting: flowing washes, soft bleeding edges, visible paper texture, generous negative space.', 'Traditional ink and watercolor painting: flowing washes, soft bleeding edges, visible paper texture, generous negative space.'),
  medium('chibi', 'Q 版', 'Q 版造型：大头小身约 2 到 3 头身，圆润可爱', 'Q 版成年角色：大头小身约 2 到 3 头身，大而灵动的眼睛，圆润可爱的造型。', ['illustrated', 'chibi'],
    'Chibi style of an adult character: big head small body around 2 to 3 heads tall, oversized expressive eyes, rounded cute shapes.', 'Chibi style: big head small body around 2 to 3 heads tall, oversized expressive eyes, rounded cute shapes.', ALL, undefined, 1,
    'Q 版：大头小身约 2 到 3 头身，大而灵动的眼睛，圆润可爱的造型。'),

  // ---- lighting
  entry('builtin.lighting.studio-softbox', {
    name: '影棚柔光', summary: '专业影棚柔光箱：大面积柔和主光、轻补光、干净的眼神光', dimension: 'lighting', applies_to: [...ALL],
    // Round 4 (too weak; the even light made lines under the eyes clearer): the person text names the large rectangular softbox just in front and slightly above, a softbox-shaped
    // catchlight in both eyes, smooth even light on young skin, and the seamless light-grey paper backdrop with a gentle gradient; the default text keeps the light for the other categories.
    prompt: { en: 'Professional studio softbox lighting: a large rectangular softbox just in front and slightly above, smooth even light, a seamless light-grey paper backdrop with a gentle brightness gradient.', zh: '专业影棚柔光箱布光：大面积长方形柔光箱放在正前方偏上，光线柔和均匀，浅灰色无缝纸背景，亮度有轻微渐变。' },
    by_category: { person: { en: 'Professional studio portrait: a large rectangular softbox just in front and slightly above, a bright clean softbox-shaped catchlight clearly visible in both eyes, smooth even light on young, smooth skin, a seamless light-grey paper backdrop with a gentle brightness gradient; the subject is a fresh-faced young adult.',
      zh: '专业影棚人像：大面积长方形柔光箱放在正前方偏上，两只眼睛里都有清楚可见、干净明亮的柔光箱形眼神光，光线柔和均匀地落在年轻光滑的皮肤上，浅灰色无缝纸背景，亮度有轻微渐变；人物是清新的年轻成年人。' } },
    ui: { hint: '影棚柔光箱，干净均匀，眼神光漂亮。' },
  }, null, 2),
  entry('builtin.lighting.low-key', {
    name: '低调戏剧光', summary: '单一侧向硬光、深重阴影、强烈明暗对比的暗调背景', dimension: 'lighting', applies_to: [...ALL], provides: ['low-key'],
    prompt: { en: 'Low-key dramatic lighting: a single hard side light, deep shadows, strong chiaroscuro, a moody dark background; the face stays smooth, soft and youthful.', zh: '低调戏剧光：单一侧向硬光，深重的阴影，强烈明暗对比，暗调背景；脸部保持光滑柔和、年轻。' },
    ui: { hint: '单一侧光和深重阴影，强明暗对比。' },
  }),
  entry('builtin.lighting.stage-spot', {
    name: '舞台追光', summary: '头顶舞台追光，配彩色轮廓光和烟雾中的光束', dimension: 'lighting', applies_to: [...ALL],
    // Round 4: the face looked 27-30 under the hard top light; a soft light on the face keeps it smooth and young.
    prompt: { en: 'Stage spotlight from above with colored rim lights and haze beams; a soft glow on the face keeps it smooth and youthful.', zh: '头顶舞台追光，配彩色轮廓光和烟雾中的光束；脸上有柔和的补光，保持光滑柔和、年轻。' },
    ui: { hint: '头顶追光、彩色轮廓光和烟雾里的光束。' },
  }, null, 3),
  entry('builtin.lighting.candle', {
    name: '烛光', summary: '靠近主体的暖色烛光：摇曳的琥珀色光晕，柔和地过渡到黑暗', dimension: 'lighting', applies_to: [...ALL], provides: ['warm'],
    // Round 4: the face looked 27-30 in the deep candle shadows; the candle sits low and near, so the glow lifts the face and keeps it smooth and young.
    prompt: { en: 'Warm candlelight close to the subject: flickering amber glow, soft falloff into darkness; the glow lights the face softly so it stays smooth, soft and youthful.', zh: '靠近主体的暖色烛光：摇曳的琥珀色光晕，柔和地过渡到黑暗；光晕柔和地照亮脸部，保持光滑柔和、年轻。' },
    ui: { hint: '暖色烛光和琥珀色光晕，向暗处柔和过渡。' },
  }, null, 2),

  // ---- colour grade
  entry('builtin.color.morandi', {
    name: '莫兰迪', summary: '带灰调的柔和色，低饱和，安静协调', dimension: 'color', applies_to: [...ALL],
    // Round 4 (too weak): two or three clearly different dusty hues (sage green, dusty rose, grey-blue) are named and must show in the clothing and the backdrop.
    prompt: { en: `Morandi palette: dusty greyed pastels in two or three clearly different hues (sage green, dusty rose, grey-blue) visible in the clothing and the backdrop, a matte faded finish, low contrast, calm harmonious tones; ${GRADE_EN}; ${STAY_EN}.`, zh: `莫兰迪色：带灰调的柔和色，用两三种清楚不同的色相（鼠尾草绿、灰玫瑰粉、灰蓝）出现在服装和背景里，哑光褪色的质感，低对比，安静协调；${GRADE_ZH}；${STAY_ZH}。` },
    ui: { hint: '鼠尾草绿、灰玫瑰粉、灰蓝等带灰调的柔和色，低饱和而协调。' },
  }, null, 2),
  entry('builtin.color.high-key', {
    name: '高调清透', summary: '明亮的白调、通透的曝光，阴影很少，清新干净', dimension: 'color', applies_to: [...ALL], provides: ['high-key'],
    prompt: { en: `High-key bright grade: luminous whites, airy exposure, minimal shadows, fresh and clean; ${GRADE_EN}; ${STAY_EN}.`, zh: `高调清透：明亮的白调，通透的曝光，阴影很少，清新干净；${GRADE_ZH}；${STAY_ZH}。` },
    ui: { hint: '明亮的白调和通透的曝光，阴影很少。' },
  }),
  entry('builtin.color.bw-contrast', {
    name: '黑白高反差', summary: '深黑与亮白，丰富的中间调质感', dimension: 'color', applies_to: [...ALL], provides: ['monochrome'],
    prompt: { en: `Black-and-white with strong contrast: deep blacks, bright highlights, rich mid-tone texture; the face stays smooth, soft and youthful, lit by soft frontal light with no deep shadows under the eyes or cheeks; ${GRADE_EN}; ${STAY_EN}.`, zh: `黑白高反差：深黑与亮白，丰富的中间调质感；脸部保持光滑柔和、年轻，受柔和的正面光，眼下和脸颊没有深重阴影；${GRADE_ZH}；${STAY_ZH}。` },
    ui: { hint: '黑白两色，反差强，中间调有质感；点缀的颜色看不出来。' },
  }, null, 2),
  entry('builtin.color.dreamy-violet', {
    name: '梦幻紫调', summary: '薰衣草紫和柔和洋红，轻柔光晕，童话般的氛围', dimension: 'color', applies_to: [...ALL],
    prompt: { en: `Dreamy violet grade: lavender and soft magenta tones, gentle glow, a fairy-tale mood; ${GRADE_EN}; ${STAY_EN}.`, zh: `梦幻紫调：薰衣草紫和柔和的洋红，轻柔光晕，童话般的氛围；${GRADE_ZH}；${STAY_ZH}。` },
    ui: { hint: '薰衣草紫和柔和洋红，带轻柔的光晕。' },
  }),

  // ---- camera and composition (a camera preset sets the shot itself; it is not available with a reference image)
  entry('builtin.camera.close-up', {
    name: '胸像近景', summary: '胸部以上的近景，脸部清晰、完整入画', dimension: 'camera', applies_to: ['person', 'animal'], replaces: ['framing'], needs_visible: ['face', 'neck'],
    prompt: { en: 'Chest-up close portrait, face sharp and fully in frame.', zh: '胸像近景，脸部清晰、完整入画。' },
    ui: { hint: '胸部以上的近景；不能和参考图一起用。' },
  }),
  entry('builtin.camera.half-body', {
    name: '半身中景', summary: '腰部以上的半身中景，能看到手部', dimension: 'camera', applies_to: ['person', 'animal'], replaces: ['framing'], needs_visible: ['hands'],
    prompt: { en: 'Waist-up medium shot with hands visible.', zh: '腰部以上的半身中景，能看到手部。' },
    ui: { hint: '腰部以上，手部入画；不能和参考图一起用。' },
  }),
  entry('builtin.camera.full-body', {
    name: '全身站姿', summary: '全身站姿，从头到鞋完整入画', dimension: 'camera', applies_to: ['person', 'animal'], replaces: ['framing'], needs_visible: ['full-body'],
    prompt: { en: 'Full-body standing shot, head to shoes fully in frame.', zh: '全身站姿，从头到鞋完整入画。' },
    ui: { hint: '全身入画；眼妆、耳饰这类小细节会看不清；不能和参考图一起用。' },
  }),
  entry('builtin.camera.shallow-85', {
    name: '85mm 浅景深', summary: '85mm 人像镜头，大光圈，背景奶油般虚化', dimension: 'camera', applies_to: [...ALL],
    prompt: { en: '85mm portrait lens, wide aperture, creamy bokeh background.', zh: '85mm 人像镜头，大光圈，背景奶油般虚化。' },
    ui: { hint: '85mm 人像镜头和奶油般的背景虚化；不能和参考图一起用。' },
  }),
  entry('builtin.camera.low-angle', {
    name: '低机位仰拍', summary: '低机位仰拍，显得有气场', dimension: 'camera', applies_to: [...ALL],
    prompt: { en: 'Low camera angle looking up, a heroic presence.', zh: '低机位仰拍，显得有气场。' },
    ui: { hint: '低机位仰拍，更有气场；不能和参考图一起用。' },
  }),
  entry('builtin.camera.flat-lay', {
    name: '俯拍平铺', summary: '俯拍平铺在干净台面上，留出有设计感的空白', dimension: 'camera', applies_to: ['object'], replaces: ['framing'],
    prompt: { en: 'Top-down flat lay on a clean surface with graphic negative space.', zh: '俯拍平铺在干净台面上，留出有设计感的空白。' },
    ui: { hint: '物品俯拍平铺，留白有设计感；不能和参考图一起用。' },
  }),
  entry('builtin.camera.aerial', {
    name: '鸟瞰全景', summary: '鸟瞰的全景', dimension: 'camera', applies_to: ['scene'], replaces: ['framing'],
    prompt: { en: 'Wide aerial establishing view.', zh: '鸟瞰全景。' },
    ui: { hint: '场景的鸟瞰全景；不能和参考图一起用。' },
  }),

  // ---- atmosphere and weather (up to two; for people it acts on the background)
  entry('builtin.atmosphere.mist', {
    name: '薄雾', summary: '背景有柔和飘动的薄雾', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Soft drifting mist in the background.', zh: '背景有柔和飘动的薄雾。' }, ui: { hint: '背景里柔和飘动的薄雾。' },
  }),
  entry('builtin.atmosphere.rain-night', {
    name: '雨夜湿街', summary: '雨夜，地面湿润反光，雨丝落下', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Rainy night with wet reflective ground and falling drops.', zh: '雨夜，地面湿润反光，雨丝落下。' }, ui: { hint: '雨夜、湿润反光的地面和雨丝。' },
  }),
  entry('builtin.atmosphere.snow', {
    name: '飘雪', summary: '轻柔飘雪，雪花在光里闪烁', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Gentle snowfall with flakes catching the light.', zh: '轻柔飘雪，雪花在光里闪烁。' }, ui: { hint: '轻柔的飘雪，雪花在光里闪烁。' },
  }),
  entry('builtin.atmosphere.light-beams', {
    name: '光柱与尘埃', summary: '可见的光柱和漂浮的微尘', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Visible light beams with floating dust motes.', zh: '可见的光柱和漂浮的微尘。' }, ui: { hint: '可见的光柱和漂浮的微尘。' },
  }),
  entry('builtin.atmosphere.petals', {
    name: '落花飘散', summary: '花瓣在空中飘散', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Petals drifting through the air.', zh: '花瓣在空中飘散。' }, ui: { hint: '花瓣在空中飘散。' },
  }),
  entry('builtin.atmosphere.sparkles', {
    name: '梦幻光点', summary: '周围漂浮着柔和发光的光点', dimension: 'atmosphere', applies_to: [...ALL],
    prompt: { en: 'Soft glowing bokeh sparkles floating around.', zh: '周围漂浮着柔和发光的光点。' }, ui: { hint: '柔和发光的光点漂浮在周围。' },
  }),

  // ---- material and surface (animals, objects, scenes and general; up to two)
  entry('builtin.material.brushed-metal', {
    name: '拉丝金属', summary: '拉丝金属，细密的方向纹理和柔和高光', dimension: 'material', applies_to: [...OTHERS],
    prompt: { en: 'Brushed metal with fine directional grain and soft highlights.', zh: '拉丝金属，细密的方向纹理和柔和高光。' }, ui: { hint: '拉丝金属的方向纹理和柔和高光。' },
  }),
  entry('builtin.material.matte-ceramic', {
    name: '磨砂陶瓷', summary: '磨砂陶瓷，表面细腻如丝绒', dimension: 'material', applies_to: [...OTHERS],
    prompt: { en: 'Matte ceramic with a smooth velvety surface.', zh: '磨砂陶瓷，表面细腻如丝绒。' }, ui: { hint: '磨砂陶瓷的丝绒般表面。' },
  }),
  entry('builtin.material.wood', {
    name: '原木纹理', summary: '原木，纹理清晰、色调温暖', dimension: 'material', applies_to: [...OTHERS],
    prompt: { en: 'Natural wood with visible grain and warm tone.', zh: '原木，纹理清晰、色调温暖。' }, ui: { hint: '原木的清晰纹理和温暖色调。' },
  }),
  entry('builtin.material.glass', {
    name: '半透明玻璃', summary: '半透明磨砂或透明玻璃，带折射', dimension: 'material', applies_to: [...OTHERS],
    prompt: { en: 'Translucent frosted or clear glass with refraction.', zh: '半透明磨砂或透明玻璃，带折射。' }, ui: { hint: '磨砂或透明的玻璃，带折射。' },
  }),
  entry('builtin.material.fluffy-fur', {
    name: '蓬松毛发', summary: '蓬松柔软的毛发，根根分明（动物）', dimension: 'material', applies_to: ['animal'],
    prompt: { en: 'Soft fluffy fur with individual strands visible.', zh: '蓬松柔软的毛发，根根分明。' }, ui: { hint: '动物的蓬松毛发，根根分明。' },
  }),
  entry('builtin.material.jade', {
    name: '温润玉石', summary: '温润半透明的玉石，内里透出柔光', dimension: 'material', applies_to: [...OTHERS],
    prompt: { en: 'Smooth translucent jade with soft inner glow.', zh: '温润半透明的玉石，内里透出柔光。' }, ui: { hint: '半透明的玉石和内里透出的柔光。' },
  }),

  // ---- skin and face (added to the first batch's two skin presets and five face presets)
  entry('builtin.skin.healthy-tan', {
    name: '小麦健康肤', summary: '健康的小麦色肌肤，带自然暖光泽', dimension: 'skin', applies_to: [...PERSON],
    prompt: { en: 'Healthy sun-kissed tan skin with a natural warm glow.', zh: '健康的小麦色肌肤，带自然暖光泽。' }, ui: { hint: '小麦色的健康肌肤，不额外花钱。' },
  }),
  entry('builtin.skin.cool-porcelain', {
    name: '冷白透亮', summary: '冷白透亮的肤色，清透但保留自然纹理', dimension: 'skin', applies_to: [...PERSON],
    prompt: { en: 'Cool fair luminous skin, clear but with natural texture; the face stays smooth, soft and youthful.', zh: '冷白透亮的肤色，清透但保留自然纹理；脸部保持光滑柔和、年轻。' }, ui: { hint: '冷白皮的透亮感，仍保留自然纹理，不额外花钱。' },
  }),
  rotating('builtin.face.freckles-blush', { name: '雀斑红晕', summary: '淡淡的雀斑和柔和的红晕，每张换一个位置：鼻梁、两颊、颧骨', dimension: 'face', leadEn: 'Freckles:', leadZh: '雀斑红晕：',
    en: 'Clearly visible light-brown freckles, each about the size of a sesame seed, with a soft blush on the cheeks', zh: '清楚可见的浅棕色小雀斑，每颗约芝麻粒大小，脸颊带柔和红晕', provides: ['freckle'], claims: ['freckle'], visible: ['face'], hint: '淡雀斑加红晕，每张自动换一个位置；选了它，真人质感不再另加雀斑。', styles: [
      ['nose-bridge', '鼻梁', 'concentrated across the bridge of the nose', '集中在鼻梁上'], ['both-cheeks', '两颊', 'scattered over both cheeks', '散布在两颊'], ['cheekbones', '颧骨', 'placed high on the cheekbones', '落在颧骨高处']] }),
  rotating('builtin.face.huadian', { name: '国风花钿', summary: '眉心一枚精致的花钿，每张换一种样式：梅花、水滴、莲瓣、火焰纹', dimension: 'face', leadEn: 'Huadian:', leadZh: '花钿：',
    en: 'A delicate but clearly visible huadian ornament painted between the brows, about the size of a fingernail', zh: '眉心一枚精致但清楚可见的花钿，约指甲盖大小', provides: ['face-paint'], claims: ['face-paint'], visible: ['face'], hint: '眉心花钿，每张自动换一种样式。', styles: [
      ['plum-blossom', '梅花', 'in the shape of a plum blossom', '梅花形'], ['water-drop', '水滴', 'in the shape of a water drop', '水滴形'], ['lotus-petal', '莲瓣', 'in the shape of a lotus petal', '莲瓣形'], ['flame', '火焰纹', 'in a flame pattern', '火焰纹']] }),
  entry('builtin.face.red-lip', {
    name: '复古红唇', summary: '复古妆：轮廓清晰的红唇和细上挑眼线', dimension: 'face', group: 'makeup-look', applies_to: [...PERSON], needs_visible: ['face'],
    prompt: { en: 'Classic retro makeup with a defined red lip and fine winged liner.', zh: '复古妆：轮廓清晰的红唇和细上挑眼线。' },
    ui: { hint: '整体妆面类，同类只能选一个：红唇和细眼线。' },
  }),
  entry('builtin.face.idol-makeup', {
    name: '女团舞台妆', summary: '女团舞台妆：亮片眼皮、眼下闪粉、咬唇', dimension: 'face', group: 'makeup-look', applies_to: [...PERSON], needs_visible: ['face', 'eyes'],
    prompt: { en: 'K-pop stage makeup: shimmer lids, glitter under the eyes, gradient lips.', zh: '女团舞台妆：亮片眼皮、眼下闪粉、咬唇。' },
    ui: { hint: '整体妆面类，同类只能选一个：亮片眼皮、眼下闪粉和咬唇。' },
  }),
  entry('builtin.face.cosplay-makeup', {
    name: '二次元妆', summary: '二次元妆：放大的睫毛线、眼下粉色腮红、水润小嘴', dimension: 'face', group: 'makeup-look', applies_to: [...PERSON], needs_visible: ['face', 'eyes'],
    prompt: { en: 'Anime-inspired makeup: enlarged lash line, soft pink under-eye blush, glossy small lips.', zh: '二次元妆：放大的睫毛线，眼下粉色腮红，水润小嘴。' },
    ui: { hint: '整体妆面类，同类只能选一个：放大的睫毛线、眼下粉色腮红和水润小嘴。' },
  }),

  // ---- 性感 (user addition 2026-11-08): adults only, fashion-editorial level, fully clothed or covered, nothing explicit. All three carry the `glamour` trait (the page shows the
  // 「性感」 badge) and exclude `youthful_campus` and `chibi`, so they can never stack with 清新 JK, 校花, 甜妹, 校园制服 or Q 版. The adult / no-nudity sentence is in the text
  // of the preset AND in every rotating style (a candidate only gets its style's text): never delete it. A cloud moderation refusal of this kind of image is an expected failure.
  rotating('builtin.accessory.stockings', { name: '丝袜', summary: '丝袜或过膝袜，每张换一款：黑丝、肉色、白丝、渔网、针织过膝袜；人物是成年人，不裸露', dimension: 'accessory', leadEn: 'Legwear:', leadZh: '腿部造型：',
    en: 'Sheer stockings or thigh-high socks as part of a fully clothed fashion look', zh: '丝袜或过膝袜，作为衣着完整的时尚造型的一部分', glamour: true, visible: ['full-body'], hint: '丝袜造型，每张自动换一款；时尚大片尺度，人物始终是成年人，不裸露；需要全身构图；不能和校园青春类预设同用。', styles: [
      ['sheer-black', '黑色薄丝袜', 'sheer black stockings', '黑色薄丝袜'], ['nude-tights', '肉色丝袜', 'nude sheer tights', '肉色丝袜'], ['sheer-white', '白色丝袜', 'white sheer stockings', '白色丝袜'], ['fishnet', '渔网袜', 'fishnet tights', '渔网袜'], ['thigh-high-knit', '针织过膝袜', 'thigh-high knit socks', '针织过膝袜']] }),
  rotating('builtin.outfit.lingerie', { name: '性感内衣', summary: '内衣时尚大片，每张换一款：黑蕾丝、香槟缎面、红蕾丝连体衣、薄纱睡袍、白色新娘蕾丝；成年人，不裸露', dimension: 'outfit', leadEn: 'Fashion lingerie editorial:', leadZh: '内衣时尚大片：',
    // Round 4 (the garment did not appear: the shot stopped at the chest): the text asks for a waist-up shot with the garment fully in frame, and every style names the actual garment.
    en: 'a young adult in lingerie, waist-up framing with the garment fully in frame, tasteful pose, soft flattering light', zh: '年轻成年人穿着内衣，半身取景，衣服完整入画，姿态得体，光线柔和讨喜', glamour: true, revision: 2,
    hint: '内衣大片的方向，每张自动换一款，半身取景让内衣完整入画；时尚大片尺度，人物始终是成年人，不裸露；不能和校园青春类预设同用。', styles: [
      ['black-lace', '黑色蕾丝套装', 'a black lace bralette set with a sheer lace robe off the shoulders', '黑色蕾丝文胸套装，外披滑落到肩下的薄纱蕾丝睡袍'], ['champagne-slip', '香槟色缎面吊带裙', 'a champagne satin slip with thin straps and a lace hem', '香槟色缎面细肩带吊带裙，裙摆带蕾丝边'], ['red-bodysuit', '红色蕾丝连体衣', 'a red lace bodysuit with a sweetheart neckline', '红色蕾丝连体衣，心形领口'],
      ['sheer-robe', '内衣外搭薄纱睡袍', 'a sheer tulle robe worn open over a satin camisole set', '薄纱睡袍敞开着披在缎面吊带套装外'], ['bridal-lace', '白色新娘蕾丝', 'a white bridal lace set with floral trim and a sheer lace robe', '白色新娘蕾丝套装，带花朵蕾丝边，外披薄纱蕾丝袍']] }),
  entry('builtin.genre.glamour', {
    name: '性感', summary: '自信迷人的神情和暧昧光线，时尚大片尺度；人物是成年人，不裸露', dimension: 'genre', applies_to: [...PERSON], provides: ['glamour'], excludes: ['youthful_campus', 'chibi'],
    // The adult / no-nudity sentence is part of the text on purpose (user decision 2026-11-08): never delete it.
    // Round 4 (too weak: only clothes, no mood): a confident alluring gaze into the lens, lips softly parted, a poised head tilt and a relaxed pose, and moody low-key light with a warm rim light.
    prompt: { en: 'Glamour mood: a confident alluring gaze straight into the lens, lips softly parted, a poised head tilt and a relaxed hip-shifted pose, figure-flattering fitted styling, moody low-key light with a warm rim light and soft shadows; tasteful fashion-editorial level; ' + STAY_EN + '; the subject is a young adult, no nudity.',
      zh: '性感氛围：自信迷人的眼神直视镜头，嘴唇微微张开，头微微偏一点，姿态放松而有张力，贴身凸显身材的造型，带暖色轮廓光和柔和阴影的暗调暧昧光线；时尚大片尺度；' + STAY_ZH + '；人物是年轻的成年人，不裸露。' },
    ui: { hint: '自信迷人的眼神和姿态、暗调暧昧的光线，时尚大片尺度；人物始终是成年人，不裸露；不能和校园青春类预设同用。' },
  }, null, 2),
];
