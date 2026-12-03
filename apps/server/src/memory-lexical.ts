const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "what", "about", "这个", "那个", "上次", "之前", "什么", "我们", "一下", "怎么", "可以", "讨论", "方案"]);

/** Latin terms and overlapping Han bigrams retain project names and work without a tokenizer dictionary. */
export function memoryLexemes(text: string): Set<string> {
  const terms = new Set<string>();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const match of normalized.matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+(?:[+.#_-][\p{L}\p{N}]+)*/gu)) {
    const term = match[0];
    if (/^\p{Script=Han}+$/u.test(term)) {
      const chars = [...term];
      for (let i = 0; i < chars.length - 1; i++) {
        const pair = chars[i]! + chars[i + 1]!;
        if (!STOP_WORDS.has(pair)) terms.add(pair);
      }
      if (chars.length === 1) terms.add(term);
    } else if (term.length > 1 && !STOP_WORDS.has(term)) {
      terms.add(term);
    }
  }
  return terms;
}

export function memoryLexicalScore(query: ReadonlySet<string>, content: string): number {
  if (!query.size) return 0;
  let score = 0;
  for (const term of memoryLexemes(content)) {
    if (query.has(term)) score++;
  }
  return score;
}
