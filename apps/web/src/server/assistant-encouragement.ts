export type Encouragement = "highFive" | "starEyes" | "strength" | "trophy";

// Only the writer knows a completion was new. The user's words can suppress
// a celebration, but a provider response can never request one.
export function completionSticker(message: string, completion: "goal" | "habit"): { encouragement?: Encouragement } {
  const declined = /(?:不要|别|不想|不需要|不用|不必|无需|不喜欢|关闭|停止|禁止).{0,12}(?:鼓励|表情|贴纸|庆祝|夸|打气|祝贺|点赞|emoji)|(?:只|仅).{0,4}(?:文字|记录|记下)|no (?:stickers?|emoji|cheering)/iu;
  const distress = /难过|难受|伤心|不开心|心情不好|痛苦|崩溃|受伤|住院|去世|丧事|自伤|自杀/u;
  if (declined.test(message) || distress.test(message)) return {};
  if (completion === "goal") return { encouragement: "trophy" };
  if (/开心|高兴|好棒|太棒了|惊喜|自豪/u.test(message)) return { encouragement: "starEyes" };
  if (/坚持|克服|终于|没放弃|不容易/u.test(message)) return { encouragement: "strength" };
  return { encouragement: "highFive" };
}
