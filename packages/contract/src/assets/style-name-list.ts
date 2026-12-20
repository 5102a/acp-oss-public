/**
 * The name list behind the 点名校验 (docs/plans/style-preset-library-20261108.md 5.2 and 9.3; second phase). A custom or AI-drafted style preset may describe features and
 * name public genres and eras (ink wash, ukiyo-e, Hong Kong retro, cyberpunk, lolita ...), but it may not name a living artist, a concrete work or character, a real public
 * figure, a brand or a studio. This file is DATA: adding a name is one line in the matching list, nothing else in the code changes. Matching is done by
 * `checkStyleNaming` (style-preset-lint.ts): Latin names match whole words, ignoring case, accents, spaces and hyphens; Chinese and other CJK names match as plain
 * substrings (middle dots and spaces ignored).
 *
 * Rules for a new entry: add the shortest form that is unambiguous. Do not add a name that is also an everyday word (apple, puma, coach, guess, universal, frozen,
 * 成龙, 小米, 宝马 ...): the check cannot tell the brand from the word, and a false hit blocks an honest preset. Public genres belong in STYLE_PUBLIC_GENRES instead.
 */
export const STYLE_NAME_CATEGORIES = { studio: '工作室', brand: '品牌', artist: '在世画师与创作者', work: '知名作品与角色', public_figure: '真实公众人物' } as const;
export type StyleNameCategory = keyof typeof STYLE_NAME_CATEGORIES;

