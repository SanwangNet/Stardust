const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "what", "about", "this", "from", "have",
  "这个", "那个", "上次", "之前", "以后", "什么", "我们", "你们", "他们", "她们", "它们",
  "一下", "怎么", "可以", "讨论", "方案", "一个", "一些", "一点", "已经", "因为", "所以",
  "如果", "但是", "还是", "或者", "没有", "不是", "知道", "觉得",
]);

const BOUNDARY_WORDS = [
  ...STOP_WORDS,
  "现在", "今天", "明天", "昨天", "刚才", "最近",
].filter(w => /^\p{Script=Han}+$/u.test(w)).sort((a, b) => b.length - a.length);

/**
 * High-frequency grammatical particles, pronouns, classifiers, numerals, and light auxiliaries.
 * They never act as standalone 1-char recall triggers and serve as natural boundaries around
 * 1-char Chinese content nouns (e.g. "一只猫", "我的猫", "有猫吗" -> "猫").
 */
const HAN_STOP_CHARS = new Set([
  ..."的得地了着过吗呢吧啊呀哇哦嘛呐啦呗啵我你您他她它咱们谁哪那这其每某各是有在把被让给向往从到对于和与及或而但却因为所以就都也还又再才只仅更最很太真好不没无非别勿个条件份次遍回些点种类样位名匹头双群上下左右前后里外中内间能会要想可该当须说讲问答看听做干搞弄去来走到用拿一二三四五六七八九十百千万两半几多少年月日天号时分秒今明昨人事物话",
]);

const STOP_WORD_RE = new RegExp(BOUNDARY_WORDS.join("|"), "gu");

export function isSingleHanLexeme(term: string): boolean {
  const chars = [...term];
  return chars.length === 1 && /^\p{Script=Han}$/u.test(term) && !HAN_STOP_CHARS.has(term);
}

export function memoryContentHanChars(text: string): Set<string> {
  const chars = new Set<string>();
  const normalized = text.normalize("NFKC");
  for (const ch of normalized) {
    if (/^\p{Script=Han}$/u.test(ch) && !HAN_STOP_CHARS.has(ch)) {
      chars.add(ch);
    }
  }
  return chars;
}

export function normalizeLexicalSurface(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\p{Z}\s]+/gu, "");
}

/**
 * Extracts Latin/alphanumeric terms, overlapping Han bigrams (excluding pure stop-char bigrams),
 * and particle-bounded single-character Han content words without requiring a dictionary.
 */
export function memoryLexemes(text: string): Set<string> {
  const terms = new Set<string>();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const match of normalized.matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+(?:[+.#_-][\p{L}\p{N}]+)*/gu)) {
    const term = match[0];
    if (/^\p{Script=Han}+$/u.test(term)) {
      const chars = [...term];
      for (let i = 0; i < chars.length - 1; i++) {
        const c1 = chars[i]!;
        const c2 = chars[i + 1]!;
        const pair = c1 + c2;
        if (!STOP_WORDS.has(pair) && !(HAN_STOP_CHARS.has(c1) && HAN_STOP_CHARS.has(c2))) {
          terms.add(pair);
        }
      }
      if (chars.length === 1) {
        if (!HAN_STOP_CHARS.has(term)) terms.add(term);
      } else {
        const stripped = term.replace(STOP_WORD_RE, " ");
        let run = "";
        const flush = () => {
          const runChars = [...run];
          if (runChars.length === 1 && !HAN_STOP_CHARS.has(run)) {
            terms.add(run);
          }
          run = "";
        };
        for (const ch of stripped) {
          if (ch === " " || HAN_STOP_CHARS.has(ch)) flush();
          else run += ch;
        }
        flush();
      }
    } else if (term.length > 1 && !STOP_WORDS.has(term)) {
      terms.add(term);
    }
  }
  return terms;
}

/**
 * Scores lexical overlap between query/topic lexemes and target content.
 * Multi-character lexemes (bigrams & words) carry 2x weight; meaningful 1-character Han
 * query lexemes match anywhere in target content's non-stop Han characters at 1x weight.
 */
export function memoryLexicalScore(query: ReadonlySet<string>, content: string): number {
  if (!query.size) return 0;
  const docTerms = memoryLexemes(content);
  let docChars: Set<string> | undefined;
  let score = 0;
  for (const term of query) {
    if (isSingleHanLexeme(term)) {
      docChars ??= memoryContentHanChars(content);
      if (docTerms.has(term) || docChars.has(term)) score += 1;
    } else if (docTerms.has(term)) {
      score += 2;
    }
  }
  return score;
}

/**
 * Computes exact normalized substring match bonus for focused queries so verbatim matches
 * (including 1-char nouns like "猫" or names like "小白" / "Stardust") outrank partial overlaps.
 */
export function memoryExactMatchBonus(rawQuery: string, content: string): number {
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed.includes("\n")) return 0;
  const queryTerms = memoryLexemes(trimmed);
  if (!queryTerms.size) return 0;
  const surface = normalizeLexicalSurface(trimmed);
  const surfaceLen = [...surface].length;
  if (!surfaceLen || surfaceLen > 48) return 0;
  if ([...surface].every(ch => HAN_STOP_CHARS.has(ch))) return 0;
  const contentSurface = normalizeLexicalSurface(content);
  if (!contentSurface.includes(surface)) return 0;
  return surfaceLen >= 2 ? 4 : 1;
}
