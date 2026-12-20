const FEMALE = /\b(female|woman|women|contralto|soprano|mezzo)\b|女声|女低音|女中音|女高音|女性|女子|女主/u;
const MALE = /\b(male|man|men|baritone|tenor)\b|男声|男低音|男中音|男高音|男性|男子|男主/u;

/** Explicit creative metadata only; pitch is not evidence of a performer's identity. */
export function mvVocalPresentation(text: string): "female" | "male" | null {
  const female = FEMALE.test(text.toLowerCase());
  const male = MALE.test(text.toLowerCase());
  return female === male ? null : female ? "female" : "male";
}

/** The metadata names both a female and a male voice (a duet, or a song with both): no single lead singer can be matched to it. */
export function mvVocalDuet(text: string): boolean {
  return FEMALE.test(text.toLowerCase()) && MALE.test(text.toLowerCase());
}

export function mvVocalCastIssue(songStyle: string, performer: string): string | null {
  const vocal = mvVocalPresentation(songStyle), cast = mvVocalPresentation(performer);
  if (!vocal || !cast) return "原曲演唱设定或演唱人物设定未核实，不能生成对口型镜头";
  return vocal === cast ? null : `原曲为${vocal === "female" ? "女声" : "男声"}，演唱人物为${cast === "female" ? "女性" : "男性"}，不能生成声画身份不匹配的对口型镜头`;
}
