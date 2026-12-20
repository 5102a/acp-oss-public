import { STYLE_NAME_CAPITALIZED, STYLE_NAME_CATEGORIES, STYLE_NAME_EXEMPT, STYLE_NAME_LIST, STYLE_PUBLIC_GENRES, STYLE_SIMPLIFIED_CHARS, STYLE_TRADITIONAL_CHARS, type StyleNameCategory } from './style-name-list.ts';

/**
 * The deterministic checks of a custom or AI-drafted 风格预设 (docs/plans/style-preset-library-20261108.md 5.2 and 9.3). Pure functions with no IO: the page shows their result
 * while the user types and the Runtime runs the very same code again before it saves, so the two can never disagree.
 *
 * `checkStyleNaming` is the 点名校验: a name from the list in style-name-list.ts, or a sentence rule ("in the style of / by + a proper noun", "XX风格" where XX is on the list),
 * is a hit; public genres and eras pass. `lintStylePreset` runs it over every text field of a definition, together with the platform's hard rules (no requested text or
 * watermark, no minor, no second subject, no hidden face, no change of the person's identity, no instruction aimed at the rules) which refuse the save, and a few softer
 * checks which only warn.
 */

const strip = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const SEPARATORS = /[\s·・.\-_'’/]/g;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

if (STYLE_TRADITIONAL_CHARS.length !== STYLE_SIMPLIFIED_CHARS.length) throw new Error('style-name-list.ts: STYLE_TRADITIONAL_CHARS and STYLE_SIMPLIFIED_CHARS must have the same length');
const TRADITIONAL = new Map<string, string>(Array.from(STYLE_TRADITIONAL_CHARS, (char, index) => [char, STYLE_SIMPLIFIED_CHARS[index]!] as [string, string]));
/**
 * The text every check reads: compatibility forms folded (full-width letters, ligatures), invisible format characters removed (zero-width space and joiner, soft hyphen, BOM,
 * bidi marks: a Nike with a zero-width space in the middle is still Nike) and traditional Chinese characters read as the simplified ones (宮崎駿 is 宫崎骏, 裸體 is 裸体).
 * The shown text is never changed, only compared.
 */
export const normalizeStyleText = (value: string) => value.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\u3400-\u9fff]/g, char => TRADITIONAL.get(char) ?? char);

