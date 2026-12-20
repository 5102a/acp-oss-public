export const INSTRUMENT_REGISTERS = ['低音','中音','高音'] as const;
export interface Instrument { id: string; name: string; family: string; character: string; sound: string; scenes: string; rhythm: string; melody: string; pairing: string; appearance: string; registers: readonly string[]; registerNote: string; octave?: number; pattern?: 'kit'|'kick'|'snare'|'hat'|'clap'|'scratch'; source?: string }

export const INSTRUMENTS: readonly Instrument[] = [
  {
    "id": "upright_piano",
    "name": "立式钢琴（实录）",
    "family": "键盘",
    "character": "温暖 · 自然 · 木质",
    "sound": "实录击弦起音与自然衰减，比通用音色更接近日常听到的立式钢琴。",
    "scenes": "抒情流行、民谣、室内配乐",
    "rhythm": "分解和弦、慢板叙事、中速伴奏",
    "melody": "连贯短句、宽音域旋律",
    "pairing": "原声贝斯、弦乐、轻鼓组",
    "appearance": "竖直木质琴身，琴键前伸，底部有踏板；琴弦位于琴身内部。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "source": "Meta Piano 实录立式钢琴，中强力度层（CC0）",
    "registerNote": "低键铺低音，中键伴奏，高键弹旋律；位置由实际弹奏音高决定。"
  },
  {
    "id": "acoustic_grand_piano",
    "name": "原声钢琴",
    "family": "键盘",
    "character": "清晰 · 颗粒 · 自然衰减",
    "sound": "敲击起音清楚，余音逐渐消退；低音厚，高音亮。",
    "scenes": "抒情流行、独唱伴奏、叙事配乐",
    "rhythm": "分解和弦、柱式和弦，慢板至中快板",
    "melody": "宽音域旋律、跳进与级进都常用",
    "pairing": "与弦乐铺底融合；给人声留出中频空间",
    "appearance": "掀开大琴盖，能看到琴弦；前方是一整排黑白琴键。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "左手低音、中音和弦与右手高音旋律均常用。"
  },
  {
    "id": "electric_piano_1",
    "name": "电钢琴",
    "family": "键盘",
    "character": "柔软 · 圆润 · 铃感",
    "sound": "圆润起音带轻微金属泛音，延音比钢琴更柔。",
    "scenes": "R&B、爵士流行、夜晚氛围",
    "rhythm": "松弛切分、中慢速律动",
    "melody": "留白旋律、七和弦与九和弦",
    "pairing": "与贝斯、清音吉他搭配；避免和弦太密",
    "appearance": "长方形电键盘，琴身通常比原声钢琴轻薄，需要接电和音箱。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低键可铺根音，中音和弦最常见，高键有清亮铃感。"
  },
  {
    "id": "church_organ",
    "name": "管风琴",
    "family": "键盘",
    "character": "庄严 · 持续 · 层叠",
    "sound": "气流驱动的管列形成稳定长音，音栓决定亮暗。",
    "scenes": "宗教、史诗、复古摇滚",
    "rhythm": "长和弦、缓慢和声变化",
    "melody": "连奏线条、持续音与复调",
    "pairing": "与铜管、合唱形成厚重织体；低音容易堆积",
    "appearance": "上方是一排排长短不一的风管，下方是演奏用的键盘和踏板。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低音踏板、手键和弦与高音旋律可覆盖多个声部。"
  },
  {
    "id": "accordion",
    "name": "手风琴",
    "family": "键盘",
    "character": "簧片 · 呼吸 · 温暖",
    "sound": "簧片带轻微鼻音，风箱能让长音渐强渐弱。",
    "scenes": "民谣、法式小调、探戈",
    "rhythm": "华尔兹、探戈、摇摆伴奏",
    "melody": "歌唱性旋律、倚音与装饰",
    "pairing": "与木吉他、原声贝斯相配；长音需留呼吸",
    "appearance": "两侧是琴键和按钮，中间的风箱可以拉开、压合。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "左手低音和和弦配合右手中高音旋律；并非只有中音。"
  },
  {
    "id": "acoustic_guitar_nylon",
    "name": "尼龙弦吉他",
    "family": "吉他",
    "character": "温润 · 木质 · 亲近",
    "sound": "拨弦声头柔和，中频圆润，尾音自然衰减。",
    "scenes": "民谣、拉丁、温柔流行",
    "rhythm": "指弹、分解和弦、波萨诺瓦",
    "melody": "短句旋律、琶音与留白",
    "pairing": "与长笛、原声贝斯搭配；少量弦乐能加深情绪",
    "appearance": "典型古典吉他有圆形音孔、较宽的指板和开槽琴头。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低弦弹根音，中音分解和弦，高把位可弹高音旋律。"
  },
  {
    "id": "acoustic_guitar_steel",
    "name": "钢弦吉他",
    "family": "吉他",
    "character": "明亮 · 拨片 · 清脆",
    "sound": "拨弦更亮，弦的金属感和手指噪声更明显。",
    "scenes": "民谣流行、乡村、清新歌曲",
    "rhythm": "扫弦、八分音符分解、轻快节奏",
    "melody": "开放和弦、重复动机",
    "pairing": "与钢琴、贝斯搭配；密集扫弦会遮盖细小旋律",
    "appearance": "典型钢弦木吉他有木质共鸣箱、圆形音孔和金属琴弦。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低弦根音、中音扫弦和高把位旋律均常用；亮泛音不等于高音旋律。"
  },
  {
    "id": "electric_guitar_clean",
    "name": "清音电吉他",
    "family": "吉他",
    "character": "干净 · 透亮 · 弹性",
    "sound": "电拾音器形成清亮音头，效果器可改变空间感。",
    "scenes": "流行、Funk、独立与氛围",
    "rhythm": "短促切分、分解与延迟节奏",
    "melody": "单音线条、双音、简短重复",
    "pairing": "与电钢琴、贝斯分工；混响过多会模糊节拍",
    "appearance": "电吉他的清音和失真属于声音处理方式；同一把吉他可以切换。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低弦律动、中音和弦与高把位主旋律均可承担。"
  },
  {
    "id": "distortion_guitar",
    "name": "失真电吉他",
    "family": "吉他",
    "character": "粗粝 · 饱满 · 延音",
    "sound": "失真增加谐波与压缩感，长音更饱满。",
    "scenes": "摇滚、金属、强烈副歌",
    "rhythm": "强拍重音、八分与十六分音符 riff",
    "melody": "强力和弦、短动机、延音独奏",
    "pairing": "与贝斯形成厚度；复杂低音和弦容易浑浊",
    "appearance": "电吉他的清音和失真属于声音处理方式；同一把吉他可以切换。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低弦重型段落、中音和弦与高把位独奏均常见；失真增加泛音。"
  },
  {
    "id": "acoustic_bass",
    "name": "原声贝斯",
    "family": "低音",
    "character": "木质 · 厚实 · 弹跳",
    "sound": "低频圆润，拨弦有木质音头，余音较短。",
    "scenes": "爵士、原声、民谣",
    "rhythm": "四分 walking bass、留白低音",
    "melody": "根音、和弦音与连接音",
    "pairing": "与钢琴、吉他相配；旋律默认下移两个八度",
    "appearance": "外形像很大的提琴，有长琴颈和撑地尾柱；通常站着或坐高凳演奏。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "主要托住低音根基，也能用高把位演奏中音旋律。"
  },
  {
    "id": "electric_bass_finger",
    "name": "指弹电贝斯",
    "family": "低音",
    "character": "扎实 · 圆润 · 律动",
    "sound": "低频稳定，指弹起音较圆，负责和声与节奏衔接。",
    "scenes": "流行、R&B、Funk",
    "rhythm": "与节奏重音呼应、切分低音",
    "melody": "根音、八度、短过门",
    "pairing": "与电钢琴、吉他相配；避免所有乐器都占低频",
    "appearance": "像电吉他，但琴颈通常更长，琴弦更粗；这里展示常见四弦型。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "常作低音律动，高把位填句可进入中音。"
  },
  {
    "id": "synth_bass_1",
    "name": "合成贝斯",
    "family": "低音",
    "character": "稳定 · 电子 · 厚重",
    "sound": "电子振荡音色低频集中，滤波决定尖锐或柔软。",
    "scenes": "电子、舞曲、合成流行",
    "rhythm": "重复低音、切分与持续低音",
    "melody": "简短动机、八度变化",
    "pairing": "与铺底、主音合成器搭配；要控制低频重叠",
    "appearance": "合成音色没有唯一实体，图片是可产生这类声音的设备示意。",
    "registers": [
      "低音"
    ],
    "registerNote": "本音色主要用于低音根基；泛音让它清楚可辨，不因此归入高音。"
  },
  {
    "id": "violin",
    "name": "小提琴",
    "family": "弓弦",
    "character": "明亮 · 纤细 · 歌唱",
    "sound": "弓弦持续发声，高音穿透力强，可连奏和揉弦。",
    "scenes": "抒情、管弦、戏剧情绪",
    "rhythm": "长线条、轻快短弓；取决于奏法",
    "melody": "级进歌唱线、长音与装饰",
    "pairing": "与钢琴、大提琴相配；本音源不覆盖细腻弓法",
    "appearance": "较小的提琴和一支琴弓，通常夹在肩膀与下巴之间演奏。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音可温暖抒情，高音常承担明亮主旋律。"
  },
  {
    "id": "viola",
    "name": "中提琴",
    "family": "弓弦",
    "character": "温暗 · 绵密 · 内敛",
    "sound": "中音区温暖略带沙感，能填充弦乐中层。",
    "scenes": "室内乐、克制情绪、温柔铺陈",
    "rhythm": "舒缓连奏、中声部律动",
    "melody": "中音旋律、和声内声部",
    "pairing": "与小提琴、大提琴组成弦乐层次",
    "appearance": "外形接近小提琴，但通常稍大；音色一般更低、更厚。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "以中音内声部为主，高把位也可承担较高旋律；不等同低音弦乐。"
  },
  {
    "id": "cello",
    "name": "大提琴",
    "family": "弓弦",
    "character": "深沉 · 温暖 · 厚实",
    "sound": "中低音接近人声的歌唱感，高音也能明亮。",
    "scenes": "电影、抒情、沉静叙事",
    "rhythm": "长音、舒缓分句，也可快速律动",
    "melody": "宽阔歌唱线、低音对位",
    "pairing": "与钢琴、弦乐相配；组合低音需分配音域",
    "appearance": "较大的提琴，有撑地尾柱；通常坐着，把琴放在双膝之间演奏。",
    "registers": [
      "低音",
      "中音"
    ],
    "octave": -1,
    "registerNote": "低弦厚实，可支撑低声部；中音歌唱旋律也很常用。"
  },
  {
    "id": "string_ensemble_1",
    "name": "弦乐组",
    "family": "弓弦",
    "character": "宽广 · 融合 · 铺陈",
    "sound": "多件弓弦合奏形成厚度，起音比拨弦更缓。",
    "scenes": "流行副歌、电影配乐、情绪递进",
    "rhythm": "持续和弦、层叠进入",
    "melody": "长线条、和声支撑与回应句",
    "pairing": "托住钢琴或人声；密集长和弦会掩盖主体",
    "appearance": "多件弦乐器的典型合奏组合。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "组合包含不同弦乐声部，可同时形成低音、中音和高音层次。"
  },
  {
    "id": "flute",
    "name": "长笛",
    "family": "木管",
    "character": "气息 · 轻盈 · 明亮",
    "sound": "气流感明显，低音柔和，高音轻亮且易突出。",
    "scenes": "清新、田园、梦幻、轻盈配乐",
    "rhythm": "流动八分音符、舒缓长句",
    "melody": "灵活级进、短装饰、歌唱旋律",
    "pairing": "与竖琴、弦乐相配；持续句需要呼吸空间",
    "appearance": "银色横向长管，上面有一排按键；演奏时横着持管吹奏。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "低音区相对柔和，中高音旋律清亮；普通长笛不作低音根基。"
  },
  {
    "id": "clarinet",
    "name": "单簧管",
    "family": "木管",
    "character": "圆润 · 木质 · 灵活",
    "sound": "低区温暖偏暗，高区明亮，音区变化明显。",
    "scenes": "爵士、室内乐、温暖或俏皮配乐",
    "rhythm": "摇摆、连奏、轻快跳跃",
    "melody": "宽音区流动线条、装饰音",
    "pairing": "与钢琴、弦乐搭配；不同音区性格差异大",
    "appearance": "黑色直管配银色按键，顶端有较宽的单簧片吹嘴。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "低音区温暖，中高音区明亮；本项普通单簧管以中高声部选型。"
  },
  {
    "id": "oboe",
    "name": "双簧管",
    "family": "木管",
    "character": "集中 · 鼻音 · 叙事",
    "sound": "双簧片音色集中、略带鼻音，独奏辨识度高。",
    "scenes": "田园、怀旧、叙事性管弦配乐",
    "rhythm": "中慢速、清晰分句",
    "melody": "抒情长线条与细小装饰",
    "pairing": "与弦乐、竖琴搭配；持续独奏容易占据焦点",
    "appearance": "细长直管配密集按键，顶端露出细小的双簧片。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音有鼻音与穿透力，高音更集中，常担任旋律声部。"
  },
  {
    "id": "bassoon",
    "name": "巴松",
    "family": "木管",
    "character": "低沉 · 木质 · 俏皮",
    "sound": "低音厚实带簧片感，高区有独特歌唱性。",
    "scenes": "管弦低声部、幽默与沉思场景",
    "rhythm": "跳音低音、慢速歌唱句",
    "melody": "低音动机、对位、短句回应",
    "pairing": "与木管组、大提琴搭配；音区决定幽默或庄重",
    "appearance": "较长的红褐色木管，带弯曲的金属吹管，整体比单簧管粗大。",
    "registers": [
      "低音",
      "中音"
    ],
    "octave": -1,
    "registerNote": "低音厚实带木质感，中音旋律和跳跃短句也常用。"
  },
  {
    "id": "trumpet",
    "name": "小号",
    "family": "铜管",
    "character": "明亮 · 锐利 · 号召",
    "sound": "铜管泛音丰富，强奏穿透，弱奏也能柔和。",
    "scenes": "爵士、英雄主题、庆典",
    "rhythm": "号角重音、摇摆、切分",
    "melody": "清晰动机、和弦分解与跳进",
    "pairing": "与长号、节奏组相配；强奏容易盖过木管",
    "appearance": "图中是三活塞小号，弯曲铜管连接向外张开的喇叭口。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音厚亮，高音有穿透力，常作旋律与强调。"
  },
  {
    "id": "french_horn",
    "name": "圆号",
    "family": "铜管",
    "character": "圆厚 · 宽广 · 温暖",
    "sound": "声音圆润而有远景感，能连接木管与铜管。",
    "scenes": "史诗、自然、温情与壮阔主题",
    "rhythm": "中慢速、长音、宽阔节奏",
    "melody": "歌唱旋律、和弦内层",
    "pairing": "与弦乐、木管搭配；低区厚和弦需留空间",
    "appearance": "铜管盘成圆圈，连着一个较大的喇叭口。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "低区可衬托低声部，中区圆润饱满；高区可用，但本台按常见中低编配查找。"
  },
  {
    "id": "trombone",
    "name": "长号",
    "family": "铜管",
    "character": "厚实 · 直接 · 雄浑",
    "sound": "中低频宽厚，滑管可形成连续滑音。",
    "scenes": "爵士、放克、厚重管弦",
    "rhythm": "重音、切分、和声节奏",
    "melody": "短句、和弦声部、宽阔主题",
    "pairing": "与小号、贝斯搭配；普通音符不展示真实滑奏",
    "appearance": "最明显的是可以前后拉动的长 U 形滑管。",
    "registers": [
      "低音",
      "中音"
    ],
    "octave": -1,
    "registerNote": "低音托底与中音和声常用；声音明亮不代表只适合高音。"
  },
  {
    "id": "orchestral_harp",
    "name": "竖琴",
    "family": "拨弦",
    "character": "透明 · 流动 · 闪烁",
    "sound": "拨弦声头清楚，余音轻盈，琶音辨识度高。",
    "scenes": "梦幻、古典、宁静与转场",
    "rhythm": "琶音、分解和弦、缓慢流动",
    "melody": "和弦音型、级进装饰",
    "pairing": "与长笛、弦乐融合；真实演奏需考虑踏板换音",
    "appearance": "高大的三角形琴架里，排列着许多长短不同的琴弦。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "低弦拨奏低音，中音分解和弦，高弦琶音与旋律均常见。"
  },
  {
    "id": "banjo",
    "name": "班卓琴",
    "family": "拨弦",
    "character": "明脆 · 弹跳 · 短促",
    "sound": "膜面共鸣带来清脆且略金属的拨弦声。",
    "scenes": "蓝草、乡村、轻快民谣",
    "rhythm": "快速轮拨、八分音符滚奏",
    "melody": "重复音型、和弦分解",
    "pairing": "与钢弦吉他、原声贝斯搭配；高频较突出",
    "appearance": "圆形鼓皮琴身连接长琴颈，外观与普通木吉他很不同。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音节奏拨奏与高音快速旋律常用，起音尖亮。"
  },
  {
    "id": "marimba",
    "name": "马林巴",
    "family": "打击",
    "character": "木质 · 温暖 · 颗粒",
    "sound": "木条敲击起音圆润，低区共鸣丰满。",
    "scenes": "轻盈流行、世界音乐、律动配乐",
    "rhythm": "重复音型、切分与滚奏",
    "melody": "短音、琶音、重复动机",
    "pairing": "与木管、贝斯搭配；长音需要滚奏模拟",
    "appearance": "木质琴条像键盘一样排列，下面挂着长短不同的共鸣管。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "中高音颗粒旋律常用，大音域型号也有温暖低音；具体范围随型号变化。"
  },
  {
    "id": "vibraphone",
    "name": "颤音琴",
    "family": "打击",
    "character": "金属 · 悬浮 · 悠长",
    "sound": "金属条音色圆润，颤音机构带来起伏感。",
    "scenes": "爵士、夜景、梦幻氛围",
    "rhythm": "松弛切分、留白和弦",
    "melody": "短旋律、延伸和弦、分解音型",
    "pairing": "与原声贝斯、电钢琴搭配；注意尾音累积",
    "appearance": "金属琴条配下方的共鸣管，通常还有延音踏板。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音和弦与高音旋律均常见，金属余音带起伏。"
  },
  {
    "id": "celesta",
    "name": "钢片琴",
    "family": "键盘",
    "character": "铃感 · 清透 · 精巧",
    "sound": "键盘驱动金属片，声音轻巧带柔和铃感。",
    "scenes": "童话、冬日、梦境与精致点缀",
    "rhythm": "稀疏单音、轻巧分解",
    "melody": "高音短动机、简单旋律",
    "pairing": "与竖琴、弦乐搭配；常作点缀而非低音支柱",
    "appearance": "外形像小型立式钢琴；按键驱动琴内的小锤敲击金属音板。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "主要用于中高音的钟铃旋律和闪光点缀。"
  },
  {
    "id": "woodblock",
    "name": "木块",
    "family": "打击",
    "character": "干燥 · 短促 · 敲击",
    "sound": "木质敲击声短而集中；这里只展示 GM 木块音色。",
    "scenes": "节奏标点、轻巧律动",
    "rhythm": "固定节拍、切分与节奏骨架",
    "melody": "以节奏变化为主，不作歌唱旋律",
    "pairing": "可与马林巴、拨弦搭配；不是完整传统木鱼音源",
    "appearance": "带开口或裂槽的木质块体，拿木槌敲击；这里是木块音色。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "木质敲击主体偏中高，不具备稳定旋律音高；高低还受尺寸影响。"
  },
  {
    "id": "taiko_drum",
    "name": "太鼓",
    "family": "打击",
    "character": "低沉 · 重击 · 共鸣",
    "sound": "鼓皮和鼓腔形成厚重击打与尾部共鸣。",
    "scenes": "史诗、仪式感、强烈节奏",
    "rhythm": "重拍、稀疏大鼓点、滚奏",
    "melody": "以重音和疏密变化为主",
    "pairing": "与铜管、弦乐搭配；不等同完整架子鼓",
    "appearance": "木桶形鼓腔，两侧绷着鼓皮，通常用两根粗鼓棒敲击。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "鼓身以低沉冲击为主，敲击起音带中频；尺寸和调音会改变听感。"
  },
  {
    "id": "synth_drum",
    "name": "合成鼓",
    "family": "打击",
    "character": "电子 · 弹性 · 下坠",
    "sound": "电子合成的敲击音常有明显音高下滑。",
    "scenes": "电子、复古、特殊节奏点缀",
    "rhythm": "重复节拍、切分与过门",
    "melody": "以节奏型为主，音高只作色彩",
    "pairing": "与合成贝斯、铺底搭配；不是通用底鼓音源",
    "appearance": "合成音色没有唯一实体，图片是可产生这类声音的设备示意。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "本音色有低沉鼓身和下降音高，起音带中频；不是所有电子鼓的统称。"
  },
  {
    "id": "lead_2_sawtooth",
    "name": "锯齿主音",
    "family": "合成",
    "character": "明亮 · 电子 · 穿透",
    "sound": "锯齿波谐波丰富，滤波可改变亮度。",
    "scenes": "电子流行、舞曲、复古合成",
    "rhythm": "明确重音、重复动机",
    "melody": "短钩子、长音、跳进",
    "pairing": "与柔和铺底、合成贝斯分层；高频需克制",
    "appearance": "合成音色没有唯一实体，图片是可产生这类声音的设备示意。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "常作中高音主旋律，明亮泛音丰富；也可移调，不代表固定音域。"
  },
  {
    "id": "pad_2_warm",
    "name": "温暖铺底",
    "family": "合成",
    "character": "柔和 · 缓起 · 包裹",
    "sound": "起音慢、持续感强，适合作为背景和声。",
    "scenes": "氛围、抒情、电子与空间感",
    "rhythm": "长时值、缓慢和声变化",
    "melody": "持续和弦、缓慢声部移动",
    "pairing": "托住钢琴、吉他或主音；短音难以呈现本色",
    "appearance": "合成音色没有唯一实体，图片是可产生这类声音的设备示意。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "可按实际音高铺低音、中音和弦或高音氛围，温暖不等于只在低音。"
  },
  {
    "id": "electric_bass_pick",
    "name": "拨片电贝斯",
    "family": "低音",
    "character": "硬朗 · 清楚 · 有棱角",
    "sound": "拨片碰弦的起音比指弹更清楚，低音线容易突出。",
    "scenes": "摇滚、朋克、节奏鲜明的流行",
    "rhythm": "整齐八分音符、强拍推进",
    "melody": "简短根音线、重复低音动机",
    "pairing": "失真吉他、底鼓、清音吉他",
    "appearance": "外形是长琴颈四弦电贝斯，拨片是演奏工具；同一把琴也能指弹。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "低音根基和清楚的中音拨片起音，也可弹高把位填句。"
  },
  {
    "id": "fretless_bass",
    "name": "无品电贝斯",
    "family": "低音",
    "character": "圆滑 · 温润 · 连贯",
    "sound": "音与音之间容易平滑连接，声音带轻微歌唱感。",
    "scenes": "爵士、抒情流行、氛围配乐",
    "rhythm": "松弛中慢速、带留白的律动",
    "melody": "滑音、旋律化低音线",
    "pairing": "电钢琴、萨克斯、轻鼓组",
    "appearance": "长指板没有普通贝斯突起的金属品丝，通常有四根粗弦。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "常用低音线，中音滑奏旋律也有鲜明特点。"
  },
  {
    "id": "slap_bass_1",
    "name": "拍弦电贝斯",
    "family": "低音",
    "character": "弹跳 · 敲击 · 亮",
    "sound": "拍弦和勾弦形成强烈的敲击感，起音很突出。",
    "scenes": "放克、舞曲、活泼流行",
    "rhythm": "切分、十六分音符、短促停顿",
    "melody": "重复低音动机、八度跳进",
    "pairing": "架子鼓、闷音吉他、铜管",
    "appearance": "本体仍是电贝斯，特色来自拇指拍弦与手指勾弦的演奏方法。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "低音根基配合中音敲击和高把位填句；亮的击弦泛音不等于高音声部。"
  },
  {
    "id": "piccolo",
    "name": "短笛",
    "family": "木管",
    "character": "高亮 · 轻巧 · 穿透",
    "sound": "比长笛更尖亮，适合在高处点亮旋律。",
    "scenes": "管弦乐高潮、童趣、明亮点缀",
    "rhythm": "轻快短音、快速音阶",
    "melody": "高音旋律、八度加亮",
    "pairing": "长笛、弦乐、钟琴类音色",
    "appearance": "横吹的小型笛，管身比长笛短，常见黑色管身与银色按键。",
    "registers": [
      "高音"
    ],
    "octave": 1,
    "registerNote": "普通短笛主要用于高音旋律与亮色点缀。"
  },
  {
    "id": "soprano_sax",
    "name": "高音萨克斯",
    "family": "木管",
    "character": "明亮 · 细腻 · 有气息",
    "sound": "声音集中而有簧片感，既能柔和也能穿透。",
    "scenes": "轻爵士、抒情流行、轻音乐",
    "rhythm": "中慢速抒情、轻快切分",
    "melody": "长句旋律、装饰音",
    "pairing": "电钢琴、原声吉他、柔和贝斯",
    "appearance": "常见直管外形，金色管身、黑色吹嘴，与中音萨克斯的弯管不同。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "在常见四种萨克斯中偏高，常作中高音主旋律。"
  },
  {
    "id": "alto_sax",
    "name": "中音萨克斯",
    "family": "木管",
    "character": "饱满 · 温暖 · 亲近",
    "sound": "中频充实，气息和簧片质感明显，旋律辨识度高。",
    "scenes": "爵士、流行间奏、都市感配乐",
    "rhythm": "摇摆、中速律动、抒情慢板",
    "melody": "带呼吸的短句、即兴旋律",
    "pairing": "钢琴、电钢琴、贝斯与鼓",
    "appearance": "金色弯管、弯曲琴颈、黑色吹嘴和朝前上方的大喇叭口。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中音饱满，高音有穿透力；不应只按名称归为中音。"
  },
  {
    "id": "tenor_sax",
    "name": "次中音萨克斯",
    "family": "木管",
    "character": "厚实 · 沙感 · 松弛",
    "sound": "比中音萨克斯更低厚，低音区更有粗粝气息。",
    "scenes": "爵士、灵魂乐、复古流行",
    "rhythm": "摇摆、松弛切分、中慢速律动",
    "melody": "舒展旋律、带停顿的即兴",
    "pairing": "原声贝斯、电钢琴、鼓组",
    "appearance": "外形与中音萨克斯相似，但管体更大、琴颈弯曲更明显。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "音域低于中音萨克斯，常用中低音旋律；不是仅有中音。"
  },
  {
    "id": "baritone_sax",
    "name": "上低音萨克斯",
    "family": "木管",
    "character": "低厚 · 粗粝 · 有冲击",
    "sound": "低音区宽厚，短音可以形成很有辨识度的低音节奏。",
    "scenes": "爵士大乐队、放克、复古流行",
    "rhythm": "短促切分、重复低音节奏",
    "melody": "低音固定句、铜管组低声部",
    "pairing": "电贝斯、军鼓、小号",
    "appearance": "萨克斯家族中体积较大，上端有明显回弯环管，喇叭口宽大。",
    "registers": [
      "低音",
      "中音"
    ],
    "octave": -1,
    "registerNote": "在常见四种萨克斯中偏低，常用于低音线与中低音旋律。"
  },
  {
    "id": "tuba",
    "name": "大号",
    "family": "铜管",
    "character": "浑厚 · 宽大 · 稳",
    "sound": "低音丰满而圆润，可厚重也可诙谐。",
    "scenes": "管弦低声部、行进、喜剧配乐",
    "rhythm": "稳健强拍、进行曲、慢速长音",
    "melody": "低音根音、宽阔长句",
    "pairing": "长号、圆号、低音弦乐",
    "appearance": "粗大的金色铜管盘绕，巨大喇叭口朝上，有活塞或转阀按键。",
    "registers": [
      "低音",
      "中音"
    ],
    "octave": -1,
    "registerNote": "低音托底最典型，也能用中音奏旋律；不靠亮泛音划分声部。"
  },
  {
    "id": "sitar",
    "name": "西塔琴",
    "family": "拨弦",
    "character": "明亮 · 嗡鸣 · 异域",
    "sound": "拨弦声带持续的嗡鸣和丰富共振，风格很鲜明。",
    "scenes": "印度风格、迷幻、世界音乐融合",
    "rhythm": "疏密变化的拨弦、循环节奏",
    "melody": "装饰性短句、音阶型旋律",
    "pairing": "手鼓、持续音、合成铺底",
    "appearance": "细长琴颈、多弦钮、葫芦形共鸣箱和弧形品丝。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "旋律弦常在中高音活动，共鸣弦增加持续的亮泛音。"
  },
  {
    "id": "koto",
    "name": "日本筝",
    "family": "拨弦",
    "character": "清亮 · 木质 · 留白",
    "sound": "拨弦起音清脆，尾音有细腻木质共鸣。",
    "scenes": "日式、东方风格、安静配乐",
    "rhythm": "疏朗短句、分解拨弦",
    "melody": "五声音阶、留白旋律",
    "pairing": "尺八、弦乐、轻打击",
    "appearance": "细长木质琴身、十三根弦和一排独立琴码；不是中国古筝。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "registerNote": "不同弦和调弦可覆盖低音伴奏、中音拨奏和高音旋律，范围随型号变化。"
  },
  {
    "id": "shamisen",
    "name": "三味线",
    "family": "拨弦",
    "character": "干脆 · 弹拨 · 颗粒",
    "sound": "起音很硬朗，带明显拨片敲击和皮膜共鸣。",
    "scenes": "日式、戏剧性节奏、世界音乐融合",
    "rhythm": "重复拨弦、切分、短促节奏",
    "melody": "简短动机、鲜明装饰句",
    "pairing": "太鼓、尺八、低音铺底",
    "appearance": "细长无品琴颈、三个大弦轴、方形蒙皮琴箱，使用宽拨子演奏。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中高音旋律和节奏拨奏常用，拨弦起音干脆。"
  },
  {
    "id": "shakuhachi",
    "name": "尺八",
    "family": "木管",
    "character": "空灵 · 气息 · 朴素",
    "sound": "气流与乐音混合，声音疏朗，有明显呼吸感。",
    "scenes": "禅意、日式、自然与空旷场景",
    "rhythm": "慢速、自由节奏、长留白",
    "melody": "舒展长音、少量音符的旋律",
    "pairing": "日本筝、柔和弦乐、环境铺底",
    "appearance": "端吹竹管，根部较粗，吹口斜切，正面通常有四个指孔。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "本项普通尺八以中音气息旋律和高音泛音奏法为主，不包含所有低音型号。"
  },
  {
    "id": "pan_flute",
    "name": "排箫",
    "family": "木管",
    "character": "柔亮 · 空气 · 轻盈",
    "sound": "气息柔和，音与音之间有清楚的吹奏颗粒。",
    "scenes": "自然风景、世界音乐、轻音乐",
    "rhythm": "中慢速抒情、流动短句",
    "melody": "五声音阶、上行小旋律",
    "pairing": "原声吉他、竖琴、柔和贝斯",
    "appearance": "多根长短不同的竹管并排连接，吹口一端排列整齐。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "本项常见排箫以中高音旋律为主，管长和型号决定实际范围。"
  },
  {
    "id": "lead_1_square",
    "name": "方波主音",
    "family": "合成",
    "character": "方正 · 电子 · 清楚",
    "sound": "电子边缘感鲜明，类似复古游戏主音。",
    "scenes": "复古电子、芯片音乐、流行点缀",
    "rhythm": "短音、重复律动、快节奏",
    "melody": "清楚的单音旋律、跳进",
    "pairing": "合成贝斯、电子鼓、温暖铺底",
    "appearance": "没有唯一实体，可由带键盘或旋钮的合成器产生。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "常作中高音主旋律，方波音色有空心感；实际音高可以改变。"
  },
  {
    "id": "electric_guitar_muted",
    "name": "闷音电吉他",
    "family": "吉他",
    "character": "短促 · 干净 · 有弹性",
    "sound": "手掌压住琴桥附近，音符短、干脆，突出节奏。",
    "scenes": "放克、流行、R&B、清爽伴奏",
    "rhythm": "十六分切分、反拍、短促律动",
    "melody": "重复小动机、节奏型伴奏",
    "pairing": "电贝斯、电钢琴、鼓组",
    "appearance": "本体仍是电吉他，闷音主要来自手掌控制琴弦，不是另一种琴。",
    "registers": [
      "低音",
      "中音"
    ],
    "registerNote": "低弦律动与中音切分伴奏最常见，闷音缩短延音，并非高音泛音奏法。"
  },
  {
    "id": "tubular_bells",
    "name": "管钟",
    "family": "打击",
    "character": "钟声 · 庄重 · 延音",
    "sound": "起音清楚，金属余音长，有典礼或悬疑色彩。",
    "scenes": "影视、节庆、仪式、强烈转场",
    "rhythm": "稀疏重音、慢速长音",
    "melody": "少量音符、主题点缀",
    "pairing": "管弦乐、合唱感铺底、大鼓",
    "appearance": "长短不一的金属钟管竖直悬挂在支架上，用击槌演奏。",
    "registers": [
      "中音",
      "高音"
    ],
    "registerNote": "中高音钟声旋律与重拍点缀常见，较低的钟声仍有明亮泛音。"
  },
  {
    "id": "drum_kit",
    "name": "架子鼓（实录）",
    "family": "打击",
    "character": "低鼓 · 军鼓 · 镲片",
    "sound": "底鼓给重心，军鼓给反拍，踩镲铺出细密律动。",
    "scenes": "流行、摇滚、爵士、说唱",
    "rhythm": "四拍鼓组、反拍、八分踩镲",
    "melody": "不演奏有音高旋律，按四小节节奏型试听",
    "pairing": "贝斯、节奏吉他、打碟",
    "appearance": "由底鼓、军鼓、通鼓、踩镲和吊镲等组成的一套鼓；试听示例使用底鼓、军鼓和闭合踩镲。",
    "registers": [
      "低音",
      "中音",
      "高音"
    ],
    "pattern": "kit",
    "source": "Virtuosity Drums 实录，Keyboardia 采样派生（CC0）",
    "registerNote": "整套包含低沉底鼓、中音通鼓与军鼓、高频镲片，不能只归一个音区。"
  },
  {
    "id": "kick_drum",
    "name": "底鼓（实录）",
    "family": "打击",
    "character": "低沉 · 冲击 · 重心",
    "sound": "短促低频冲击，负责音乐的重拍和身体感。",
    "scenes": "流行、摇滚、舞曲、说唱",
    "rhythm": "强拍、四踩、与贝斯配合",
    "melody": "按低鼓节奏试听，不演奏旋律",
    "pairing": "贝斯、军鼓、踩镲",
    "appearance": "横放在地面的大圆鼓，演奏者用脚踏击槌敲击。",
    "registers": [
      "低音"
    ],
    "pattern": "kick",
    "source": "Virtuosity Drums 实录，Keyboardia 采样派生（CC0）",
    "registerNote": "低频鼓身构成节奏低音根基；鼓槌起音虽清脆，仍应能从低音找到。"
  },
  {
    "id": "snare_drum",
    "name": "军鼓（实录）",
    "family": "打击",
    "character": "清脆 · 沙响 · 反拍",
    "sound": "敲击声带响弦的沙响，能让反拍清楚跳出来。",
    "scenes": "流行、摇滚、爵士、说唱",
    "rhythm": "常放在每小节第二、第四拍",
    "melody": "按军鼓节奏试听，不演奏旋律",
    "pairing": "底鼓、拍手、踩镲",
    "appearance": "较浅的圆鼓，底部有响弦，通常架在双腿之间的位置。",
    "registers": [
      "中音",
      "高音"
    ],
    "pattern": "snare",
    "source": "Virtuosity Drums 实录，Keyboardia 采样派生（CC0）",
    "registerNote": "鼓身贡献中音，响弦贡献高频沙响；不因属于鼓就全部归低音。"
  },
  {
    "id": "hi_hat",
    "name": "闭合踩镲（实录）",
    "family": "打击",
    "character": "细碎 · 金属 · 节拍",
    "sound": "两片镲合拢后的短促金属声，常铺八分或十六分节奏。",
    "scenes": "流行、放克、爵士、电子融合",
    "rhythm": "均匀细分节拍、轻快切分",
    "melody": "按踩镲节奏试听，不演奏旋律",
    "pairing": "底鼓、军鼓、贝斯",
    "appearance": "两片相对的镲装在立杆上，脚踏板控制开合。",
    "registers": [
      "高音"
    ],
    "pattern": "hat",
    "source": "Virtuosity Drums 实录，Keyboardia 采样派生（CC0）",
    "registerNote": "金属片短促高频沙响，用于细分节拍；无固定旋律音高。"
  },
  {
    "id": "clap",
    "name": "电子拍手",
    "family": "打击",
    "character": "拍击 · 集中 · 反拍",
    "sound": "鼓机采样的拍手声，适合叠在军鼓上增加人群感。",
    "scenes": "舞曲、说唱、流行",
    "rhythm": "反拍、重复拍击、节奏强调",
    "melody": "按拍手节奏试听，不演奏旋律",
    "pairing": "底鼓、合成贝斯、军鼓",
    "appearance": "电子拍手没有唯一实体，图中打击垫可触发这类采样。",
    "registers": [
      "中音",
      "高音"
    ],
    "pattern": "clap",
    "source": "Michael Fischer TR-808 电子拍手录音（CC0）",
    "registerNote": "本音色是中高频短促拍手噪声，通常强调反拍。"
  },
  {
    "id": "dj_scratch",
    "name": "打碟刮擦（实录）",
    "family": "DJ与音效",
    "character": "刮擦 · 推拉 · 切分",
    "sound": "推动和拉回黑胶唱片产生的刮擦声，可做节奏回应和转场。",
    "scenes": "嘻哈、放克、舞台表演、个性转场",
    "rhythm": "推拉切分、短句呼应、段落点缀",
    "melody": "按四小节刮碟音型试听，不伪装成有固定音高的旋律",
    "pairing": "鼓组、贝斯、电钢琴",
    "appearance": "唱盘上有黑胶唱片与唱臂，旁边的混音器推子控制声音切入切出。",
    "registers": [
      "中音",
      "高音"
    ],
    "pattern": "scratch",
    "source": "Joseph SARDIN 黑胶刮擦录音（CC0）",
    "registerNote": "本台刮擦片段以中高频摩擦和短音节为主；其他唱片素材也可能含低音。"
  }
];

