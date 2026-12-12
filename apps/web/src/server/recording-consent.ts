/** A declined write applies to both habit events and growth evidence, even
 * when the model excerpts only the positive part of the same message. */
export function declinesRecording(message: string) {
  return /(?:不要|别|不用|无需|不许|不想|不希望|暂时不|先不|这次不)\s*(?:(?:帮|为|给)我)?(?:记录|记下|保存|存档|记(?:了|吧)?(?=[\s，。！？,;；!?]|$))|(?:do not|don't|never)\s+(?:save|record|store|log)\b/iu.test(message);
}
