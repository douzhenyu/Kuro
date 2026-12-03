/**
 * Two small pure helpers shared by the Brain v2 external-context builder, the
 * Silent Evolution write boundary, and the history scanner. They live here so
 * no deprecated v1 compiler module has to survive for two functions.
 */

/** Deterministic 64-bit FNV-1a hash, used for byte-level prefix provenance. */
export function stableHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** A rough mixed CJK/ASCII token estimate, suitable for live budget feedback. */
export function estimateTokens(text: string): number {
  if (!text.trim()) return 0;
  return Math.max(8, Math.ceil(text.length * 0.65));
}