export const STYLE_NAME_LIST: Readonly<Record<StyleNameCategory, readonly string[]>> = Object.freeze({
  studio: [
    'Studio Ghibli', 'Ghibli', '吉卜力', 'Pixar', '皮克斯', 'Disney', '迪士尼', 'DreamWorks', '梦工厂', '漫威', 'Warner Bros', '华纳兄弟', 'Illumination Entertainment',
    'Aardman', 'Laika Studios', 'Kyoto Animation', '京都动画', 'Ufotable', 'MAPPA', 'Gainax', 'Toei Animation', '东映动画', 'Cartoon Network', 'Disneyland',
    'miHoYo', 'HoYoverse', '米哈游', 'Tencent', '腾讯', 'Riot Games', 'Nintendo', '任天堂', 'Square Enix', 'Capcom', '卡普空', 'Bandai Namco', '万代', 'Netflix', '网飞',
    'A24', 'HBO', 'Sanrio', '三丽鸥', 'Pop Mart', '泡泡玛特',
  ],
  brand: [
    'Chanel', '香奈儿', 'Gucci', '古驰', 'Louis Vuitton', '路易威登', 'Hermes', '爱马仕', 'Prada', '普拉达', 'Dior', '迪奥', 'Versace', '范思哲', 'Burberry', '博柏利', 'Balenciaga', '巴黎世家',
    'Fendi', '芬迪', 'Givenchy', '纪梵希', 'Saint Laurent', '圣罗兰', 'Cartier', '卡地亚', 'Tiffany', '蒂芙尼', 'Bulgari', '宝格丽', 'Rolex', '劳力士', 'Nike', '耐克', 'Adidas', '阿迪达斯',
    'Uniqlo', '优衣库', 'H&M', 'Starbucks', '星巴克', 'Coca-Cola', '可口可乐', "McDonald's", '麦当劳', 'KFC', '肯德基', 'Samsung', 'Huawei', '华为', 'Xiaomi',
    'Sony', '索尼', '佳能', 'Nikon', '尼康', 'Leica', '徕卡', 'Kodak', '柯达', 'Fujifilm', '富士胶片', 'Polaroid', '宝丽来', 'IKEA', '宜家家居', 'Muji', '无印良品', 'Tesla', '特斯拉',
    'TikTok', 'Lamborghini', '兰博基尼', 'Ferrari', '法拉利', 'Porsche', '保时捷', 'BMW', 'Mercedes-Benz', 'LEGO', '乐高', 'Barbie', '芭比', 'Labubu', 'Hello Kitty', '凯蒂猫',
  ],
  artist: [
    'Hayao Miyazaki', '宫崎骏', 'Makoto Shinkai', '新海诚', 'Mamoru Hosoda', '细田守', 'Hideaki Anno', '庵野秀明', 'Katsuhiro Otomo', '大友克洋', 'Eiichiro Oda', '尾田荣一郎',
    'Masashi Kishimoto', '岸本齐史', 'Takehiko Inoue', '井上雄彦', 'Yoshitaka Amano', '天野喜孝', 'Takashi Murakami', '村上隆', 'Yayoi Kusama', '草间弥生', 'Yoshitomo Nara', '奈良美智',
    'Junji Ito', '伊藤润二', 'Hirohiko Araki', '荒木飞吕彦', 'Naoki Urasawa', '浦泽直树', 'Greg Rutkowski', 'Artgerm', 'Beeple', 'WLOP', 'Ilya Kuvshinov', 'Sakimichan', 'James Jean',
    'Kim Jung Gi', 'Banksy', 'Jeff Koons', 'Damien Hirst', 'David Hockney', 'Ai Weiwei', '艾未未', 'Zhang Xiaogang', '张晓刚', 'Yue Minjun', '岳敏君', 'Annie Leibovitz', 'Steve McCurry', 'Mario Testino',
    'Wes Anderson', '韦斯安德森', 'Tim Burton', '蒂姆伯顿', 'Guillermo del Toro', '吉尔莫德尔托罗', 'Christopher Nolan', '克里斯托弗诺兰', 'Denis Villeneuve', 'Zhang Yimou', '张艺谋',
    'Wong Kar-wai', '王家卫', 'Ang Lee', '李安', 'Hou Hsiao-hsien', '侯孝贤', 'Jia Zhangke', '贾樟柯', 'Bong Joon-ho', '奉俊昊', 'Park Chan-wook', '朴赞郁', 'Kim Jee-woon',
  ],
  work: [
    'Pikachu', '皮卡丘', 'Pokemon', '宝可梦', '神奇宝贝', 'Doraemon', '哆啦A梦', '机器猫', 'Naruto', '火影忍者', '鸣人', 'One Piece', '海贼王', 'Dragon Ball', 'Sailor Moon', '美少女战士',
    'Evangelion', '新世纪福音战士', 'Demon Slayer', '鬼灭之刃', 'Attack on Titan', '进击的巨人', 'Jujutsu Kaisen', '咒术回战', 'Spy x Family', '间谍过家家', 'Spirited Away', '千与千寻',
    'Totoro', 'My Neighbor Totoro', 'Howl\'s Moving Castle', '哈尔的移动城堡', 'Harry Potter', '哈利波特', 'Peter Pan', '彼得潘', 'Lord of the Rings', '指环王', 'Game of Thrones', '权力的游戏',
    'Star Wars', '星球大战', 'Mickey Mouse', '米老鼠', 'Donald Duck', '唐老鸭', 'Elsa', '艾莎', '冰雪奇缘', 'Iron Man', '钢铁侠', 'Spider-Man', '蜘蛛侠', 'Batman', '蝙蝠侠', 'Superman',
    'Captain America', '美国队长', 'SpongeBob', '海绵宝宝', '小黄人', 'Ultraman', '奥特曼', 'Transformers', '变形金刚', 'Gundam', 'Hatsune Miku', '初音未来', 'Super Mario', 'Zelda',
    'Sonic the Hedgehog', 'Minecraft', 'Fortnite', 'League of Legends', '英雄联盟', 'Overwatch', 'Final Fantasy', 'Elden Ring', 'The Witcher', 'Cyberpunk 2077', '赛博朋克2077', 'Genshin Impact',
    '原神', 'Honkai', '星穹铁道', '王者荣耀', '和平精英', '明日方舟', 'Arknights', '碧蓝航线', '蔚蓝档案', '绝区零', '恋与制作人', '黑神话', 'Fate/Grand Order', 'Love and Deepspace',
  ],
  public_figure: [
    'Taylor Swift', '泰勒斯威夫特', 'Beyonce', 'Rihanna', 'Lady Gaga', 'Ariana Grande', 'Billie Eilish', 'Zendaya', 'Margot Robbie', 'Emma Watson', 'Scarlett Johansson', 'Angelina Jolie',
    'Kim Kardashian', 'Marilyn Monroe', '玛丽莲梦露', 'Audrey Hepburn', '奥黛丽赫本', 'Michael Jackson', '迈克尔杰克逊', 'Bruce Lee', '李小龙', 'Jackie Chan', 'BLACKPINK', 'NewJeans', 'aespa',
    '防弹少年团', '周杰伦', 'Jay Chou', '张学友', '王菲', '邓丽君', '林俊杰', '邓紫棋', '刘亦菲', '杨幂', '赵丽颖', '迪丽热巴', '关晓彤', '范冰冰', '周迅', '章子怡', '舒淇', '王一博', '肖战',
    '蔡徐坤', '易烊千玺', '鹿晗', '林志玲', '梁朝伟', '张曼玉', '王祖贤', '巩俐', '郭富城', '刘德华', '周润发', '李连杰', '梅艳芳', '张国荣', 'Elon Musk', '马斯克', '马云', 'Mark Zuckerberg',
    'Jeff Bezos', 'Bill Gates', 'Steve Jobs', '乔布斯', 'Donald Trump', '特朗普', 'Joe Biden', '拜登', 'Barack Obama', '奥巴马', 'Vladimir Putin', '普京', '习近平', '毛泽东', 'Lionel Messi', '梅西',
    'Cristiano Ronaldo', 'C罗', '姚明', '刘翔', '谷爱凌', 'LeBron James', 'Kobe Bryant',
  ],
});

/**
 * Names that are also everyday words or phrases (marvel, your name, sunrise studio ...): they only count when they are WRITTEN as a name, every word capitalized ("Marvel",
 * "Your Name", "Sunrise Studio"), so "marvel at the details", "your name tag" and "sunrise studio lighting" pass. The cost: a sentence that starts with the word ("Marvel at ...")
 * is a hit; the fix text tells the writer how to reword.
 */
