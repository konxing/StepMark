import { sha256Text } from "./evidence-trace";

// Only the quoted stimulus is comparable. Neither the answer, an event ID nor
// an evaluator's excerpt identifies the task material.
const stimulus = /(?:^|[\s，,。；;：:])(?:题干|原题|题目|原材料|原文)\s*(?:是|为)?\s*[:：]?\s*(?:“([^“”]+)”|「([^「」]+)」|『([^『』]+)』|"([^"]+)")/gu;

export function attachedMaterialKey(tail: string) {
  const text = tail.replace(/^[\s，,。；;：:]+/u, "");
  if (text.matchAll(stimulus).next().value?.index === 0) return writtenMaterialKey([text]);
}

export function writtenMaterialKey(texts: readonly string[], savedKey?: string) {
  const keys = new Set(savedKey ? [savedKey] : []);
  for (const text of texts) for (const match of text.matchAll(stimulus)) {
    const original = (match[1] ?? match[2] ?? match[3] ?? match[4]!).normalize("NFC").trim()
      .replace(/\s+/gu, " ").replace(/[。！？!?]$/u, "");
    if (!original || /^(?:同上|略|上次的?|原题|未知|不详|[.…]+)$/u.test(original)) return;
    keys.add(sha256Text(original));
  }
  return keys.size === 1 ? keys.values().next().value : undefined;
}