export const INSTRUMENT_FAMILIES: Readonly<Record<string,string>> = {
  "键盘": "像钢琴一样用按键演奏。常用来弹旋律或和弦，既能清脆，也能柔和。",
  "吉他": "拨弦或扫弦，有清楚的弹拨感。木吉他亲近自然，电吉他的变化很多。",
  "低音": "声音低、厚，给音乐打底。跟着节奏走，会让整首歌更稳。",
  "弓弦": "用弓拉出连贯长音，像在歌唱。适合抒情旋律、情绪铺陈。",
  "木管": "气息感明显，声音可以轻盈、温润，也可以俏皮。适合清楚的旋律线。",
  "铜管": "通常明亮、有力量。能做壮阔主题，也能演奏柔和爵士。",
  "拨弦": "拨动琴弦发声，音头像一颗颗落下来。常用分解音型和轻巧旋律。",
  "打击": "靠敲击形成节奏和重音；马林巴、颤音琴也能演奏明确的旋律。",
  "合成": "电子设备塑造的声音。可以做主旋律、低音，也可以铺出氛围。",
  "DJ与音效": "通过唱盘推拉、采样与切入切出形成个性节奏和转场，不按普通旋律乐器理解。"
};

export const INSTRUMENT_BY_ID = new Map(INSTRUMENTS.map(item => [item.id,item]));

export function filterInstruments(family: string, register: string, query: string): Instrument[] {
  const search = query.trim().toLowerCase();
  return INSTRUMENTS.filter(item =>
    (family === '全部' || item.family === family || (family === '打击／音效' && (item.family === '打击' || item.family === 'DJ与音效'))) &&
    (register === '全部音区' || item.registers.includes(register)) &&
    (!search || [item.name,item.family,item.character,item.sound,item.scenes,...item.registers].join(' ').toLowerCase().includes(search)));
}