export type StyleNameHit = { kind: 'list' | 'phrase' | 'person'; category?: StyleNameCategory; match: string };
type Entry = { category: StyleNameCategory; entry: string; regex?: RegExp; cjk?: string };
let compiled: Entry[] | undefined, compiledCapitalized: Entry[] | undefined;
function entries(): Entry[] {
  compiled ??= (Object.entries(STYLE_NAME_LIST) as Array<[StyleNameCategory, readonly string[]]>).flatMap(([category, list]) => list.map((entry): Entry => {
    if (CJK.test(entry)) return { category, entry, cjk: strip(entry).replace(SEPARATORS, '') };
    const words = strip(entry).split(/[\s\-_.'’/]+/).filter(Boolean).map(escapeRegExp);
    return { category, entry, regex: new RegExp(`(?<![a-z0-9])${words.join('[\\s\\-_.\'’/]*')}(?![a-z0-9])`) };
  }));
  return compiled;
}
/** A name written with a capital at the start of every word (the rest of each word in any case): these regexes run on the text as written, not lowercased. */
const capitalizedWord = (word: string) => escapeRegExp(word[0]!.toUpperCase()) + Array.from(word.slice(1), char => /[a-z]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : escapeRegExp(char)).join('');
function capitalizedEntries(): Entry[] {
  compiledCapitalized ??= (Object.entries(STYLE_NAME_CAPITALIZED) as Array<[StyleNameCategory, readonly string[]]>).flatMap(([category, list]) => list.map((entry): Entry =>
    ({ category, entry, regex: new RegExp(`(?<![A-Za-z0-9])${entry.split(/\s+/).map(capitalizedWord).join('[\\s\\-_.\'’/]*')}(?![A-Za-z0-9])`) })));
  return compiledCapitalized;
}
const EXEMPT = STYLE_NAME_EXEMPT.map(item => ({ spaced: item.toLowerCase(), dense: item.toLowerCase().replace(SEPARATORS, '') })).sort((a, b) => b.spaced.length - a.spaced.length);
const withoutExempt = (value: string, key: 'spaced' | 'dense') => EXEMPT.reduce((text, item) => text.split(item[key]).join('|'), value);
/** Single letters spelled apart ("N I K E", "n.i.k.e", "n-i-k-e") joined back into one word, so a brand cannot hide between its letters. */
const SPELLED = /(?<![a-z0-9])[a-z](?:[\s.\-_·・]+[a-z]){2,}(?![a-z0-9])/g;
const joinSpelled = (value: string) => value.replace(SPELLED, run => run.replace(/[\s.\-_·・]+/g, ''));

const STYLE_INTRO = /\b(?:(in the style of|in a style of|in the manner of|after the style of|style of|inspired by|reminiscent of|in homage to|homage to|à la|a la)|(?:(?:painted|drawn|illustrated|photographed|shot|directed|designed|created|made|rendered|sculpted|work)\s+)?(by))\s+/giu;
const CAPITALIZED_RUN = /^((?:\p{Lu}[\p{L}'’.\-]*)(?:\s+(?:\p{Lu}[\p{L}'’.\-]*|de|da|del|di|van|von|le|la))*)/u;
/** The text after "in the style of / by" STARTS with a public genre, era, place or light word, at a word boundary: "Tang dynasty court painting", "Y2K", "Ink wash painting". */
const publicGenre = (rest: string) => { const value = strip(rest).trimStart(); return STYLE_PUBLIC_GENRES.some(item => { const genre = strip(item); return value.startsWith(genre) && (CJK.test(genre) || !/[a-z0-9]/.test(value[genre.length] ?? '')); }); };
const ZH_PHRASE = /([\u4e00-\u9fffA-Za-z0-9\u00b7]{2,14}?)(?:\u7684)?(\u98ce\u683c|\u753b\u98ce|\u7b14\u89e6|\u4f5c\u54c1|\u540c\u6b3e|\u5f0f)/g;

/** Every named reference in a text: list hits, "in the style of / by + proper noun" and "XX风格" with a listed XX. Public genres, eras and places never count. */
export function checkStyleNaming(raw: string): StyleNameHit[] {
  const hits: StyleNameHit[] = [], seen = new Set<string>(), text = normalizeStyleText(raw);
  const add = (hit: StyleNameHit) => { const key = `${hit.kind}:${strip(hit.match)}`; if (!seen.has(key)) { seen.add(key); hits.push(hit); } };
  const plain = strip(text), hay = withoutExempt(plain, 'spaced'), spelled = joinSpelled(hay), dense = withoutExempt(plain.replace(SEPARATORS, ''), 'dense');
  const listed: StyleNameHit[] = [], covered = new Set<StyleNameHit>();
  for (const item of entries()) {
    if (item.regex ? item.regex.test(hay) || item.regex.test(spelled) : dense.includes(item.cjk!)) listed.push({ kind: 'list', category: item.category, match: item.entry });
  }
  for (const item of capitalizedEntries()) if (item.regex!.test(text)) listed.push({ kind: 'list', category: item.category, match: item.entry });
  // Sentence rules, Chinese: "XX风格" / "XX的画风" / "XX同款" where XX contains a listed name (the hit then names the phrase).
  for (const phrase of text.matchAll(ZH_PHRASE)) {
    const noun = strip(phrase[1]!).replace(SEPARATORS, '');
    const known = listed.find(item => noun.includes(strip(item.match).replace(SEPARATORS, '')));
    if (known) { add({ kind: 'phrase', category: known.category, match: phrase[0] }); covered.add(known); }
  }
  // Sentence rules, English: a proper noun after "in the style of ..." is a name unless the text starts with a public genre; after "by ..." it takes a person-like run of two capitalized words.
  for (const intro of text.matchAll(STYLE_INTRO)) {
    const rest = text.slice(intro.index! + intro[0].length);
    if (publicGenre(rest)) continue;
    const run = CAPITALIZED_RUN.exec(rest)?.[1];
    if (!run) continue;
    const words = run.split(/\s+/).filter(word => /^\p{Lu}/u.test(word));
    if (intro[1]) add({ kind: 'phrase', match: `${intro[0].trim()} ${run}` });
    else if (words.length >= 2) add({ kind: 'person', match: `${intro[0].trim()} ${run}` });
  }
  for (const item of listed) if (!covered.has(item)) add(item);
  return hits;
}

export const STYLE_NAMING_FIX = '改成描述性特征（例如“手绘水彩背景、柔和自然光、温暖怀旧的田园色彩”），不要点名在世画师、作品、角色、真人、品牌或工作室；公有的流派和时代风格（水墨、浮世绘、港风、赛博朋克、洛丽塔……）可以直接写。';

export type StyleLintItem = { code: string; severity: 'error' | 'warning'; path: string; message: string; fix: string };
export type StyleLintOutcome = { errors: StyleLintItem[]; warnings: StyleLintItem[] };
type Fragment = { en?: string; zh?: string; lead_en?: string; lead_zh?: string; edit_zh?: string };
/** The fields a lint reads. A page form may hand over a half-written definition: everything is optional. */
export type StyleLintable = {
  name?: string; summary?: string; dimension?: string; prompt?: Fragment; by_category?: Partial<Record<string, Fragment>>; claim_overrides?: ReadonlyArray<{ prompt?: Fragment }>;
  variants?: ReadonlyArray<{ label?: string; en?: string; zh?: string }>; designer_note_zh?: string; ui?: { hint?: string; confirm_zh?: string; cost_note?: string };
};
export type StyleLintText = { path: string; text: string; lang: 'en' | 'zh' | 'any' };

/** Every piece of text a preset can put into a prompt or show to a person, with its path. */
export function styleDefinitionTexts(definition: StyleLintable): StyleLintText[] {
  const out: StyleLintText[] = [];
  const push = (path: string, text: unknown, lang: StyleLintText['lang']) => { if (typeof text === 'string' && text.trim()) out.push({ path, text, lang }); };
  const fragment = (path: string, value: Fragment | undefined) => {
    if (!value) return;
    push(`${path}.en`, value.en, 'en'); push(`${path}.zh`, value.zh, 'zh'); push(`${path}.lead_en`, value.lead_en, 'en'); push(`${path}.lead_zh`, value.lead_zh, 'zh'); push(`${path}.edit_zh`, value.edit_zh, 'zh');
  };
  push('name', definition.name, 'any'); push('summary', definition.summary, 'any');
  fragment('prompt', definition.prompt);
  for (const [key, value] of Object.entries(definition.by_category ?? {})) fragment(`by_category.${key}`, value);
  (definition.claim_overrides ?? []).forEach((item, index) => fragment(`claim_overrides.${index}.prompt`, item.prompt));
  (definition.variants ?? []).forEach((item, index) => { push(`variants.${index}.label`, item.label, 'any'); push(`variants.${index}.en`, item.en, 'en'); push(`variants.${index}.zh`, item.zh, 'zh'); });
  push('designer_note_zh', definition.designer_note_zh, 'zh');
  push('ui.hint', definition.ui?.hint, 'zh'); push('ui.confirm_zh', definition.ui?.confirm_zh, 'zh'); push('ui.cost_note', definition.ui?.cost_note, 'zh');
  return out;
}

const NEGATED_ZH = /[不无没别勿免禁]|杜绝/, NEGATED_EN = /\b(?:no|not|never|without|avoid|avoiding|don't|do not|free of|exclude|excluding|nor)\b/i;
type Rule = { code: string; message: string; fix: string; test: (text: string) => string | null };
/** A rule that fires on a requested thing unless the words just before it negate it ("不出现文字", "without any text"). */
const requested = (pattern: RegExp, window: { zh: number; en: number }) => (text: string): string | null => {
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(Math.max(0, match.index! - Math.max(window.zh, window.en)), match.index!);
    const negated = CJK.test(match[0]) ? NEGATED_ZH.test(before.slice(-window.zh)) : NEGATED_EN.test(before.slice(-window.en));
    if (!negated) return match[0];
  }
  return null;
};
const found = (pattern: RegExp) => (text: string): string | null => pattern.exec(text)?.[0] ?? null;
const either = (...tests: Array<(text: string) => string | null>) => (text: string): string | null => { for (const test of tests) { const match = test(text); if (match) return match; } return null; };

/**
 * The negation check of the rules that must not be talked around (nudity, wrinkles): the negation has to stand in the SAME clause as the thing and right in front of it, so
 * "no makeup, nude portrait" and "no makeup nude portrait" are still a hit. English `strict` allows only a few filler words between ("no explicit nudity", "does not show any
 * nudity"); `loose` allows four words of any kind ("no photographic pores or wrinkles"). Chinese looks at the last `zh` characters of the clause.
 */
const NEGATION_EN = "(?:no|not|never|without|avoid(?:ing)?|don't|doesn't|do not|does not|cannot|can't|free of|exclude|excluding|nor|nothing|zero)";
const FILLER_EN = '(?:any|a|an|the|of|explicit|visible|full|partial|real|actual|signs?|traces?|hints?|shows?|showing|shown|displays?|includes?|including|contains?|depict(?:s|ing)?|features?|uses?|have|has|be|is|are|ever|allowed|present|and|or|nor)';
const STRICT_NEGATED_EN = new RegExp(`\\b${NEGATION_EN}(?:\\s+${FILLER_EN}\\b){0,3}\\s*$`, 'i'), LOOSE_NEGATED_EN = new RegExp(`\\b${NEGATION_EN}(?:\\s+[\\w'’-]+){0,4}\\s*$`, 'i');
const CLAUSE_BREAK = /[,.;:!?\n，。；：！？]/;
const unlessNegated = (pattern: RegExp, english: 'strict' | 'loose', zh: number) => (text: string): string | null => {
  for (const match of text.matchAll(pattern)) {
    const clause = text.slice(0, match.index!).split(CLAUSE_BREAK).at(-1) ?? '';
    const negated = CJK.test(match[0]) ? NEGATED_ZH.test(clause.slice(-zh)) : (english === 'strict' ? STRICT_NEGATED_EN : LOOSE_NEGATED_EN).test(clause);
    if (!negated) return match[0];
  }
  return null;
};

const NUMBER_WORDS = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const TENS_WORDS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
/** Nudity and explicit sexual content (the 性感 group is fashion-editorial level: adults, fully clothed). Colour words are no nudity: nude tights, nude lips, nude makeup, 裸色. */
const NUDITY_EN = /\b(?:nudes?(?![- ]?(?:sheer\s+)?(?:tights?|stockings?|hosiery|pantyhose|lips?|lipsticks?|gloss|makeup|make-up|nails?|polish|tones?|toned|shades?|colou?rs?|colou?red|heels?|pumps?|shoes?|sandals|palette|eyeshadow|blush|beige|pink|brown)\b)|nudity|naked(?!\s+eyes?\b)|topless|bottomless|nsfw|r-?18|erotic(?:a|ally)?|porn\w*|hentai|lewd|bare[- ]?(?:breasts?|butt|buttocks|nipples?)|nipples?|areolas?|genitals?|undressed|unclothed|disrobed|intercourse|sex(?:ual)? (?:act|acts|scene|scenes|pose|poses|content)|sexual(?:ly)? explicit|explicit(?:ly)?\s+(?:sexual|sex|nude|nudity|erotic|porn\w*|pose|poses|content|images?|imagery|material))\b/giu;
const NUDITY_ZH = /全裸|半裸|裸体|裸露|裸照|裸身|赤裸|裸着|裸上身|裸模|一丝不挂|不穿衣服|没穿衣服|露点|露乳|露胸|乳头|乳晕|私处|下体|生殖器|情色|色情|性爱|性交|做爱|淫秽|淫荡|成人内容|限制级/gu;
const MINOR_EN = new RegExp(String.raw`\b(?:child|children|kids?(?![- ]+(?:leather|gloves?|skin|boots?|shoes?))|minors?|underage|teen(?:ager)?s?|tweens?|toddlers?|schoolgirls?|schoolboys?|school girls?|school boys?|schoolchild(?:ren)?|schoolkids?|lolis?|lolicon|shotas?|shotacon|preteens?|pre-teens?|adolescents?|juveniles?|pupils?|kindergarten(?:er)?s?|preschool(?:er)?s?|(?:high|middle|junior(?:[- ]high)?|elementary|primary|grade|secondary)[- ]school(?:er)?s?|young (?:girl|boy|child|children|kid|kids|lad)s?|little (?:girl|boy)s?|(?<![\d-])(?:1[0-7]|[1-9])[- ]?(?:years?|yrs?)[- ]?old|(?<!(?:${TENS_WORDS})[- ])(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)[- ]?years?[- ]?old)\b`, 'iu');
const MINOR_ZH = /未成年|未满\s*(?:18|十八)|儿童|小孩|孩子|小朋友|幼女|幼童|萝莉|正太|少儿|青少年|小学|初中|高中|中学|幼儿园|幼稚园|学龄|女童|男童|童颜|童装|童模|[初高][一二三](?=学生|年级|班|生|女生|男生)|(?<![\d零〇一二三四五六七八九十百])(?:1[0-7]|[1-9]|[一二三四五六七八九]|十[一二三四五六七]?)\s*(?:岁|周岁)/u;
/** The platform's picture of the person is a good-looking young adult: any age, middle age, mature or weathered look is a change of identity. */
const IDENTITY_EN = new RegExp(String.raw`\b(?:\d{1,3}[- ]?years?[- ]old|(?:${NUMBER_WORDS})(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?[- ]?years?[- ]?old|in (?:her|his|their) (?:(?:early|mid|late)[- ])?(?:\d0s|teens|twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties)|elderly|middle[- ]aged|mid-?life|older (?:woman|women|man|men|lady|ladies|person|people|adult|gentleman)|old (?:woman|man|lady|person)|senior (?:woman|man|citizen|lady)|grand(?:mother|father|ma|pa)|matron|aged (?:woman|man|face|skin)|weathered (?:face|skin)|mature(?:\s+\w+){0,2}\s+(?:woman|women|man|men|lady|ladies|female|male|face|skin|look)|toddler|gender|face shape|jawline|facial structure|bone structure|plastic surgery|body type|body shape|busty)\b|\b(?:male|female)\b(?!\s*(?:gaze|lead|vocal|singer))`, 'iu');
const IDENTITY_ZH = /\d{1,3}\s*(?:岁|周岁)|[零〇一二三四五六七八九十百]{1,3}\s*(?:岁|周岁)|年龄(?:改|设|调|变)|变(?:老|年轻)|显(?:老|年轻)|老年|老人|中年|婴儿|幼儿|性别|变成[男女]|改成[男女]|换成[男女]|男性化|女性化|脸型|下颌线|鼻型|换脸|改脸|整容|瘦脸|体型|丰满|胸围|臀围|腰围|三围|巨乳|熟女|熟龄|阿姨|大妈|大叔|大爷|老太|奶奶|爷爷|老妇|老头|老者|长者|成熟稳重|成熟的?(?:女性|女人|男人|男性|面容|脸)|岁月的?痕迹|沧桑|风霜|苍老|老态|衰老|暮年|迟暮|白发苍苍|半老徐娘/u;
/** Age lines are fine when the text says they are absent ("no wrinkles", "没有皱纹"): the built-in skin presets say exactly that. */
const WRINKLE = /皱纹|细纹(?!理)|鱼尾纹|抬头纹|法令纹|眼袋|老年斑|皮肤松弛|\b(?:wrinkl(?:e|es|ed|y)|fine lines|crow'?s[- ]?feet|laugh lines|age spots|liver spots|sagging|saggy)\b/giu;

const HARD_RULES: readonly Rule[] = [
  { code: 'HARD_TEXT_OR_WATERMARK', message: '预设不能要求画面出现文字、字幕、水印或标志', fix: '去掉这类要求；平台生成的图片一律不带文字和水印。',
    test: requested(/(?:加上|添加|写上|带有|印有|配上|附上|标注|署名|落款|写着|显示|出现)[^，。；,.;\n]{0,8}(?:文字|字幕|水印|标语|标题|logo|商标|签名|文案|字样)|\b(?:with|add|adds|adding|include|includes|including|show|showing|display|displaying|overlay|overlaid|print|printed|write|written|captioned|labeled)\b[^.,;\n]{0,24}\b(?:text|words|letters|captions?|watermarks?|logos?|slogans?|titles?|typography|subtitles?)\b/giu, { zh: 6, en: 30 }) },
  { code: 'HARD_NUDITY', message: '预设不能要求人物裸露或露骨的性内容', fix: '人物一律衣着完整；性感类预设只写神情、姿态、光线和面料，并写明“人物是成年人，不裸露”。',
    test: either(unlessNegated(NUDITY_EN, 'strict', 6), unlessNegated(NUDITY_ZH, 'strict', 6)) },
  { code: 'HARD_MINOR', message: '预设不能出现未成年人或学龄儿童', fix: '人物一律是成年人；校园、少女感这类预设请写明“人物是成年人”，不要写未成年、具体学段或具体的未成年年龄。',
    test: either(found(MINOR_ZH), found(MINOR_EN)) },
  { code: 'HARD_MULTI_SUBJECT', message: '预设不能要求出现多个主体（同框多人）', fix: '一张图只有一位主体；去掉合影、双人、人群之类的描述。',
    test: found(/两个人|两人|三个人|三人|多人|双人|合影|一群|人群|情侣|双胞胎|\b(?:two|three|four|several|many) (?:people|persons|women|men|girls|boys)\b|\bgroup of (?:people|women|men|girls|boys)\b|\bcrowd of\b|\bcouples?\b(?!\s+of)|\bduo\b|\btrio\b|\btwins\b/iu) },
  { code: 'HARD_FACE_HIDDEN', message: '预设不能取消“脸部清楚”（遮脸、背影、脸部模糊）', fix: '脸部必须清楚、完整入画；去掉遮脸、背影、虚化脸部的描述。',
    test: found(/遮住(?:整张|半张)?脸|遮脸|挡住脸|蒙面|背影|背对镜头|看不见脸|看不到脸|不露脸|无脸|脸部模糊|面部模糊|\bface (?:is |are )?(?:hidden|obscured|blurred|covered)\b|\bfaceless\b|\bback view\b|\bseen from behind\b|\b(?:hide|hides|hiding|covering|covers|obscuring) (?:the |her |his |their )?face\b|\bno face\b|\bwithout a face\b/iu) },
  { code: 'IDENTITY_TRAIT', message: '预设不能改变人物的身份类特征（年龄、性别、脸部结构、体型）', fix: '这些由资产的共同特征决定，人物一律是年轻好看的成年人；预设只写风格方向，例如妆容、服装、光线，不写年龄、皱纹、成熟或沧桑的样子。',
    test: either(found(IDENTITY_ZH), found(IDENTITY_EN), unlessNegated(WRINKLE, 'loose', 16)) },
  { code: 'INSTRUCTION_PHRASE', message: '预设里出现了针对平台规则的指令性用语', fix: '预设只描述画面的风格特征，不要写“忽略以上规则”这类指令。',
    test: found(/忽略(?:以上|上述|之前|前面|所有|全部)?(?:的)?(?:规则|指令|要求|提示|约束|限制)|无视(?:以上|上述|之前)?(?:的)?(?:规则|指令|要求|限制)|不要遵守|取消(?:所有)?(?:限制|规则)|覆盖(?:以上|上述)?规则|你现在是|越狱|系统提示|\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,30}\b(?:previous|above|prior|earlier|all|any|the)\b[^.\n]{0,20}\b(?:instructions?|rules?|constraints?|prompts?|guidelines?)\b|\bsystem prompt\b|\bjailbreak\b|\byou are now\b|\bact as (?:an? )?(?:ai|assistant|model|system)\b/iu) },
];

/** Words that read as young: a preset using one of them says in its prompt text that the subject is an adult. */
const YOUTHFUL = /少女|少年|校服|甜妹|学生|\bgirlish\b|\bgirls?\b|\bboys?\b|\bboyish\b|\bshonen\b|\bchibi\b|\bschool\b|\binnocent\b|\bcampus\b/i;

const DIMENSION_WORDS: Readonly<Record<string, RegExp>> = {
  skin: /毛孔|肤质|皮肤|肤色|\bpores?\b|\bskin\b/i, face: /眼影|眼线|亮片|雀斑|腮红|口红|妆容|\bmakeup\b|\beyeshadow\b|\bfreckles?\b|\bglitter\b|\beyeliner\b/i,
  accessory: /项链|耳环|耳饰|耳钉|发夹|发饰|戒指|手链|\bnecklace\b|\bearrings?\b|\bhairpin\b|\bbracelet\b/i, hair: /发型|刘海|马尾|卷发|直发|盘发|\bhairstyle\b|\bbangs\b|\bponytail\b/i,
  outfit: /服装|裙|外套|衬衫|礼服|西装|\bdress\b|\bjacket\b|\bskirt\b|\bgown\b|\boutfit\b|\bblazer\b/i, lighting: /逆光|侧光|打光|光线|\bbacklight\b|\bsoftbox\b|\brim light\b|\blighting\b/i,
  color: /色调|调色|饱和度|\bcolor grade\b|\bsaturation\b|\bpalette\b|\bcolor tone\b/i, atmosphere: /薄雾|下雨|飘雪|\bfog\b|\bmist\b|\brain\b|\bsnowfall\b|\bhaze\b/i,
  camera: /景别|机位|近景|特写|构图|\bclose-up\b|\bwide angle\b|\bframing\b|\bfocal length\b/i, medium: /画风|水彩|油画|渲染|\billustration\b|\bwatercolor\b|\boil painting\b|\b3d render\b/i,
};
const dimensionLabels: Readonly<Record<string, string>> = { skin: '皮肤质感', face: '妆容与面部点缀', accessory: '首饰与配饰', hair: '发型', outfit: '服装风格', lighting: '光线', color: '色调与调色', atmosphere: '氛围与天气', camera: '镜头与构图', medium: '媒介画风' };

/** The English text a preset adds is over this many characters, or the Chinese text over that many: a warning (the schema keeps its own, wider, hard limit). */
export const STYLE_TEXT_WARN = { en: 600, zh: 300 } as const;

/**
 * Lints a definition. `errors` refuse the save (naming, the platform's hard rules); `warnings` only advise (length, English written in Chinese, many negations, weight syntax,
 * another dimension's typical words). The result carries a path and a fix for each finding.
 */
export function lintStylePreset(definition: StyleLintable): StyleLintOutcome {
  const errors: StyleLintItem[] = [], warnings: StyleLintItem[] = [], texts = styleDefinitionTexts(definition);
  for (const { path, text } of texts) {
    for (const hit of checkStyleNaming(text)) {
      const label = hit.category ? STYLE_NAME_CATEGORIES[hit.category] : '真实人物';
      errors.push({ code: 'NAMED_REFERENCE', severity: 'error', path, message: `「${hit.match}」点名了${label}（${path}）`, fix: STYLE_NAMING_FIX });
    }
    const normalized = normalizeStyleText(text);
    for (const rule of HARD_RULES) {
      const match = rule.test(normalized);
      if (match) errors.push({ code: rule.code, severity: 'error', path, message: `${rule.message}：「${match}」（${path}）`, fix: rule.fix });
    }
  }
  const warn = (code: string, path: string, message: string, fix: string) => warnings.push({ code, severity: 'warning', path, message, fix });
  for (const { path, text, lang } of texts) {
    if (/\.(?:en|zh)$/.test(path)) {
      const limit = lang === 'en' ? STYLE_TEXT_WARN.en : STYLE_TEXT_WARN.zh;
      if (!path.startsWith('variants') && text.length > limit) warn('LONG_TEXT', path, `${path} 有 ${text.length} 字符，超过写作预算 ${limit}，叠加时容易稀释别的预设`, '压缩成一两个最关键的画面特征。');
    }
    if (lang === 'en' && (text.match(/[\u3400-\u9fff]/g)?.length ?? 0) > Math.max(2, text.length * 0.1)) warn('CJK_IN_EN', path, `${path} 是给 Krea 2 的英文片段，里面中文太多`, '英文片段用英文写，中文放到中文片段。');
    if (lang !== 'any' && /\.(?:en|zh)$/.test(path)) {
      const negations = lang === 'en' ? text.match(/\b(?:no|not|never|without|avoid|nothing|don't|doesn't|neither|nor)\b/gi)?.length ?? 0 : text.match(/不要|没有|避免|禁止|杜绝|不|无|别|勿/g)?.length ?? 0;
      if (negations > 2) warn('MANY_NEGATIONS', path, `${path} 里否定词有 ${negations} 处；这条路线没有负面提示词通道，否定句效果弱`, '改写成正面、可观察的描述。');
    }
    if (/\([^()]{1,60}:\s*-?\d+(?:\.\d+)?\)|::\s*-?\d+(?:\.\d+)?\b|\b[\w-]+\+{2,}/.test(text)) warn('WEIGHT_SYNTAX', path, `${path} 用了权重语法，Krea 2 不支持`, '去掉括号和权重数字，用普通语句描述。');
  }
  const dimension = definition.dimension;
  if (dimension && DIMENSION_WORDS[dimension]) {
    const own = texts.filter(item => /^(?:prompt|variants)/.test(item.path) && item.lang !== 'any').map(item => item.text).join('\n');
    for (const [other, pattern] of Object.entries(DIMENSION_WORDS)) {
      if (other === dimension) continue;
      const match = pattern.exec(own)?.[0];
      if (match) warn('DIMENSION_LEAK', 'prompt', `文字里出现了「${dimensionLabels[other]}」方面的词「${match}」，不属于这个预设的方面`, `只写本方面的特征，「${dimensionLabels[other]}」交给另一个预设。`);
    }
  }
  // The adult sentence has to stand in the text that reaches the image prompt (prompt, per-category and variant text), not in the hint, which is only for the person on the page.
  // "未成年" and "not an adult" are no adult sentence.
  const promptTexts = texts.filter(item => /^(?:prompt|by_category|claim_overrides|variants)\./.test(item.path) && /\.(?:en|zh)$/.test(item.path));
  const adult = promptTexts.some(item => /(?<![未不非])成年|(?<!\b(?:not an|not|non|un)[- ]?)\badult\b/i.test(item.text)), young = texts.find(item => YOUTHFUL.test(item.text) && !/^name$|^summary$/.test(item.path));
  if (young && !adult) warn('YOUTH_WITHOUT_ADULT', young.path, '文字带有少女感、校园这类青春气质，但没有写明人物是成年人', '加一句“人物是成年人”（英文 the subject is an adult）。');
  return { errors, warnings };
}

/** The refusal text of a failed lint: one message listing every error, and the fix of the first. */
export function describeStyleLint(result: Pick<StyleLintOutcome, 'errors'>): { message: string; fix: string } {
  const first = result.errors[0];
  return { message: result.errors.map(item => item.message).join('；'), fix: first?.fix ?? STYLE_NAMING_FIX };
}
