/** Stored/displayed scale is relative to the new 100%; CSS keeps its physical multiplier. */
export const interfaceScale = { version: 1, base: 0.85, min: 0.8, max: 1.8, step: 0.01 } as const;

export function interfaceScaleFactor(value = 1): number {
  return value * interfaceScale.base;
}
