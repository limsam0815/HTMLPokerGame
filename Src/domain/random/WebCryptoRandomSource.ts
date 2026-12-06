import type { RandomSource } from '../cards/RandomSource';

/** Each consumer owns its source. No returned or rejected samples are cached. */
export class WebCryptoRandomSource implements RandomSource {
  nextInt(maxExclusive: number): number {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
      throw new RangeError('Expected a positive safe integer upper bound.');
    }

    const wordRange = 2 ** 32;
    const wide = maxExclusive > wordRange;
    const range = wide ? 2 ** 53 : wordRange;
    const limit = range - range % maxExclusive;
    const words = new Uint32Array(wide ? 2 : 1);
    // Every residue occurs equally often below the largest complete multiple.
    for (;;) {
      globalThis.crypto.getRandomValues(words);
      const value = wide ? (words[0] & 0x1fffff) * wordRange + words[1] : words[0];
      if (value < limit) return value % maxExclusive;
    }
  }
}
