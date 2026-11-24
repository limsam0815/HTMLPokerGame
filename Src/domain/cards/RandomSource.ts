export interface RandomSource {
  nextInt(maxExclusive: number): number;
}

export function readRandomIndex(source: RandomSource, maxExclusive: number): number {
  if (!source || typeof source.nextInt !== 'function') {
    throw new TypeError('A RandomSource with nextInt is required.');
  }
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
    throw new RangeError(`Invalid random upper bound: ${String(maxExclusive)}`);
  }

  const value = source.nextInt(maxExclusive);
  if (!Number.isInteger(value) || value < 0 || value >= maxExclusive) {
    throw new RangeError(`RandomSource returned ${String(value)} for ${maxExclusive}.`);
  }
  return value;
}
