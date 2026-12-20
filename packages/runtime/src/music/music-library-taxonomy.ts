/** One primary bucket per work; subgenres remain explicit. Authored intent, not audio classification. */
export const MUSIC_GENRES=[
 {genre_id:'pop',label:'流行',description:'流行抒情、室内乐／巴洛克流行'},
 {genre_id:'pop-rock',label:'民谣／流行摇滚',description:'木吉他流行摇滚、叙事民谣摇滚'},
 {genre_id:'electronic-pop',label:'电子流行',description:'Future Bass等电子流行'},
 {genre_id:'chinese-fusion',label:'中国风融合',description:'中国风流行与东方R&B融合'},
 {genre_id:'rnb-soul',label:'R&B／灵魂',description:'Lo-fi Pop R&B、Gospel Soul'},
 {genre_id:'jazz-bossa',label:'爵士／波萨诺瓦',description:'大乐队Swing Jazz、Bossa Nova'},
 {genre_id:'funk-disco',label:'放克／迪斯科',description:'Disco Funk与节奏放克'},
 {genre_id:'hiphop',label:'嘻哈／说唱',description:'Boom Bap、Hip Hop与说唱'},
 {genre_id:'country',label:'乡村',description:'传统乡村、乡村华尔兹'},
 {genre_id:'reggae',label:'雷鬼',description:'Roots Reggae等雷鬼风格'},
 {genre_id:'tango',label:'探戈',description:'阿根廷探戈'},
 {genre_id:'metal',label:'金属',description:'前卫交响金属等金属风格'},
];
export function classifyAuthoredStyle(style:string){
 const rules:Array<[RegExp,string,string,string[]]>=[
 [/progressive symphonic metal|metal/i,'metal','前卫交响金属',['Progressive Symphonic Metal']],
 [/argentine tango|tango/i,'tango','阿根廷探戈',['Argentine Tango']],
 [/roots reggae|reggae/i,'reggae','根源雷鬼',['Roots Reggae']],
 [/country waltz|country/i,'country','乡村华尔兹',['Country Waltz','3/4']],
 [/boom bap|hip.?hop|\brap\b/i,'hiphop','老派 Boom Bap 嘻哈',['Boom Bap','Hip Hop']],
 [/disco funk|disco|\bfunk\b/i,'funk-disco','Disco Funk',['Disco Funk']],
 [/bossa nova/i,'jazz-bossa','巴西波萨诺瓦',['Bossa Nova']],
 [/swing jazz|big band/i,'jazz-bossa','大乐队摇摆爵士',['Big Band','Swing Jazz']],
 [/gospel soul/i,'rnb-soul','福音灵魂乐',['Gospel Soul']],
 [/neo.chinese|oriental narrative|guzheng|pipa/i,'chinese-fusion','新国风 R&B',['新国风','R&B']],
 [/future bass|electronic pop/i,'electronic-pop','Future Bass 电子流行',['Future Bass']],
 [/lo.fi pop r&b|lo.fi.*r&b/i,'rnb-soul','Lo-fi Pop R&B',['Lo-fi','Pop R&B']],
 [/road.trip folk rock/i,'pop-rock','叙事民谣摇滚',['Folk Rock','Acoustic Pop Rock']],
 [/acoustic pop rock|pop rock/i,'pop-rock','木吉他流行摇滚',['Acoustic Pop Rock']],
 [/chamber baroque pop/i,'pop','室内乐巴洛克流行',['Chamber Baroque Pop']],
 [/\bpop\b/i,'pop','流行抒情',['Pop Ballad']],
 ];
 const match=rules.find(([re])=>re.test(style));return match?{genre_id:match[1],subgenre:match[2],tags:match[3]}:{genre_id:null,subgenre:'待明确流派',tags:[]};
}
