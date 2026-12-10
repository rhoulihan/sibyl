/**
 * Offline token estimate: there is no tokenizer offline, so the bench sizes its corpus at four
 * characters per token. Characters are UTF-16 code units; the corpus is ASCII text.
 */
export const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
