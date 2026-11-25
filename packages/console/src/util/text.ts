/** Checks for text Console writes into receipts and sends to daemons (DESIGN 6.3, 8.1). */

/** True when the string has a lone surrogate (canonical JSON and JCS refuse those). */
export const hasLoneSurrogate = (text: string): boolean => /\p{Cs}/u.test(text);

export const codePoints = (text: string): number => [...text].length;

/** A reason a person typed: well formed, at most `max` code points. */
export function isValidReason(text: string, max = 2000): boolean {
  return !hasLoneSurrogate(text) && codePoints(text) <= max;
}