export const STYLE_NAME_CAPITALIZED: Readonly<Record<StyleNameCategory, readonly string[]>> = Object.freeze({
  studio: ['Marvel', 'Sunrise Studio'],
  brand: [],
  artist: [],
  work: ['Your Name'],
  public_figure: [],
});

/**
 * Ordinary phrases that contain a listed name but name nothing (芭比粉 is a pink, "barbie pink" a color): removed from the text before the list is checked. Lower case; the Chinese
 * ones are compared without spaces.
 */
export const STYLE_NAME_EXEMPT: readonly string[] = Object.freeze(['芭比粉', '芭比色', '芭比粉色', 'barbie pink', 'barbie-pink']);

/**
 * Traditional Chinese characters and the simplified character at the same position: the check reads a traditional spelling (宮崎駿, 周杰倫, 裸體) as the simplified one, so the
 * list and the platform rules are written once. Only unambiguous characters belong here (no 後/发 style pairs); both strings must have the same length.
 */
export const STYLE_TRADITIONAL_CHARS = '亞來侶俠個倫偉傑優兒兩冪凱則剛劉動勞區呂喬國園團夢奧婦學宮寫寶尋帶庫廠張彈彌徠愛戀戰戲擊時暈曉東楊榮樂標樣樹機檔權歲滄滅潤澤為無熱爺爾獄現瑪環璽畫當發皺穎穩筆簽紀紋納細絕統網綿線緣羅習聖聯膚膠臉與艷華萬著蒼蓮藍藝蘭蘿處術衛製見規視觸訊註話語誠諜諾謀變貓貝賈賊賢賽贊趙跡連進遊過達遜邁鄧鋼鐵長間關隊雙雲鞏韋頭題顏顯風飛馬馳駿騰體鬆魚鳴鴨鷗麗麥黃點齊齡龍';
export const STYLE_SIMPLIFIED_CHARS = '亚来侣侠个伦伟杰优儿两幂凯则刚刘动劳区吕乔国园团梦奥妇学宫写宝寻带库厂张弹弥徕爱恋战戏击时晕晓东杨荣乐标样树机档权岁沧灭润泽为无热爷尔狱现玛环玺画当发皱颖稳笔签纪纹纳细绝统网绵线缘罗习圣联肤胶脸与艳华万着苍莲蓝艺兰萝处术卫制见规视触讯注话语诚谍诺谋变猫贝贾贼贤赛赞赵迹连进游过达逊迈邓钢铁长间关队双云巩韦头题颜显风飞马驰骏腾体松鱼鸣鸭鸥丽麦黄点齐龄龙';

/**
 * Public genres, eras and places that are never a "name": they are what a style preset is meant to say. The sentence rules of the check let a phrase through when the text
 * after "in the style of" / "by" STARTS with one of these (case-insensitive, at a word boundary: "Tang dynasty court painting" starts with "tang dynasty"), and the page shows them as
 * examples of what to write instead of a name. Descriptive light words are here too ("photographed by Natural Light").
 */
export const STYLE_PUBLIC_GENRES: readonly string[] = Object.freeze([
  '水墨', '浮世绘', '港风', '赛博朋克', '蒸汽朋克', '洛丽塔', '国风', '新中式', '古风', '敦煌', '唐宋', '武侠', '仙侠', '哥特', '巴洛克', '洛可可', '文艺复兴', '印象派', '后印象派', '野兽派', '立体主义', '超现实主义',
  '波普', '极简', '包豪斯', '新艺术', '装饰艺术', '工笔', '写意', '青绿山水', '剪纸', '皮影', '年画', '蜡染', '唐卡', '复古', '胶片', '日系', '韩系', '欧美', '森系', '原宿', '莫兰迪', '孟菲斯', '蒸汽波', '国漫', '美漫', '二次元',
  'ukiyo-e', 'ukiyoe', 'art nouveau', 'art deco', 'baroque', 'rococo', 'renaissance', 'impressionism', 'impressionist', 'expressionism', 'expressionist', 'surrealism', 'surrealist', 'cubism', 'pop art', 'bauhaus', 'gothic',
  'cyberpunk', 'steampunk', 'vaporwave', 'lolita', 'harajuku', 'memphis', 'minimalism', 'minimalist', 'brutalism', 'film noir', 'wuxia', 'xianxia', 'hanfu', 'qipao', 'morandi', 'dunhuang', 'ink wash', 'anime', 'manga', 'guoman',
  'japanese', 'chinese', 'korean', 'american', 'european', 'french', 'italian', 'british', 'victorian', 'edwardian', 'georgian', 'roman', 'greek', 'egyptian', 'hong kong', 'tang dynasty', 'song dynasty', 'ming dynasty', 'qing dynasty', 'han dynasty', 'medieval',
  'nordic', 'scandinavian', 'mediterranean', 'tokyo', 'kyoto', 'paris', 'london', 'new york', 'shanghai', 'beijing', 'seoul', 'modern', 'contemporary', 'classical', 'traditional', 'vintage', 'retro', 'y2k',
  'natural', 'window light', 'candlelight', 'moonlight', 'sunlight', 'daylight', 'golden hour', 'soft light', 'studio light', 'neon',
]);
