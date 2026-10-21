/**
 * Search terms for lightweight relevance scoring — recall over archived
 * history, and choosing which lessons matter for the current request.
 *
 * Deliberately simple: no stemming, no embeddings, no dependency. Words in any
 * script count; CJK, which has no spaces, is split into overlapping pairs so
 * that a two-character word still matches.
 */

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was',
  'one', 'our', 'out', 'has', 'have', 'this', 'that', 'with', 'from', 'they', 'will', 'would',
  'there', 'their', 'what', 'about', 'which', 'when', 'make', 'like', 'just', 'into', 'than',
  'then', 'them', 'these', 'some', 'could', 'other', 'were', 'been', 'its', 'also', 'how',
  'please', 'should', 'it', 'is', 'to', 'of', 'in', 'on', 'at', 'be', 'or', 'an', 'as', 'by',
  'we', 'me', 'my', 'do', 'if', 'so', 'up', 'no',
]);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function terms(text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) {
    if (!word) continue;
    if (CJK.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) out.push(word);
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
      continue;
    }
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    out.push(word);
  }
  return out;
}

/**
 * How well `candidate` matches `query`, from 0 upward. Each distinct query
 * term found counts once, rarer-looking (longer) terms a little more, so
 * "tsconfig paths" outranks a message that merely says "paths" a lot.
 */
export function relevance(queryTerms: string[], candidate: string | string[]): number {
  if (queryTerms.length === 0) return 0;
  const have = new Set(Array.isArray(candidate) ? candidate : terms(candidate));
  let score = 0;
  for (const term of new Set(queryTerms)) {
    if (have.has(term)) score += 1 + Math.min(term.length, 12) / 12;
  }
  return score;
}
