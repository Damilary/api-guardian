/** Whole safe-integer numbers, or unsigned plain decimal strings with 1–12 fractional digits. */
export type GuardianExactDecimal = number | string;

export const DECIMAL_SCALE = 10n ** 12n;
export const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const DECIMAL = /^(0|[1-9][0-9]{0,15})\.([0-9]{1,12})(?![\s\S])/u;

export function parseScaledDecimal(value: unknown): bigint | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * DECIMAL_SCALE : null;
  }
  if (typeof value !== "string" || value.length > 29) return null;
  const match = DECIMAL.exec(value);
  if (!match?.[1] || !match[2]) return null;
  const whole = BigInt(match[1]);
  if (whole > MAX_SAFE_MINOR) return null;
  return whole * DECIMAL_SCALE + BigInt(match[2].padEnd(12, "0"));
}

export function isExactDecimal(value: unknown): value is GuardianExactDecimal {
  return parseScaledDecimal(value) !== null;
}

/** Both factors are scaled by 10^12. Ceiling is applied once at the whole-minor-unit boundary. */
export function estimateWholeMinor(units: bigint, rate: bigint): number | null {
  const divisor = DECIMAL_SCALE * DECIMAL_SCALE;
  const rounded = (units * rate + divisor - 1n) / divisor;
  return rounded > MAX_SAFE_MINOR ? null : Number(rounded);
}
