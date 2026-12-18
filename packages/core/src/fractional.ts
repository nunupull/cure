/**
 * Battle-tested fractional indexing powered by Rocicorp's `fractional-indexing` (MIT).
 */
export { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';

export function compareOrderKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
